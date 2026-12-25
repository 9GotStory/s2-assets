import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { runMigrator } from '../../../../../packages/db/src/migrator.ts';
import { buildApp } from '../../../../api/src/app.ts';
import type { Role } from '../../../../api/src/services/capability.service.ts';
import { SessionService } from '../../../../api/src/services/session.service.ts';
import { UserService } from '../../../../api/src/services/user.service.ts';
import { PostgreSqlContainer, pg } from '../../../../api/tests/journey-deps.ts';
import { repositoryProxyConfig } from '../../../vite.config.ts';

const supportDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(supportDir, '../../..');
const migrationFolder = path.resolve(supportDir, '../../../../../packages/db/src/migrations');

export interface JourneyStack {
  // A pool on the application's database, for the services that make a journey's data.
  pool: pg.Pool;
  sessionService: SessionService;
  // Where the web app answers.
  baseUrl: string;
  // Creates an active user holding `role`: its id.
  createUser: (username: string, role: Role) => Promise<string>;
  close: () => Promise<void>;
}

/**
 * Seam B's stack for the journeys of one spec: the real SPA, served by Vite, in front of the composed API over a
 * disposable PostgreSQL migrated to the latest schema (#368 retro). Call it in `beforeAll` with a 120-second timeout,
 * and `close` it in `afterAll`. A start that fails closes what it had started.
 */
export const startJourneyStack = async (): Promise<JourneyStack> => {
  process.env.TESTCONTAINERS_RYUK_DISABLED ||= 'true';
  const podmanSocket = `/run/user/${process.getuid?.()}/podman/podman.sock`;
  if (!process.env.DOCKER_HOST && fs.existsSync(podmanSocket)) {
    process.env.DOCKER_HOST = `unix://${podmanSocket}`;
  }

  const started: Array<() => Promise<unknown>> = [];
  const close = async () => {
    for (const stop of started.splice(0).reverse()) {
      await stop();
    }
  };

  try {
    const container = await new PostgreSqlContainer('postgres:18.6-alpine').start();
    started.push(() => container.stop());
    const databaseUrl = container.getConnectionUri();
    const { error } = await runMigrator({ command: 'latest', databaseUrl, migrationFolder });
    if (error) {
      throw error;
    }

    const pool = new pg.Pool({ connectionString: databaseUrl });
    started.push(() => pool.end());
    const app = await buildApp({ db: pool, cookieSecret: 'test-secret-at-least-32-chars-long-journey-stack', logger: false });
    started.push(() => app.close());
    const apiUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    const vite = await createServer({
      root: webRoot,
      configFile: path.resolve(webRoot, 'vite.config.ts'),
      server: {
        port: 0,
        strictPort: false,
        proxy: Object.fromEntries(Object.entries(repositoryProxyConfig).map(([route, options]) => [route, { ...options, target: apiUrl }])),
      },
    });
    started.push(() => vite.close());
    await vite.listen();
    const address = vite.httpServer?.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('the web app is served at no port');
    }
    const baseUrl = `http://localhost:${address.port}`;
    (app as any).publicAppOrigin = baseUrl;

    const passwordHash = await UserService.hashPassword('Password123!');
    return {
      pool,
      sessionService: new SessionService({ db: pool }),
      baseUrl,
      createUser: async (username, role) => {
        const res = await pool.query('INSERT INTO users (username, password_hash, is_active) VALUES ($1, $2, true) RETURNING id', [username, passwordHash]);
        const id: string = res.rows[0].id;
        await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [id, role]);
        return id;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
