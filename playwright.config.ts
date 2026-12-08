import { defineConfig } from "@playwright/test";

// End-to-end tests drive the built web package in a browser, against the stub hub. They run in a
// fresh container as a user with no Stigmergy config (ADR 0014), at a phone width and a wide one
// (ADR 0004), and they never touch a real harness: what a test starts is a fake.
//
// Not part of `pnpm check`: `pnpm test:e2e` runs them, after `pnpm build:web`.

const PORT = 4173;
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "e2e",
  // A failure here is a real one. Retries would turn a flake into a green run and hide it.
  retries: 0,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node scripts/serve-stub.mjs",
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
  projects: [
    // A phone, held portrait: the desk is the narrow case that has to work.
    { name: "phone", use: { viewport: { width: 390, height: 844 } } },
    // A desk monitor, wide enough for the office view.
    { name: "wide", use: { viewport: { width: 1536, height: 960 } } },
  ],
});
