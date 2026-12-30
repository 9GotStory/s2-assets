import type { Page } from '@playwright/test';

// The print window is the browser's own: a journey counts how often the page asks for it, and reads what the paper holds
// in the print medium (F014-T4, #396).

type Printed = { printCount: number };

/** Counts the print windows each page `page` loads from now on asks for, in place of opening them; answers the reader of it. */
export const countPrints = async (page: Page): Promise<() => Promise<number>> => {
  await page.addInitScript(() => {
    const printed = window as unknown as Printed;
    printed.printCount = 0;
    window.print = () => {
      printed.printCount += 1;
    };
  });
  return () => page.evaluate(() => (window as unknown as Printed).printCount);
};
