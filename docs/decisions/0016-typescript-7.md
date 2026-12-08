# 0016. TypeScript 7

Status: accepted · 2026-12-08 · supersedes [0007](0007-typescript-version.md)

## Context

[0007](0007-typescript-version.md) pinned TypeScript to 6.0 so the toolchain could not drift under the
repo. Nothing here uses the compiler API: linting is Biome, bundling is a separate tool, and the one
consumer of the checker besides `tsc` is `svelte-check`.

TypeScript 7 is the native compiler. The question is not whether it is better, but whether the repo
checks clean under it.

## Decision

- `typescript` is pinned at `7.0.2`, exactly, as 6.0 was.
- It was verified before it was taken, not after: `pnpm check` over the whole workspace, including
  `svelte-check --fail-on-warnings`, passes on every package.

## Consequences

- Type checking is substantially faster, which the per-package `tsc --noEmit` in CI notices.
- A new compiler is not a new language: a difference in checking behaviour is something to read in a
  pull request, not something to accept on the strength of a version number.
- If something in the repo ever needs the compiler API — a bundler plugin, a codemod, a lint bridge —
  that is what forces a decision here, not the release of a version.
