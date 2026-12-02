import { expect, type BrowserContext, type Locator } from '@playwright/test';

// The one sign-out of every journey that ends a session on a page it has read (#272 retro 4). The session is rolling:
// each signed-in answer renews the cookie, so cookies cleared while the page's read is in flight come back with its
// answer, and the page then acts signed in (Journey F011-T2.3 met it). The eslint rule that keeps every spec on this
// refuses `clearCookies` elsewhere; a call that clears on purpose while a request is in flight says why beside it.

/** Clears the cookies of `context` once `ready`, something only the page's read renders, shows. */
export const signOutOnceRead = async (context: BrowserContext, ready: Locator): Promise<void> => {
  await expect(ready).toBeVisible();
  // eslint-disable-next-line no-restricted-syntax -- the one sign-out, after the read it waits for
  await context.clearCookies();
};
