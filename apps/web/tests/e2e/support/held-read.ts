import type { Page, Request, Route } from '@playwright/test';

// The held list read of the #241 steps: a list page's read waits until the step lets it go on to the server or
// answers it with a failure, so the step can look at the page while the read is under way. A navigation to the same
// path passes at once: only a fetch is held.

/** Holds every read of `url` that `page` fetches from now on, until `release` or `fail`. */
export async function holdRead(page: Page, url: RegExp) {
  const held: Route[] = [];
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  // Once settled, a read that comes later gets the same answer at once.
  let lateAnswer: ((route: Route) => Promise<void>) | undefined;
  // A read the page gave up while it was held, such as the first one React's StrictMode makes, takes no answer.
  const givenUp = new Set<Request>();
  const onFailed = (request: Request) => givenUp.add(request);
  page.on('requestfailed', onFailed);
  const handler = async (route: Route) => {
    if (route.request().resourceType() !== 'fetch') {
      return route.continue();
    }
    if (lateAnswer) {
      return lateAnswer(route);
    }
    held.push(route);
    arrive();
  };
  await page.route(url, handler);
  const settle = async (answer: (route: Route) => Promise<void>) => {
    // Answered once held, and before the route goes: a read sent before it was held would pass by, and removing
    // the route lets a held read go on to the server by itself.
    await arrived;
    lateAnswer = answer;
    await Promise.all(held.map((route) => (givenUp.has(route.request()) ? route.fallback() : answer(route))));
    await page.unroute(url, handler);
    page.off('requestfailed', onFailed);
  };
  return {
    /** Lets the held reads go on to the server, and holds no more. */
    release: () => settle((route) => route.continue()),
    /** Answers the held reads with `status`, and holds no more. */
    fail: (status: number) => settle((route) => route.fulfill({ status, body: '{}' })),
  };
}
