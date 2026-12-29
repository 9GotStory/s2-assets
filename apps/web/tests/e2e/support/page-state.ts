import { expect, type Page } from '@playwright/test';

// What the stocktake journeys ask of a page beside its elements.

/** Has the page read its data again, as the reader's return to its window does. */
export const readAgain = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));

/** Lets two frames pass, so that what the page would have shown by now is there before a step says it is not. */
export const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** The page fits the viewport's width: nothing scrolls sideways (#392 Q19). */
export const expectNoSidewaysScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
