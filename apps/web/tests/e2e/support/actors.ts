import type { BrowserContext, Page } from '@playwright/test';
import type { SessionService } from '../../../../api/src/services/session.service.ts';

// The one actor switch of every journey (#208 retro); eslint refuses a spec that declares its own.
//
// The API renews the session cookie on every response, so a request still in flight from the previous actor's page
// can set that actor's cookie back after loginAs: Journey 12 of asset.spec.ts flaked that way (PR #58), and so did
// Journey F009-T6.1 of material-request.spec.ts, whose spec had copied loginAs without switchActor.
//
// A spec creates its SessionService and learns its base URL in beforeAll, so both are read when a switch runs.
//
// Leaving the page was not always enough: in Journey F004-T6.1 of loan.spec.ts, the Read-only User's requests still
// carried the Custodian's session after the switch, and the trace showed nothing that wrote it back (#260). So a
// switch waits until the cookie has held the new session for SETTLE_MS in a row, and sets it again, with a line in
// the test's output, whenever another value shows.
const SETTLE_MS = 250;

export const actorSwitch = (sessions: () => SessionService, baseUrl: () => string) => {
  const setSession = (context: BrowserContext, token: string) =>
    context.addCookies([{ name: 'session', value: token, url: baseUrl() }]);

  // The token the last sign-in set, by loginAs or by a switch: the next switch names it the previous actor's session
  // when it finds it back. A spec's journeys run one at a time.
  let lastSignIn: string | undefined;
  const signIn = async (context: BrowserContext, userId: string) => {
    const { token } = await sessions().createSession(userId);
    await setSession(context, token);
    lastSignIn = token;
    return token;
  };

  return {
    // Gives the context the user's session cookie. Alone, it is the switch under a mounted page that the actor-switch
    // journeys test, or the first sign-in of a journey's fresh page.
    loginAs: async (context: BrowserContext, userId: string) => {
      await signIn(context, userId);
    },

    // Switches the actor on a page already in use, before the next step navigates: leaving the page first settles
    // most of the previous actor's requests.
    switchActor: async (page: Page, context: BrowserContext, userId: string) => {
      await page.goto('about:blank');
      const previous = lastSignIn;
      const token = await signIn(context, userId);
      const switched = Date.now();
      let heldSince = switched;
      for (;;) {
        // A read may answer with the cookie as it was when the read began, so only a read begun SETTLE_MS after the
        // last set ends the switch.
        const readAt = Date.now();
        const value = (await context.cookies(baseUrl())).find(({ name }) => name === 'session')?.value;
        if (value !== token) {
          const whose = value === undefined ? 'no session' : value === previous ? "the previous actor's session" : 'another session';
          console.log(`switchActor: the cookie held ${whose} ${Date.now() - switched} ms after addCookies; setting the new session again (#260)`);
          await setSession(context, token);
          heldSince = Date.now();
        } else if (readAt - heldSince >= SETTLE_MS) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
};
