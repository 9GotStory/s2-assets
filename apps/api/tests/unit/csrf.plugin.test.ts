import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { errorHandlerPlugin } from '../../src/plugins/error-handler.ts';
import {
  csrfPlugin,
  CsrfError,
  DEFAULT_CSRF_COOKIE_NAME,
  MIN_COOKIE_SECRET_BYTES,
  isValidSigningSecret,
  resolveCookieSecure,
  isValidCookieDomain,
  isSafeMethod,
  isBootstrapLoginRoute,
  isRouteCsrfExempt,
  getCsrfToken,
  getCsrfSecret,
} from '../../src/plugins/csrf.ts';
import { authPlugin } from '../../src/plugins/auth.ts';

// Helper to parse Set-Cookie header into key-value and attributes
function parseCookieHeader(headerValue?: string | string[]): Record<string, string | boolean> {
  if (!headerValue) return {};
  const single = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const parts = single.split(';').map((p) => p.trim());
  const result: Record<string, string | boolean> = {};

  const [cookiePair] = parts;
  const eqIdx = cookiePair.indexOf('=');
  if (eqIdx !== -1) {
    result.name = cookiePair.slice(0, eqIdx);
    result.value = cookiePair.slice(eqIdx + 1);
  }

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const eq = part.indexOf('=');
    if (eq !== -1) {
      result[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
    } else {
      result[part.toLowerCase()] = true;
    }
  }

  return result;
}

describe('CSRF Protection Plugin (T021)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    await app.register(errorHandlerPlugin);
    await app.register(csrfPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  // =========================================================================
  // 1. Successful plugin registration
  // =========================================================================
  describe('1. Plugin Registration', () => {
    it('registers successfully and decorates fastify and reply', async () => {
      expect(app.hasDecorator('csrfProtection')).toBe(true);
      expect(typeof app.csrfProtection).toBe('function');
      expect(app.hasDecorator('generateCsrf')).toBe(true);

      app.get('/test-reg', async (req, reply) => {
        expect(typeof reply.generateCsrf).toBe('function');
        const token = reply.generateCsrf();
        return { token };
      });
      await app.ready();

      const res = await app.inject({ method: 'GET', url: '/test-reg' });
      expect(res.statusCode).toBe(200);
      expect(typeof res.json().token).toBe('string');
    });

    it('automatically registers @fastify/cookie if omitted by caller', async () => {
      const independentApp = Fastify();
      await independentApp.register(errorHandlerPlugin);
      // Register csrfPlugin without registering cookie plugin beforehand
      await independentApp.register(csrfPlugin);
      expect(independentApp.parseCookie).toBeDefined();
      await independentApp.close();
    });
  });

  // =========================================================================
  // 2. Safe GET, HEAD, OPTIONS requests without CSRF tokens
  // =========================================================================
  describe('2. Safe HTTP Methods Exemption', () => {
    beforeEach(async () => {
      app.get('/safe-get', async () => ({ method: 'GET' }));
      app.head('/safe-head', async (req, reply) => {
        reply.header('x-safe-head', 'true');
        return reply.status(200).send();
      });
      app.options('/safe-options', async (req, reply) => {
        reply.header('allow', 'GET, HEAD, OPTIONS, POST');
        return reply.status(200).send();
      });
      await app.ready();
    });

    it('permits safe GET requests without CSRF tokens or cookies', async () => {
      const res = await app.inject({ method: 'GET', url: '/safe-get' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ method: 'GET' });
    });

    it('permits safe HEAD requests without CSRF tokens or cookies', async () => {
      const res = await app.inject({ method: 'HEAD', url: '/safe-head' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-safe-head']).toBe('true');
    });

    it('permits safe OPTIONS requests without CSRF tokens or cookies', async () => {
      const res = await app.inject({ method: 'OPTIONS', url: '/safe-options' });
      expect(res.statusCode).toBe(200);
      expect(res.headers.allow).toBe('GET, HEAD, OPTIONS, POST');
    });
  });

  // =========================================================================
  // 3. Rejection of POST without CSRF token
  // =========================================================================
  describe('3. Rejection of POST without CSRF Token', () => {
    beforeEach(async () => {
      app.post('/unsafe-post', async () => ({ success: true }));
      app.get('/get-token', async (req, reply) => ({ token: reply.generateCsrf() }));
      await app.ready();
    });

    it('rejects POST with completely missing token and cookie (HTTP 403 and CSRF_TOKEN_INVALID)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        payload: { field: 'value' },
      });

      expect(res.statusCode).toBe(403);
      const body = res.json();
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe('CSRF_TOKEN_INVALID');
      expect(body.error.message).toBe('Permission denied');
      expect(typeof body.error.request_id).toBe('string');
      expect(body.error.details).toEqual({});
    });

    it('rejects POST with secret cookie present but missing x-csrf-token header', async () => {
      const tokenRes = await app.inject({ method: 'GET', url: '/get-token' });
      const cookieHeader = tokenRes.headers['set-cookie']?.toString().split(';')[0];

      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          cookie: cookieHeader,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('rejects POST with x-csrf-token header present but missing secret cookie', async () => {
      const tokenRes = await app.inject({ method: 'GET', url: '/get-token' });
      const validToken = tokenRes.json().token;

      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          'x-csrf-token': validToken,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });
  });

  // =========================================================================
  // 4. Rejection of PUT, PATCH, DELETE without CSRF token
  // =========================================================================
  describe('4. Rejection of Unsafe Methods (PUT, PATCH, DELETE)', () => {
    beforeEach(async () => {
      app.put('/resource/1', async () => ({ method: 'PUT' }));
      app.patch('/resource/1', async () => ({ method: 'PATCH' }));
      app.delete('/resource/1', async () => ({ method: 'DELETE' }));
      await app.ready();
    });

    it('rejects PUT without CSRF token with HTTP 403 CSRF_TOKEN_INVALID', async () => {
      const res = await app.inject({ method: 'PUT', url: '/resource/1' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('rejects PATCH without CSRF token with HTTP 403 CSRF_TOKEN_INVALID', async () => {
      const res = await app.inject({ method: 'PATCH', url: '/resource/1' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('rejects DELETE without CSRF token with HTTP 403 CSRF_TOKEN_INVALID', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/resource/1' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });
  });

  // =========================================================================
  // 5. Rejection of malformed and tampered tokens
  // =========================================================================
  describe('5. Rejection of Malformed and Tampered Tokens', () => {
    let cookieHeader: string;
    let genuineToken: string;

    beforeEach(async () => {
      app.get('/get-token', async (req, reply) => ({ token: reply.generateCsrf() }));
      app.post('/unsafe-post', async () => ({ success: true }));
      await app.ready();

      const tokenRes = await app.inject({ method: 'GET', url: '/get-token' });
      genuineToken = tokenRes.json().token;
      cookieHeader = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;
    });

    it('rejects tampered token value (appended characters)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': `${genuineToken}modified`,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('rejects token generated against a different secret (forged token)', async () => {
      // Obtain a second token from an independent instance
      const secondApp = Fastify();
      await secondApp.register(errorHandlerPlugin);
      await secondApp.register(csrfPlugin);
      secondApp.get('/get-token-2', async (req, reply) => ({ token: reply.generateCsrf() }));
      await secondApp.ready();

      const secondTokenRes = await secondApp.inject({ method: 'GET', url: '/get-token-2' });
      const foreignToken = secondTokenRes.json().token;
      await secondApp.close();

      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          cookie: cookieHeader, // App 1 cookie
          'x-csrf-token': foreignToken, // App 2 token
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('rejects arbitrary placeholder strings (dummy tokens)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': 'csrf-token-placeholder',
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('rejects empty or whitespace-only token string', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': '    ',
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });
  });

  // =========================================================================
  // 6. Acceptance of genuine valid tokens generated by the plugin
  // =========================================================================
  describe('6. Acceptance of Genuine Valid Tokens', () => {
    it('accepts genuine valid token with matching CSRF cookie', async () => {
      app.get('/get-token', async (req, reply) => ({ token: reply.generateCsrf() }));
      app.post('/unsafe-post', async () => ({ success: true }));
      await app.ready();

      const tokenRes = await app.inject({ method: 'GET', url: '/get-token' });
      const genuineToken = tokenRes.json().token;
      const cookieHeader = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;

      const res = await app.inject({
        method: 'POST',
        url: '/unsafe-post',
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': genuineToken,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ success: true });
    });
  });

  // =========================================================================
  // 7. Token/header and CSRF cookie verification together
  // =========================================================================
  describe('7. Token and Cookie Pair Verification', () => {
    it('validates that token and secret cookie form an interdependent cryptographic pair', async () => {
      app.get('/get-token', async (req, reply) => ({ token: reply.generateCsrf() }));
      app.post('/api/action', async () => ({ ok: true }));
      await app.ready();

      const r1 = await app.inject({ method: 'GET', url: '/get-token' });
      const t1 = r1.json().token;
      const c1 = r1.headers['set-cookie']?.toString().split(';')[0]!;

      const r2 = await app.inject({ method: 'GET', url: '/get-token' });
      const t2 = r2.json().token;
      const c2 = r2.headers['set-cookie']?.toString().split(';')[0]!;

      // Pair 1 succeeds
      const ok1 = await app.inject({
        method: 'POST',
        url: '/api/action',
        headers: { cookie: c1, 'x-csrf-token': t1 },
      });
      expect(ok1.statusCode).toBe(200);

      // Pair 2 succeeds
      const ok2 = await app.inject({
        method: 'POST',
        url: '/api/action',
        headers: { cookie: c2, 'x-csrf-token': t2 },
      });
      expect(ok2.statusCode).toBe(200);

      // Mixed pair (c1 with t2) fails
      const bad = await app.inject({
        method: 'POST',
        url: '/api/action',
        headers: { cookie: c1, 'x-csrf-token': t2 },
      });
      expect(bad.statusCode).toBe(403);
      expect(bad.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });
  });

  // =========================================================================
  // 8. Bootstrap login exception limited to POST /auth/login
  // =========================================================================
  describe('8. Bootstrap Login Exception', () => {
    beforeEach(async () => {
      app.post('/auth/login', async () => ({ login: 'success' }));
      app.post('/auth/login/callback', async () => ({ callback: true }));
      app.post('/auth/register', async () => ({ register: true }));
      app.put('/auth/login', async () => ({ put: true }));
      app.delete('/auth/login', async () => ({ delete: true }));
      await app.ready();
    });

    it('permits unauthenticated POST /auth/login without CSRF token or cookie', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { username: 'test_user', password: 'secret_password' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ login: 'success' });
    });

    it('permits unauthenticated POST /auth/login with query strings (exact path match)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login?redirect=/dashboard&client=web',
        payload: { username: 'test_user' },
      });

      expect(res.statusCode).toBe(200);
    });

    it('does NOT exempt subpaths like POST /auth/login/callback', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login/callback',
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('does NOT exempt other auth routes like POST /auth/register', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/register',
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('does NOT exempt non-POST methods on /auth/login (PUT, DELETE fail closed)', async () => {
      const putRes = await app.inject({ method: 'PUT', url: '/auth/login' });
      expect(putRes.statusCode).toBe(403);

      const delRes = await app.inject({ method: 'DELETE', url: '/auth/login' });
      expect(delRes.statusCode).toBe(403);
    });

    it('fails closed if POST /auth/login is explicitly declared with config: { csrf: true }', async () => {
      const strictApp = Fastify();
      await strictApp.register(errorHandlerPlugin);
      await strictApp.register(csrfPlugin);

      strictApp.post('/auth/login', { config: { csrf: true } }, async () => ({ strict: true }));
      await strictApp.ready();

      const res = await strictApp.inject({ method: 'POST', url: '/auth/login' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
      await strictApp.close();
    });

    it('fails closed if POST /auth/login is explicitly declared with config: { protected: true }', async () => {
      const strictApp = Fastify();
      await strictApp.register(errorHandlerPlugin);
      await strictApp.register(csrfPlugin);

      strictApp.post('/auth/login', { config: { protected: true } }, async () => ({ protected: true }));
      await strictApp.ready();

      const res = await strictApp.inject({ method: 'POST', url: '/auth/login' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
      await strictApp.close();
    });

    it('fails closed if POST /auth/login is explicitly declared with config: { auth: true }', async () => {
      const strictApp = Fastify();
      await strictApp.register(errorHandlerPlugin);
      await strictApp.register(csrfPlugin);

      strictApp.post('/auth/login', { config: { auth: true } }, async () => ({ auth: true }));
      await strictApp.ready();

      const res = await strictApp.inject({ method: 'POST', url: '/auth/login' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
      await strictApp.close();
    });

    it('fails closed if POST /auth/login is explicitly declared with config: { requireAuth: true }', async () => {
      const strictApp = Fastify();
      await strictApp.register(errorHandlerPlugin);
      await strictApp.register(csrfPlugin);

      strictApp.post('/auth/login', { config: { requireAuth: true } }, async () => ({ requireAuth: true }));
      await strictApp.ready();

      const res = await strictApp.inject({ method: 'POST', url: '/auth/login' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
      await strictApp.close();
    });

    it('fails closed if POST /auth/login is explicitly declared with config: { requireCsrf: true }', async () => {
      const strictApp = Fastify();
      await strictApp.register(errorHandlerPlugin);
      await strictApp.register(csrfPlugin);

      strictApp.post('/auth/login', { config: { requireCsrf: true } }, async () => ({ requireCsrf: true }));
      await strictApp.ready();

      const res = await strictApp.inject({ method: 'POST', url: '/auth/login' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
      await strictApp.close();
    });
  });

  // =========================================================================
  // 9. Logout POST protected from CSRF
  // =========================================================================
  describe('9. POST /auth/logout Protection', () => {
    beforeEach(async () => {
      app.get('/get-token', async (req, reply) => ({ token: reply.generateCsrf() }));
      app.post('/auth/logout', async () => ({ logout: true }));
      await app.ready();
    });

    it('strictly requires CSRF token for POST /auth/logout (rejects missing token)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/logout',
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('allows POST /auth/logout when genuine CSRF token and cookie are supplied', async () => {
      const tokenRes = await app.inject({ method: 'GET', url: '/get-token' });
      const genuineToken = tokenRes.json().token;
      const cookieHeader = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;

      const res = await app.inject({
        method: 'POST',
        url: '/auth/logout',
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': genuineToken,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ logout: true });
    });
  });

  // =========================================================================
  // 10. Explicit public routes are not automatically exempt from unsafe-method CSRF protection
  // =========================================================================
  describe('10. Public Routes vs CSRF Protection', () => {
    it('does NOT exempt routes marked public for authentication from CSRF on unsafe methods', async () => {
      app.post('/public-submission', { config: { public: true } }, async () => ({ ok: true }));
      await app.ready();

      const res = await app.inject({
        method: 'POST',
        url: '/public-submission',
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });

    it('exempts route only when explicitly configured with config: { csrf: false }', async () => {
      app.post('/webhook', { config: { csrf: false } }, async () => ({ webhook: 'received' }));
      await app.ready();

      const res = await app.inject({
        method: 'POST',
        url: '/webhook',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ webhook: 'received' });
    });

    it('fails closed if route has conflicting config { csrf: false, protected: true }', async () => {
      app.post('/conflicting', { config: { csrf: false, protected: true } }, async () => ({ ok: true }));
      await app.ready();

      const res = await app.inject({
        method: 'POST',
        url: '/conflicting',
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });
  });

  // =========================================================================
  // 11. Nested Fastify routes cannot bypass enforcement
  // =========================================================================
  describe('11. Nested Fastify Routes Enforcement', () => {
    it('enforces CSRF across child plugins and route prefixes', async () => {
      await app.register(
        async (childInstance) => {
          childInstance.post('/nested-action', async () => ({ nested: true }));
          childInstance.register(
            async (grandchild) => {
              grandchild.post('/deep', async () => ({ deep: true }));
            },
            { prefix: '/v2' }
          );
        },
        { prefix: '/api/v1' }
      );
      await app.ready();

      // Child route fails without CSRF
      const r1 = await app.inject({ method: 'POST', url: '/api/v1/nested-action' });
      expect(r1.statusCode).toBe(403);
      expect(r1.json().error.code).toBe('CSRF_TOKEN_INVALID');

      // Grandchild route fails without CSRF
      const r2 = await app.inject({ method: 'POST', url: '/api/v1/v2/deep' });
      expect(r2.statusCode).toBe(403);
      expect(r2.json().error.code).toBe('CSRF_TOKEN_INVALID');
    });
  });

  // =========================================================================
  // 12. Production Secure cookie enforcement
  // =========================================================================
  describe('12. Production Secure Cookie Enforcement', () => {
    const originalEnv = process.env.NODE_ENV;

    afterEach(() => {
      process.env.NODE_ENV = originalEnv;
    });

    it('strictly enforces Secure=true in production even if caller attempts secure: false', async () => {
      process.env.NODE_ENV = 'production';

      const prodApp = Fastify();
      await prodApp.register(errorHandlerPlugin);
      await prodApp.register(csrfPlugin, { secure: false, secret: 'test-production-secret-key-123456789' });

      prodApp.get('/token', async (req, reply) => {
        return { token: reply.generateCsrf({ secure: false } as any) };
      });
      await prodApp.ready();

      const res = await prodApp.inject({ method: 'GET', url: '/token' });
      const parsed = parseCookieHeader(res.headers['set-cookie']);
      expect(parsed.secure).toBe(true);

      await prodApp.close();
    });

    it('permits non-secure cookies in test/development when secure is not set', async () => {
      process.env.NODE_ENV = 'test';

      const devApp = Fastify();
      await devApp.register(errorHandlerPlugin);
      await devApp.register(csrfPlugin);

      devApp.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      await devApp.ready();

      const res = await devApp.inject({ method: 'GET', url: '/token' });
      const parsed = parseCookieHeader(res.headers['set-cookie']);
      expect(parsed.secure).toBeUndefined();

      await devApp.close();
    });
  });

  // =========================================================================
  // 13. HttpOnly, SameSite, Path, and cookie integrity properties
  // =========================================================================
  describe('13. Rigid Cookie Invariants', () => {
    it('rigidly enforces HttpOnly=true, SameSite=Lax, and Path=/', async () => {
      app.get('/token', async (req, reply) => {
        // Attempt weakening via generateCsrf caller arguments
        const token = reply.generateCsrf({
          httpOnly: false,
          sameSite: 'none',
          path: '/subpath',
        } as any);
        return { token };
      });
      await app.ready();

      const res = await app.inject({ method: 'GET', url: '/token' });
      const parsed = parseCookieHeader(res.headers['set-cookie']);

      expect(parsed.name).toBe(DEFAULT_CSRF_COOKIE_NAME);
      expect(parsed.httponly).toBe(true);
      expect(parsed.samesite?.toString().toLowerCase()).toBe('lax');
      expect(parsed.path).toBe('/');
    });

    it('rejects overly broad cookie domains like .com or single labels', async () => {
      const domainApp = Fastify();
      await domainApp.register(errorHandlerPlugin);
      await domainApp.register(csrfPlugin, { domain: '.com' });

      domainApp.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      await domainApp.ready();

      const res = await domainApp.inject({ method: 'GET', url: '/token' });
      const parsed = parseCookieHeader(res.headers['set-cookie']);
      expect(parsed.domain).toBeUndefined();

      await domainApp.close();
    });
  });

  // =========================================================================
  // 14. Consistent HTTP 403 and standardized CSRF error response
  // =========================================================================
  describe('14. Standard Error Envelope Conformance', () => {
    it('returns exact standard error envelope with request_id and no leaked internal data', async () => {
      app.post('/api/action', async () => ({ ok: true }));
      await app.ready();

      const res = await app.inject({
        method: 'POST',
        url: '/api/action',
        headers: {
          'x-request-id': 'custom-req-id-12345',
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.headers['content-type']).toContain('application/json');

      const body = res.json();
      expect(body).toEqual({
        error: {
          code: 'CSRF_TOKEN_INVALID',
          message: 'Permission denied',
          request_id: 'custom-req-id-12345',
          details: {},
        },
      });
    });
  });

  // =========================================================================
  // 15. CSRF plugin behavior alongside T020 Authentication
  // =========================================================================
  describe('15. Integration with T020 Authentication', () => {
    it('fails closed on POST when valid auth session cookie is present but CSRF is omitted', async () => {
      const combinedApp = Fastify();
      await combinedApp.register(errorHandlerPlugin);
      await combinedApp.register(csrfPlugin);
      // Register authPlugin with mock services
      await combinedApp.register(authPlugin, {
        sessionService: {
          validateSession: async () => ({ id: 's1', user_id: 'u1', token_digest: 'd', expires_at: new Date() }),
          verifySession: async () => ({ valid: true, session: null }),
        } as any,
        userService: {
          findById: async () => ({ id: 'u1', username: 'john', is_active: true }),
          sanitizeUser: (u: any) => u,
        } as any,
      });

      combinedApp.post('/api/account', async () => ({ updated: true }));
      await combinedApp.ready();

      const validSessionToken = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP1';

      // Valid session cookie, but NO CSRF token
      const res = await combinedApp.inject({
        method: 'POST',
        url: '/api/account',
        headers: {
          cookie: `session=${validSessionToken}`,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');

      await combinedApp.close();
    });

    it('allows request when BOTH valid auth session and valid CSRF token are provided', async () => {
      const combinedApp = Fastify();
      await combinedApp.register(errorHandlerPlugin);
      await combinedApp.register(csrfPlugin);
      await combinedApp.register(authPlugin, {
        sessionService: {
          validateSession: async () => ({ id: 's1', user_id: 'u1', token_digest: 'd', expires_at: new Date() }),
        } as any,
        userService: {
          findById: async () => ({ id: 'u1', username: 'john', is_active: true }),
          sanitizeUser: (u: any) => u,
        } as any,
      });

      combinedApp.get('/get-csrf', { config: { public: true } }, async (req, reply) => ({
        token: reply.generateCsrf(),
      }));
      combinedApp.post('/api/account', async () => ({ updated: true }));
      await combinedApp.ready();

      const validSessionToken = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP1';
      const csrfRes = await combinedApp.inject({ method: 'GET', url: '/get-csrf' });
      const csrfToken = csrfRes.json().token;
      const csrfCookie = csrfRes.headers['set-cookie']?.toString().split(';')[0];

      const res = await combinedApp.inject({
        method: 'POST',
        url: '/api/account',
        headers: {
          cookie: `session=${validSessionToken}; ${csrfCookie}`,
          'x-csrf-token': csrfToken,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ updated: true });

      await combinedApp.close();
    });
  });

  // =========================================================================
  // 16. Cookie Tossing Resistance and Fail-Closed Configuration
  // =========================================================================
  describe('16. Cookie Tossing Resistance and Fail-Closed Configuration (Finding 2)', () => {
    const originalEnv = process.env.NODE_ENV;

    afterEach(() => {
      process.env.NODE_ENV = originalEnv;
    });

    it('fails closed during plugin registration when signed: true is enabled but no secret is configured', async () => {
      const appWithoutSecret = Fastify();
      await appWithoutSecret.register(errorHandlerPlugin);

      await expect(
        appWithoutSecret.register(csrfPlugin, { signed: true })
      ).rejects.toThrow(/cookie signing is required/i);

      await appWithoutSecret.close();
    });

    it('fails closed during plugin registration when signing secret is empty string or whitespace', async () => {
      const appWithEmptySecret = Fastify();
      await appWithEmptySecret.register(errorHandlerPlugin);

      await expect(
        appWithEmptySecret.register(csrfPlugin, { signed: true, secret: '   ' })
      ).rejects.toThrow();

      await appWithEmptySecret.close();
    });

    it('fails closed during plugin registration when supplied secret is less than 32 bytes (short secret rejected)', async () => {
      const appWithShortSecret = Fastify();
      await appWithShortSecret.register(errorHandlerPlugin);

      // Test short secrets of varying lengths below 32 bytes
      for (const shortKey of ['1', 'short-secret', 'sixteen-byte-key', 'twenty-byte-key-test!', 'thirty-one-byte-secret-key-1234']) {
        await expect(
          appWithShortSecret.register(csrfPlugin, { signed: true, secret: shortKey })
        ).rejects.toThrow(/at least 32 bytes/i);
      }

      await appWithShortSecret.close();
    });

    it('clearly distinguishes locally configured signing secret from externally registered cookie signer', async () => {
      const appWithExternalSigner = Fastify();
      await appWithExternalSigner.register(errorHandlerPlugin);
      // Pre-register cookie plugin with a strong external secret (32+ bytes)
      await appWithExternalSigner.register(fastifyCookie, { secret: 'externally-configured-secret-key-1234567890' });
      // Register csrfPlugin without supplying local secret: should recognize and trust external signer
      await appWithExternalSigner.register(csrfPlugin, { signed: true });

      appWithExternalSigner.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      appWithExternalSigner.post('/action', async () => ({ ok: true }));
      await appWithExternalSigner.ready();

      const tokenRes = await appWithExternalSigner.inject({ method: 'GET', url: '/token' });
      expect(tokenRes.statusCode).toBe(200);
      const token = tokenRes.json().token;
      const cookieHeader = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;

      // Verify the cookie was signed using external signer
      expect(cookieHeader).toContain('.');

      const postRes = await appWithExternalSigner.inject({
        method: 'POST',
        url: '/action',
        headers: { cookie: cookieHeader, 'x-csrf-token': token },
      });
      expect(postRes.statusCode).toBe(200);

      await appWithExternalSigner.close();
    });

    it('fails closed during plugin registration if @fastify/cookie was pre-registered without secret but signed: true is enabled', async () => {
      const appPreRegistered = Fastify();
      await appPreRegistered.register(errorHandlerPlugin);
      // Pre-register cookie plugin without secret
      await appPreRegistered.register(fastifyCookie);

      await expect(
        appPreRegistered.register(csrfPlugin, { signed: true })
      ).rejects.toThrow(/without a signing secret/i);

      await appPreRegistered.close();
    });

    it('fails closed in production environment when no cookie signing secret is configured', async () => {
      process.env.NODE_ENV = 'production';
      const prodAppWithoutSecret = Fastify();
      await prodAppWithoutSecret.register(errorHandlerPlugin);

      await expect(
        prodAppWithoutSecret.register(csrfPlugin)
      ).rejects.toThrow(/cookie signing is required/i);

      await prodAppWithoutSecret.close();
    });

    it('succeeds in production environment when valid cookie signing secret is configured and enforces signed and secure cookie', async () => {
      process.env.NODE_ENV = 'production';
      const prodApp = Fastify();
      await prodApp.register(errorHandlerPlugin);
      await prodApp.register(csrfPlugin, { secret: 'trusted-prod-secret-key-1234567890' });

      prodApp.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      prodApp.post('/action', async () => ({ success: true }));
      await prodApp.ready();

      const tokenRes = await prodApp.inject({ method: 'GET', url: '/token' });
      expect(tokenRes.statusCode).toBe(200);

      const cookieHeader = tokenRes.headers['set-cookie']?.toString() || '';
      const parsed = parseCookieHeader(cookieHeader);

      // Verify Secure is enforced in production
      expect(parsed.secure).toBe(true);
      // Verify cookie value is signed (contains HMAC signature separator '.')
      expect(parsed.value?.toString()).toContain('.');

      const token = tokenRes.json().token;
      const cookiePair = cookieHeader.split(';')[0];

      // Request with genuine signed cookie and token succeeds
      const postRes = await prodApp.inject({
        method: 'POST',
        url: '/action',
        headers: {
          cookie: cookiePair,
          'x-csrf-token': token,
        },
      });
      expect(postRes.statusCode).toBe(200);
      expect(postRes.json()).toEqual({ success: true });

      await prodApp.close();
    });

    it('rejects injected unsigned cookie (cookie tossing attack) in signed mode with HTTP 403 CSRF_TOKEN_INVALID', async () => {
      const signedApp = Fastify();
      await signedApp.register(errorHandlerPlugin);
      await signedApp.register(fastifyCookie, { secret: 'secret-signature-key-1234567890' });
      await signedApp.register(csrfPlugin, { signed: true });

      signedApp.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      signedApp.post('/api/action', async () => ({ ok: true }));
      await signedApp.ready();

      const tokenRes = await signedApp.inject({ method: 'GET', url: '/token' });
      const validToken = tokenRes.json().token;

      // Attacker attempts cookie tossing by injecting an unsigned _csrf cookie from an untrusted domain
      const injectedUnsignedCookie = '_csrf=attacker_injected_secret_value_123';

      const res = await signedApp.inject({
        method: 'POST',
        url: '/api/action',
        headers: {
          cookie: injectedUnsignedCookie,
          'x-csrf-token': validToken,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');

      await signedApp.close();
    });

    it('rejects tampered signed cookie in signed mode with HTTP 403 CSRF_TOKEN_INVALID', async () => {
      const signedApp = Fastify();
      await signedApp.register(errorHandlerPlugin);
      await signedApp.register(fastifyCookie, { secret: 'secret-signature-key-1234567890' });
      await signedApp.register(csrfPlugin, { signed: true });

      signedApp.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      signedApp.post('/api/action', async () => ({ ok: true }));
      await signedApp.ready();

      const tokenRes = await signedApp.inject({ method: 'GET', url: '/token' });
      const validToken = tokenRes.json().token;
      const cookieHeader = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;

      // Tamper signed cookie value
      const tamperedCookie = `${cookieHeader}tampered`;

      const res = await signedApp.inject({
        method: 'POST',
        url: '/api/action',
        headers: {
          cookie: tamperedCookie,
          'x-csrf-token': validToken,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');

      await signedApp.close();
    });

    it('rejects cookie signed with foreign untrusted secret in signed mode with HTTP 403 CSRF_TOKEN_INVALID', async () => {
      const app1 = Fastify();
      await app1.register(errorHandlerPlugin);
      await app1.register(fastifyCookie, { secret: 'secret-key-instance-one-123456789' });
      await app1.register(csrfPlugin, { signed: true });
      app1.get('/token1', async (req, reply) => ({ token: reply.generateCsrf() }));
      await app1.ready();

      const tokenRes1 = await app1.inject({ method: 'GET', url: '/token1' });
      const cookie1 = tokenRes1.headers['set-cookie']?.toString().split(';')[0]!;
      const token1 = tokenRes1.json().token;
      await app1.close();

      const app2 = Fastify();
      await app2.register(errorHandlerPlugin);
      await app2.register(fastifyCookie, { secret: 'secret-key-instance-two-different987' });
      await app2.register(csrfPlugin, { signed: true });
      app2.post('/action', async () => ({ ok: true }));
      await app2.ready();

      // Send cookie from app1 (signed with foreign key) to app2
      const res = await app2.inject({
        method: 'POST',
        url: '/action',
        headers: {
          cookie: cookie1,
          'x-csrf-token': token1,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_TOKEN_INVALID');

      await app2.close();
    });
  });

  // =========================================================================
  // 17. Absence of secret/token leakage in errors and logs
  // =========================================================================
  describe('17. Leak Prevention', () => {
    it('does not leak secrets, token strings, stack traces, or SQL in error response', async () => {
      app.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      app.post('/unsafe', async () => ({ ok: true }));
      await app.ready();

      const tokenRes = await app.inject({ method: 'GET', url: '/token' });
      const secretCookie = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;
      const secretValue = secretCookie.split('=')[1];

      const res = await app.inject({
        method: 'POST',
        url: '/unsafe',
        headers: {
          cookie: secretCookie,
          'x-csrf-token': 'bad-token-attempt',
        },
      });

      const bodyText = res.body;
      expect(bodyText).not.toContain(secretValue);
      expect(bodyText).not.toContain('bad-token-attempt');
      expect(bodyText).not.toContain('stack');
      expect(bodyText).not.toContain('SELECT');
      expect(bodyText).not.toContain('node_modules');
    });
  });

  // =========================================================================
  // 18. Supported Fastify APIs and Mutation Avoidance (Finding 2)
  // =========================================================================
  describe('18. Supported Fastify APIs and Mutation Avoidance (Finding 2)', () => {
    it('preserves the official fastify.csrfProtection decorator and uses it in route hooks', async () => {
      const testApp = Fastify();
      await testApp.register(errorHandlerPlugin);
      await testApp.register(csrfPlugin);

      expect(testApp.hasDecorator('csrfProtection')).toBe(true);
      expect(typeof testApp.csrfProtection).toBe('function');

      // Test explicit route preHandler using the official decorator
      testApp.get('/token', async (req, reply) => ({ token: reply.generateCsrf() }));
      testApp.post('/protected-route', { preHandler: testApp.csrfProtection }, async () => ({ protected: true }));
      await testApp.ready();

      // Rejected without CSRF
      const rejectRes = await testApp.inject({ method: 'POST', url: '/protected-route' });
      expect(rejectRes.statusCode).toBe(403);
      expect(rejectRes.json().error.code).toBe('CSRF_TOKEN_INVALID');

      // Accepted with valid CSRF
      const tokenRes = await testApp.inject({ method: 'GET', url: '/token' });
      const cookie = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;
      const token = tokenRes.json().token;

      const acceptRes = await testApp.inject({
        method: 'POST',
        url: '/protected-route',
        headers: { cookie, 'x-csrf-token': token },
      });
      expect(acceptRes.statusCode).toBe(200);
      expect(acceptRes.json()).toEqual({ protected: true });

      await testApp.close();
    });

    it('enforces rigid cookie attributes across nested plugin scopes and route prefixes', async () => {
      const parentApp = Fastify();
      await parentApp.register(errorHandlerPlugin);
      await parentApp.register(csrfPlugin);

      // Register nested child plugin with route prefix
      await parentApp.register(
        async (childInstance) => {
          childInstance.get('/child-token', async (req, reply) => {
            // Attempt to weaken cookie options in child scope
            return {
              token: reply.generateCsrf({
                httpOnly: false,
                sameSite: 'none',
                path: '/nested-only',
              } as any),
            };
          });

          childInstance.post('/child-action', async () => ({ childOk: true }));
        },
        { prefix: '/v1/nested' }
      );

      await parentApp.ready();

      // Verify rigid attributes on child route token generation
      const tokenRes = await parentApp.inject({ method: 'GET', url: '/v1/nested/child-token' });
      expect(tokenRes.statusCode).toBe(200);

      const parsed = parseCookieHeader(tokenRes.headers['set-cookie']);
      expect(parsed.name).toBe(DEFAULT_CSRF_COOKIE_NAME);
      expect(parsed.httponly).toBe(true);
      expect(parsed.samesite?.toString().toLowerCase()).toBe('lax');
      expect(parsed.path).toBe('/');

      // Verify CSRF protection applies in nested route
      const childReject = await parentApp.inject({ method: 'POST', url: '/v1/nested/child-action' });
      expect(childReject.statusCode).toBe(403);
      expect(childReject.json().error.code).toBe('CSRF_TOKEN_INVALID');

      const cookie = tokenRes.headers['set-cookie']?.toString().split(';')[0]!;
      const token = tokenRes.json().token;

      const childAccept = await parentApp.inject({
        method: 'POST',
        url: '/v1/nested/child-action',
        headers: { cookie, 'x-csrf-token': token },
      });
      expect(childAccept.statusCode).toBe(200);
      expect(childAccept.json()).toEqual({ childOk: true });

      await parentApp.close();
    });

    it('maintains strict isolation across separate Fastify instances without cross-contamination', async () => {
      const appA = Fastify();
      await appA.register(errorHandlerPlugin);
      await appA.register(csrfPlugin, { signed: true, secret: 'instance-a-signing-secret-key-12345678' });
      appA.get('/token-a', async (req, reply) => ({ token: reply.generateCsrf() }));
      appA.post('/action-a', async () => ({ fromA: true }));
      await appA.ready();

      const appB = Fastify();
      await appB.register(errorHandlerPlugin);
      await appB.register(csrfPlugin, { signed: true, secret: 'instance-b-signing-secret-key-87654321' });
      appB.get('/token-b', async (req, reply) => ({ token: reply.generateCsrf() }));
      appB.post('/action-b', async () => ({ fromB: true }));
      await appB.ready();

      const tokenResA = await appA.inject({ method: 'GET', url: '/token-a' });
      const cookieA = tokenResA.headers['set-cookie']?.toString().split(';')[0]!;
      const tokenA = tokenResA.json().token;

      const tokenResB = await appB.inject({ method: 'GET', url: '/token-b' });
      const cookieB = tokenResB.headers['set-cookie']?.toString().split(';')[0]!;
      const tokenB = tokenResB.json().token;

      // Both instances work independently
      const okA = await appA.inject({
        method: 'POST',
        url: '/action-a',
        headers: { cookie: cookieA, 'x-csrf-token': tokenA },
      });
      expect(okA.statusCode).toBe(200);

      const okB = await appB.inject({
        method: 'POST',
        url: '/action-b',
        headers: { cookie: cookieB, 'x-csrf-token': tokenB },
      });
      expect(okB.statusCode).toBe(200);

      // Cross-instance token replay fails (token A on app B)
      const badCross = await appB.inject({
        method: 'POST',
        url: '/action-b',
        headers: { cookie: cookieA, 'x-csrf-token': tokenA },
      });
      expect(badCross.statusCode).toBe(403);
      expect(badCross.json().error.code).toBe('CSRF_TOKEN_INVALID');

      await appA.close();
      await appB.close();
    });

    it('preserves official reply.generateCsrf() behavior and compatibility', async () => {
      const app = Fastify();
      await app.register(errorHandlerPlugin);
      await app.register(csrfPlugin);

      app.get('/gen', async (req, reply) => {
        expect(typeof reply.generateCsrf).toBe('function');
        const token = reply.generateCsrf();
        expect(typeof token).toBe('string');
        expect(token.length).toBeGreaterThan(10);
        return { token };
      });
      await app.ready();

      const res = await app.inject({ method: 'GET', url: '/gen' });
      expect(res.statusCode).toBe(200);
      expect(typeof res.json().token).toBe('string');
      expect(res.headers['set-cookie']).toBeDefined();

      await app.close();
    });
  });
});

// #212 (decisions 7252803915, 7253261853): where a request with a session carries no usable `_csrf`
// cookie, the plugin gives the session's derived secret instead of a random one.
describe('CSRF secret derived from the session (#212)', () => {
  const SESSION_ID = 'a'.repeat(64);
  const KEY = 'unit-test-cookie-secret-at-least-32-bytes-long';
  const savedEnv = { COOKIE_SECRET: process.env.COOKIE_SECRET, CSRF_SECRET: process.env.CSRF_SECRET };
  const apps: FastifyInstance[] = [];

  beforeEach(() => {
    delete process.env.COOKIE_SECRET;
    delete process.env.CSRF_SECRET;
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // A bare app whose request has the session named by its `x-session-id` header, as the auth plugin
  // would set it, and none without that header.
  const appWith = async (options: { signed?: boolean; cookieSecret?: string } = {}): Promise<FastifyInstance> => {
    const app = Fastify();
    apps.push(app);
    await app.register(errorHandlerPlugin);
    await app.register(csrfPlugin, options);
    app.decorateRequest('session', null);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-session-id'];
      if (typeof id === 'string') {
        request.session = { id, user_id: 'u', expires_at: new Date(), created_at: new Date() };
      }
    });
    app.get('/token', async (_request, reply) => ({ token: reply.generateCsrf() }));
    app.get('/secure-token', async (_request, reply) => ({ token: reply.generateCsrf({ secure: true }) }));
    app.post('/write', async () => ({ ok: true }));
    await app.ready();
    return app;
  };

  const tokenOf = async (app: FastifyInstance, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: 'GET', url: '/token', headers });
    expect(res.statusCode).toBe(200);
    const cookie = parseCookieHeader(res.headers['set-cookie']);
    expect(cookie.name).toBe(DEFAULT_CSRF_COOKIE_NAME);
    return { token: res.json().token as string, cookie: String(cookie.value) };
  };

  // The secret a signed `_csrf` cookie value holds.
  const secretOf = (app: FastifyInstance, cookieValue: string): string => {
    const unsigned = app.unsignCookie(decodeURIComponent(cookieValue));
    expect(unsigned.valid).toBe(true);
    return unsigned.value!;
  };

  it('mints a random secret, as before, for a request with no session', async () => {
    const app = await appWith();
    const first = await tokenOf(app);
    const second = await tokenOf(app);
    expect(second.cookie).not.toBe(first.cookie);
  });

  it('gives one secret to every token of a session when cookies are not signed, and a crossed token and cookie pass', async () => {
    const app = await appWith({ signed: false });
    const first = await tokenOf(app, { 'x-session-id': SESSION_ID });
    const second = await tokenOf(app, { 'x-session-id': SESSION_ID });
    expect(second.cookie).toBe(first.cookie);
    expect(first.cookie).not.toContain('.');

    const res = await app.inject({
      method: 'POST',
      url: '/write',
      headers: { cookie: `${DEFAULT_CSRF_COOKIE_NAME}=${second.cookie}`, 'x-csrf-token': first.token },
    });
    expect(res.statusCode).toBe(200);
  });

  it('gives one session the same secret in two processes that share the key, so it survives a restart', async () => {
    const before = await appWith({ signed: true, cookieSecret: KEY });
    const after = await appWith({ signed: true, cookieSecret: KEY });
    const first = await tokenOf(before, { 'x-session-id': SESSION_ID });
    const second = await tokenOf(after, { 'x-session-id': SESSION_ID });
    expect(secretOf(after, second.cookie)).toBe(secretOf(before, first.cookie));

    const res = await after.inject({
      method: 'POST',
      url: '/write',
      headers: { cookie: `${DEFAULT_CSRF_COOKIE_NAME}=${second.cookie}`, 'x-csrf-token': first.token },
    });
    expect(res.statusCode).toBe(200);
  });

  it('takes the key as cookies are signed with it, so a configured secret with whitespace around it gives the same secret', async () => {
    const plain = await appWith({ signed: true, cookieSecret: KEY });
    const padded = await appWith({ signed: true, cookieSecret: `  ${KEY}\n` });
    const first = await tokenOf(plain, { 'x-session-id': SESSION_ID });
    const second = await tokenOf(padded, { 'x-session-id': SESSION_ID });
    expect(secretOf(padded, second.cookie)).toBe(secretOf(plain, first.cookie));
  });

  it('sets the derived cookie with the cookie options its caller gives, as the library sets its own', async () => {
    const app = await appWith({ signed: false });
    for (const headers of [{}, { 'x-session-id': SESSION_ID }]) {
      const res = await app.inject({ method: 'GET', url: '/secure-token', headers });
      expect(res.statusCode).toBe(200);
      expect(parseCookieHeader(res.headers['set-cookie'])).toMatchObject({ name: DEFAULT_CSRF_COOKIE_NAME, secure: true });
    }
  });

  it('gives one session a different secret in each process when no key is configured, and the same one within a process', async () => {
    const one = await appWith();
    const other = await appWith();
    const first = await tokenOf(one, { 'x-session-id': SESSION_ID });
    const again = await tokenOf(one, { 'x-session-id': SESSION_ID });
    const elsewhere = await tokenOf(other, { 'x-session-id': SESSION_ID });
    expect(again.cookie).toBe(first.cookie);
    expect(elsewhere.cookie).not.toBe(first.cookie);
  });

  it('keeps the secret apart from the signature @fastify/cookie makes over the session id with the same key', async () => {
    const app = await appWith({ signed: true, cookieSecret: KEY });
    const { cookie } = await tokenOf(app, { 'x-session-id': SESSION_ID });
    const secret = Buffer.from(secretOf(app, cookie), 'base64url');

    const signed = app.signCookie(SESSION_ID);
    const signature = Buffer.from(signed.slice(SESSION_ID.length + 1), 'base64');
    expect(signature.length).toBe(32);
    expect(secret.equals(signature)).toBe(false);
  });
});
