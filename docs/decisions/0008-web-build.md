# 0008. Web: SvelteKit with adapter-static, as a client-only SPA

Status: accepted · 2026-12-07

## Context

The client is served by the hub, behind authentication, and talks to it over HTTP and WebSocket. It
has several views (desk, office, sessions, hosts) and needs routing. Search engines never see it.

## Decision

- [SvelteKit](https://svelte.dev/docs/kit) with `@sveltejs/adapter-static`.
- No server rendering (`ssr = false` in the root layout). The build writes `200.html` as the
  fallback, and the hub serves it for any app route that isn't a static file.

## Consequences

- The hub serves plain files from the `web` build. There is no Node server-side rendering step.
- SvelteKit's routing, code splitting and Vite tooling come for free; its server features
  (`+page.server.ts`, form actions) are unused, since the hub is the server.
- First load waits for JavaScript. That's acceptable for an authenticated tool on a known network.
