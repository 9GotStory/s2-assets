import type { Page, Route } from '@playwright/test';

// The one session delay of every journey (#233 retro); eslint refuses a spec that declares its own.
//
// The session answers late, so that a page shows its facts before the CSRF token arrives: a write action waits for the
// token, or a quick save would be refused as if the grant were gone (#135).
//
// Every page load then waits 3 s of the test's timeout: end the delay once the first form has shown it waits.
// Journey F010-T2.1 ran past the timeout, 30 s then, with the delay left on (#233).

const SESSION_CHECK = '**/auth/session-check';

// The session checks each page's delay holds. The end answers them itself: removing the route lets a held check go on
// to the server by itself, and the delay's handler then failed to answer it, "Route is already handled!" (#261).
const held = new WeakMap<Page, Set<Route>>();

// Declared under other names: the eslint rule that keeps every spec on these refuses a declaration of theirs.

/** Makes `/auth/session-check` answer 3 s late on `page`. */
const delay = (page: Page) => {
  const checks = new Set<Route>();
  held.set(page, checks);
  return page.route(SESSION_CHECK, async (route) => {
    checks.add(route);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // A check the end answered is no longer held.
    if (checks.delete(route)) {
      await route.continue();
    }
  });
};

/** Lets `/auth/session-check` answer at once again on `page`, the checks the delay holds included. */
const end = async (page: Page) => {
  // A page with no delay fails here (#261 start decision 7276910004).
  const checks = held.get(page)!;
  const toAnswer = [...checks];
  checks.clear();
  await Promise.all(toAnswer.map((route) => route.continue()));
  await page.unroute(SESSION_CHECK);
};

export { delay as delaySessionCheck, end as endSessionDelay };
