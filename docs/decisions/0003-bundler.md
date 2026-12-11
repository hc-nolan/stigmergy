# 0003. tsdown for single-file bundles; the file's hash is its version

Status: accepted · 2026-12-07 · its hash is superseded by [0011](0011-content-hash.md), its rename step
by [0033](0033-a-bundle-keeps-its-build-name.md)

## Context

The hub copies the host daemon (hostd) and each harness's host companion to other machines over ssh,
and decides whether a host is current by comparing versions. That works best if each is one file with
no `node_modules`, and if its version can't drift from its content.

## Decision

- Bundle the hub, hostd and companions with [tsdown](https://tsdown.dev) (built on Rolldown).
- hostd and companions bundle all their dependencies (`deps.alwaysBundle: [/.*/]`) into one `.mjs`.
- A post-build step renames each bundle to `<name>-<hash>.mjs`, where `<hash>` is the SHA-256 of its
  bytes (truncated). That hash is the version the hub compares. A bundle reports its version by
  hashing its own file at startup, so the hash never has to be written into the content it covers.

## Consequences

- tsdown's own `hash: "content"` option only names split-out chunks, not entry files, so the rename
  step is ours to maintain (a few lines).
- Builds must be reproducible, or every build looks like a new version: no timestamps or absolute
  paths in the output.
- tsdown is pre-1.0. Its config is small, so moving to plain Rolldown or esbuild later is cheap.
