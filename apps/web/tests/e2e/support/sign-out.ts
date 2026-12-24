import { expect, type Locator } from '@playwright/test';

// The one sign-out of every journey that ends a session on a page it has read (#272 retro 4). The session is rolling:
// each signed-in answer renews the cookie, so cookies cleared while an answer is in flight come back with it, and the
// page then acts signed in (Journey F011-T2.3 met it). The eslint rule that keeps every spec on this refuses
// `clearCookies` elsewhere. A call kept says why beside it: it races a request on purpose, or no page has opened yet.
//
// `ready` showing does not mean every answer has arrived: Journey F012-T2.4's page asks for /auth/session-check once
// its heading shows, and that answer set the session back after the sign-out (#339 retro 2). So the sign-out clears,
// waits for the answer to every request the page has sent, and clears what they set back. A request sent after the
// first clear carries no session, so no answer to it renews one.

/** Signs the page of `ready` out once `ready` shows, whatever answers are still in flight then. */
export const signOutAfterRead = async (ready: Locator): Promise<void> => {
  const page = ready.page();
  await expect(ready).toBeVisible();
  // eslint-disable-next-line no-restricted-syntax -- the one sign-out
  await page.context().clearCookies();
  await Promise.all((await page.requests()).map((request) => request.response()));
  // eslint-disable-next-line no-restricted-syntax -- the same sign-out, after the answers that were in flight
  await page.context().clearCookies();
};
