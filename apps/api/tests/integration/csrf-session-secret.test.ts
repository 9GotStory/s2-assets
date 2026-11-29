import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { HARNESS_COOKIE_SECRET, startApiHarness, type ApiHarness } from './support/api-harness.ts';

const PASSWORD = 'Password123!';

// #212 (decision 7252803915, brief 7252812658): a session-check with no usable `_csrf` cookie gives the
// session's own CSRF secret, so every session-check of one session gives a token for the same secret.
describe('CSRF secret derived from the session (#212)', () => {
  let api: ApiHarness;
  let users = 0;
  const logLines: string[] = [];

  // A response's Set-Cookie headers, attributes included.
  const setCookieHeaders = (res: LightMyRequestResponse): string[] => {
    const header = res.headers['set-cookie'];
    return header === undefined ? [] : Array.isArray(header) ? header : [header];
  };

  // The `name=value` pairs of a response's Set-Cookie headers.
  const setCookies = (res: LightMyRequestResponse): string[] => setCookieHeaders(res).map((c) => c.split(';')[0]!);

  const csrfCookieOf = (res: LightMyRequestResponse): string | undefined =>
    setCookies(res).find((pair) => pair.startsWith('_csrf='));

  // The secret a signed `_csrf=value` pair holds, or undefined when its signature fails.
  const secretIn = (pair: string): string | undefined => {
    const unsigned = api.app.unsignCookie(decodeURIComponent(pair.slice('_csrf='.length)));
    return unsigned.valid ? unsigned.value! : undefined;
  };

  // A new user signed in through POST /auth/login, which sets only the session cookie.
  const signIn = async (username?: string): Promise<{ username: string; session: string }> => {
    const name = username ?? `csrf_212_${++users}`;
    if (username === undefined) {
      await api.actor(name, 'READ_ONLY');
    }
    const res = await api.app.inject({ method: 'POST', url: '/auth/login', payload: { username: name, password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    expect(csrfCookieOf(res)).toBeUndefined();
    const session = setCookies(res).find((pair) => pair.startsWith('session='));
    expect(session).toBeDefined();
    return { username: name, session: session! };
  };

  // The `_csrf` cookie a session-check of `session` sets when it carries no `_csrf` cookie.
  const freshCsrfCookie = async (session: string): Promise<string> => {
    const res = await sessionCheck(session);
    expect(res.statusCode).toBe(200);
    const cookie = csrfCookieOf(res);
    expect(cookie).toBeDefined();
    return cookie!;
  };

  const sessionCheck = (cookie: string) =>
    api.app.inject({ method: 'GET', url: '/auth/session-check', headers: { cookie } });

  const logout = (cookie: string, token: string) =>
    api.app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie, 'x-csrf-token': token } });

  beforeAll(async () => {
    api = await startApiHarness({
      logger: { level: 'trace', stream: { write: (line: string) => void logLines.push(line) } },
    });
  }, 120_000);

  afterAll(async () => {
    await api?.close();
  });

  it('gives two session-checks of one session, sent at once with no _csrf cookie, the same secret, so a crossed token and cookie still pass', async () => {
    const { session } = await signIn();

    const [first, second] = await Promise.all([sessionCheck(session), sessionCheck(session)]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const firstCookie = csrfCookieOf(first);
    const secondCookie = csrfCookieOf(second);
    expect(firstCookie).toBeDefined();
    expect(secondCookie).toBe(firstCookie);

    // The browser keeps the second answer's cookie while the page keeps the first answer's token.
    const res = await logout(`${session}; ${secondCookie}`, first.json().csrfToken);
    expect(res.statusCode).toBe(200);
  });

  it('gives two sessions of the same user different secrets', async () => {
    const { username, session: firstSession } = await signIn();
    const { session: secondSession } = await signIn(username);
    expect(secondSession).not.toBe(firstSession);

    const firstCookie = await freshCsrfCookie(firstSession);
    const secondCookie = await freshCsrfCookie(secondSession);
    expect(secondCookie).not.toBe(firstCookie);

    // Each secret is its own session's: the first session's token does not pass with the second's cookie.
    const firstToken = (await sessionCheck(firstSession)).json().csrfToken;
    const res = await logout(`${secondSession}; ${secondCookie}`, firstToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatchObject({ code: 'CSRF_TOKEN_INVALID', message: 'Permission denied' });
  });

  it('sets the same secret again for a session whose _csrf cookie was dropped, as after a browser restart', async () => {
    const { session } = await signIn();
    const before = await freshCsrfCookie(session);

    const again = await sessionCheck(session);
    expect(again.statusCode).toBe(200);
    expect(csrfCookieOf(again)).toBe(before);

    const res = await logout(`${session}; ${before}`, again.json().csrfToken);
    expect(res.statusCode).toBe(200);
  });

  it('keeps the _csrf cookie a session-check carries and sets none', async () => {
    const { session } = await signIn();
    const carried = await freshCsrfCookie(session);

    const res = await sessionCheck(`${session}; ${carried}`);
    expect(res.statusCode).toBe(200);
    expect(csrfCookieOf(res)).toBeUndefined();

    const write = await logout(`${session}; ${carried}`, res.json().csrfToken);
    expect(write.statusCode).toBe(200);
  });

  it('keeps a carried _csrf cookie this session did not derive, and gives a token for its secret', async () => {
    const { session: otherSession } = await signIn();
    const carried = await freshCsrfCookie(otherSession);
    const { session } = await signIn();

    const res = await sessionCheck(`${session}; ${carried}`);
    expect(res.statusCode).toBe(200);
    expect(csrfCookieOf(res)).toBeUndefined();

    const write = await logout(`${session}; ${carried}`, res.json().csrfToken);
    expect(write.statusCode).toBe(200);
  });

  it('gives the derived secret for a _csrf cookie whose signature fails, as for none', async () => {
    const { session } = await signIn();
    const derived = await freshCsrfCookie(session);
    const [, value] = derived.split('=');
    const forged = `_csrf=${value!.split('.')[0]}.${'A'.repeat(43)}`;

    const res = await sessionCheck(`${session}; ${forged}`);
    expect(res.statusCode).toBe(200);
    expect(csrfCookieOf(res)).toBe(derived);
  });

  it('sets the derived cookie with the attributes the _csrf cookie had: signed, HttpOnly, SameSite=Lax, Path=/, no lifetime', async () => {
    const { session } = await signIn();
    const res = await sessionCheck(session);
    const csrf = setCookieHeaders(res).find((c) => c.startsWith('_csrf='));
    expect(csrf).toBeDefined();

    const attributes = csrf!.split(';').slice(1).map((a) => a.trim().toLowerCase());
    expect(attributes).toEqual(expect.arrayContaining(['httponly', 'samesite=lax', 'path=/']));
    expect(attributes.some((a) => a.startsWith('max-age') || a.startsWith('expires'))).toBe(false);
    expect(secretIn(csrf!.split(';')[0]!)).toEqual(expect.any(String));
  });

  it('shows the secret only in its own cookie, and neither it nor the key in the body, the other headers or the log', async () => {
    const { session } = await signIn();
    const from = logLines.length;
    const res = await sessionCheck(session);
    const logged = logLines.slice(from).join('\n');
    const cookie = csrfCookieOf(res);
    expect(cookie).toBeDefined();
    const secret = secretIn(cookie!);
    expect(secret).toEqual(expect.any(String));
    expect(logged).toContain('/auth/session-check');

    const { 'set-cookie': _setCookie, ...otherHeaders } = res.headers;
    for (const value of [secret!, HARNESS_COOKIE_SECRET]) {
      expect(res.body).not.toContain(value);
      expect(JSON.stringify(otherHeaders)).not.toContain(value);
      expect(logged).not.toContain(value);
    }
  });
});
