# 0016. TypeScript 7

Status: accepted · 2026-12-08 · supersedes [0007](0007-typescript-version.md)

## Context

[0007](0007-typescript-version.md) pinned TypeScript to 6.0 so the toolchain could not drift under the
repo. Nothing here uses the compiler API: linting is Biome, and bundling is a separate tool.

TypeScript 7 is the native compiler. The question is not whether it is better, but which packages can
take it. One consumer cannot: `svelte-check` (4.7.9, the current release) peers on
`typescript: ^5.0.0 || ^6.0.0`, and `@sveltejs/kit` peers on `^6.0.0 || ^7.1.0` — while the newest
TypeScript is 7.0.2, so kit does not accept it either. The client's type checking therefore has to stay
on 6 until the Svelte toolchain declares 7.

## Decision

- The workspace root pins `typescript` at `7.0.2`, exactly, which is what every package's
  `tsc --noEmit` and the e2e typecheck run.
- `packages/web` keeps its own pin at `6.0.3`, because `svelte-check` and `@sveltejs/kit` do not accept
  7 yet. It is a pin with a reason, not a package that was missed: moving it becomes right when
  `svelte-check` declares `^7`.
- Verified before it was taken, split the way the pins are: `pnpm check` passes for every package on 7
  (all of them but web), and the web package's `svelte-check --fail-on-warnings` passes on 6.0.3.

## Consequences

- Type checking is substantially faster where 7 applies, which the per-package `tsc --noEmit` in CI
  notices.
- Two TypeScript pins in one workspace is a thing to know, not a thing to like. pnpm keeps them apart
  per package, and the reason is recorded here rather than in a commit message.
- When `svelte-check` accepts 7, delete the web pin so the root's applies. That is a dependency bump,
  not a new record.
- If something in the repo ever needs the compiler API — a bundler plugin, a codemod, a lint bridge —
  that is what forces a decision here, not the release of a version.
