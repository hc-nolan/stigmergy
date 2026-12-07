# 0002. npm scope `@stigmergy-dev`, published as `@stigmergy-dev/cli`

Status: accepted · 2026-12-07

## Context

The unscoped name `stigmergy` and the `@stigmergy` scope on npm both belong to other people.
`@stigmergy-dev` was free, and is now registered to this project.

## Decision

- Every workspace package is named `@stigmergy-dev/<name>`. Slot implementations are prefixed with
  their slot: `harness-pi`, `forge-github`, `tracker-github-issues`.
- Workspace packages are `private`. The one published package is `@stigmergy-dev/cli`, which installs
  a `stigmergy` binary and bundles the hub, the web build and the hostd bundle.

## Consequences

- Quick start is `npx @stigmergy-dev/cli`; the command after a global install is `stigmergy`.
- Internal package boundaries can move freely, since nothing outside the repo depends on them.
