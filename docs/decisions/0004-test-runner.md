# 0004. Vitest for unit and component tests, Playwright for e2e

Status: accepted · 2026-12-07

## Context

The repo has Node packages (hub, hostd, slots) and a Svelte client. Component tests need the Svelte
compiler, which `node:test` doesn't provide. End-to-end tests drive a real browser against a hub
running fake harnesses.

## Decision

- [Vitest](https://vitest.dev) for unit and component tests, configured as one project per package
  from the root `vitest.config.ts`. `pnpm test` runs them all.
- [Playwright](https://playwright.dev) for e2e, at phone (390×844) and wide (1500+) viewports, in a
  fresh container as a user with no Stigmergy config.

## Consequences

- One runner and one assertion style for server and client code. The Svelte package reuses its
  `vite.config.ts`, so tests compile components the same way the build does.
- Vitest brings Vite into every package's test run, which is slower to start than `node:test`.
