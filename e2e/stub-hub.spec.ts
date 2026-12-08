import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

// The M0 exit check: the web package boots and renders in a browser, on a machine that has never run
// Stigmergy, at both widths. Everything real about the hub arrives in M1.

const CONFIG = join(homedir(), ".config", "stigmergy");

test("runs with no Stigmergy config to read", () => {
  // Where the property is load-bearing: the e2e job gives the browser an empty HOME (ADR 0014).
  // A developer who uses Stigmergy on the same machine has one, and is not the case under test.
  test.skip(!process.env.CI, "the container run is the one that proves a fresh machine");
  // If this ever fails, the run is not proving what it claims: a default that only works on a
  // set-up machine would pass it.
  expect(existsSync(CONFIG)).toBe(false);
});

test("serves the stub page with nothing broken on the way", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request: ${request.url()}`));

  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Stigmergy" })).toBeVisible();
  await expect(page.getByText("There is nothing here yet.")).toBeVisible();
  expect(problems).toEqual([]);
});

test("fits the width it is given", async ({ page }, testInfo) => {
  await page.goto("/");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `a sideways scroll at ${testInfo.project.name}`).toBeLessThanOrEqual(0);
});

test("answers an app route the build didn't prerender", async ({ request }) => {
  const response = await request.get("/sessions/anything");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("text/html; charset=utf-8");
  // The shell, not a rendered page: the app is client-only, so the body holds the entry script and
  // the title arrives once the browser runs it.
  expect(await response.text()).toContain("/_app/immutable/entry/start.");
});
