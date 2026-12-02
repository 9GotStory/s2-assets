import { expect, type Locator } from '@playwright/test';

// The one sign-out of every journey that ends a session on a page it has read (#272 retro 4). The session is rolling:
// each signed-in answer renews the cookie, so cookies cleared while an answer is in flight come back with it, and the
// page then acts signed in (Journey F011-T2.3 met it). The eslint rule that keeps every spec on this refuses
// `clearCookies` elsewhere. A call kept says why beside it: it races a request on purpose, or no page has opened yet.

/** Clears the cookies of the page of `ready` once `ready`, which shows only after the answers in flight arrived, shows. */
export const signOutAfterRead = async (ready: Locator): Promise<void> => {
  await expect(ready).toBeVisible();
  // eslint-disable-next-line no-restricted-syntax -- the one sign-out, after the answers it waits for
  await ready.page().context().clearCookies();
};
