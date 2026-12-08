# 0007. TypeScript pinned to 6.0

Status: accepted · 2026-12-07 · superseded by [0016](0016-typescript-7.md)

## Context

TypeScript 7 (the native compiler) is out. `svelte-check`, which typechecks the client, supports
TypeScript up to 6.x.

## Decision

- Pin TypeScript to 6.0.x across the workspace.
- Code is written so Node can run it by stripping types: `erasableSyntaxOnly`, `verbatimModuleSyntax`
  and explicit `.ts` import extensions.

## Consequences

- Move to TypeScript 7 in one step once `svelte-check` supports it.
- No enums, namespaces or parameter properties, since Node's type stripping can't run them.
