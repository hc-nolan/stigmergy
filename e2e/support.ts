// What the specs share: the two measurements every layout claim needs, kept in one place so a
// width assertion means the same thing in both files.

import type { Page } from "@playwright/test";

/** Everything the page complains about while a test runs, in the browser's own words. */
export function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request: ${request.url()}`));
  return problems;
}

/** How much wider the page is than the window it was given. Above zero is a sideways scroll. */
export function overflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/**
 * How much wider a thing inside the page is than the room it was given. The transcript sets
 * `overflow-x: hidden`, so a card that does not fit is clipped rather than scrolled: the page's own
 * width cannot see it, and this is the measurement that can.
 */
export function innerOverflow(target: {
  evaluate: (fn: (element: HTMLElement) => number) => Promise<number>;
}): Promise<number> {
  return target.evaluate((element) => element.scrollWidth - element.clientWidth);
}
