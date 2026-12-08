# 0014. E2E runs in a Playwright container, as a user with no config

Status: accepted · 2026-12-07

## Context

[0004](0004-test-runner.md) chose Playwright at a phone and a wide viewport. Design §12 also asks e2e
to run "as a user with no `~/.config/stigmergy`", because a default that only works on the author's
machine is exactly what G15 forbids.

At M0 there is no hub to drive: the web package is a SvelteKit skeleton ([0008](0008-web-build.md)).
So the M0 exit check is that e2e boots a stub hub page, and the question is how it is served, since
that is the first thing a real hub replaces.

## Decision

- The job installs and builds on the runner, then runs Playwright inside
  `mcr.microsoft.com/playwright:v<version>-noble`, as the runner's own uid, with `HOME` pointing at an
  empty scratch directory. The image carries the browsers and their system libraries; nothing else is
  installed inside it, and nothing it writes is owned by root.
- The image version is the `@playwright/test` version in `package.json`, read by the workflow rather
  than written out a second time, since the image's browser build and the library have to match and a
  bump must move both.
- The stub hub is `scripts/serve-stub.mjs`, a dependency-free static server over
  `packages/web/build` that answers an unprerendered route from `200.html`, and keeps a missing asset
  a 404 — the shape the real hub serves, so the specs don't change shape when it arrives.
- Two projects: phone 390×844 and wide 1536×960. No retries, in CI or out: a flake is a failure to
  fix, not to average away.
- The spec asserts that `~/.config/stigmergy` does not exist, so "a fresh machine" can't quietly stop
  being true.

## Consequences

- Every run pulls a browser image of about a gigabyte. That is the price of not installing Chromium
  per run, which is slower still.
- E2E is not part of `pnpm check`, because it needs a build and a browser: `pnpm build:web &&
  pnpm test:e2e` is the local command, and it needs Docker.
- A developer without Docker can `npx playwright install --with-deps chromium` and run the same specs
  against the same stub, but the tested path is the container.
- When the hub exists, `serve-stub.mjs` and the stub page go away and the `webServer` command becomes
  the hub.
