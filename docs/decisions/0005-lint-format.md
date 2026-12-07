# 0005. Biome for lint and format, svelte-check for Svelte

Status: accepted · 2026-12-07

## Context

We want one fast tool for formatting and linting, with little configuration. The client is Svelte.

## Decision

- [Biome](https://biomejs.dev) lints and formats TypeScript, JavaScript, JSON, CSS and Markdown, with
  the recommended rules. `pnpm lint` checks; `pnpm format` fixes.
- Biome's full Svelte support is still experimental, so it stays off. Biome checks only the script
  blocks of `.svelte` files.
- `svelte-check` typechecks `.svelte` files, including templates and accessibility warnings, as the
  web package's `typecheck` step. Warnings fail it.

## Consequences

- Svelte templates are not auto-formatted until Biome's Svelte support is stable. Turning on
  `html.experimentalFullSupportEnabled` then is a one-line change.
- No ESLint or Prettier, and no plugin set to maintain.
