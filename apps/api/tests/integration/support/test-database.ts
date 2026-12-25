import { PostgreSqlContainer as TestcontainersPostgreSqlContainer } from '@testcontainers/postgresql';

export type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

/**
 * The disposable PostgreSQL of every integration file and web journey; eslint refuses the Testcontainers one here.
 *
 * Testcontainers removes a database that is not ready within its startup timeout, but only then. Its default, 120
 * seconds, is the `beforeAll` timeout of the files, so a slow start ended the file first and its database ran on until
 * the job's end: 21 of them were left in one run of #368, and 140 of 161 files timed out (#368 retro, decision
 * 8051711416). At 90 seconds the removal comes first. Give the hook that starts one at least 120 seconds.
 */
export class PostgreSqlContainer extends TestcontainersPostgreSqlContainer {
  constructor(image: string) {
    super(image);
    this.withStartupTimeout(90_000);
  }
}
