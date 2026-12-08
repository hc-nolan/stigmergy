# 0018. The hub's event log uses `node:sqlite`

Status: accepted · 2026-12-07

## Context

The architecture puts the transcript, sessions and work items in SQLite on the hub, with FTS5 over the
event text. The plan left the binding open. The node floor is 26 (ADR 0015), so `node:sqlite` ships
with the runtime; a native module would not.

## Decision

**`node:sqlite`'s `DatabaseSync`**, imported only in `packages/hub/src/db.ts`; nothing else in the hub
names the binding.

- A test opens an FTS5 virtual table, so a Node release that ships a SQLite without FTS5 fails CI
  rather than a user's first search.
- The database is opened once per process, in WAL mode, with `foreign_keys` on.
- Access is synchronous, so queries must be bounded: `LIMIT`, indexed lookups, and the stable views
  rather than unbounded scans over `event_fts`. A long query blocks the hub's event loop, which
  serves every session.

## Consequences

- Nothing to install on a fresh machine and nothing to compile in the e2e container. A native module
  would need a prebuilt binary per Node ABI, and a missing prebuild is a toolchain requirement for
  everyone — G15 in practice.
- The API is still marked 1.x, so a Node major may rename it. The single import site is the seam: the
  rest of the hub depends on `db.ts`, not on `node:sqlite`.
- The hub is one process with one connection. Multiple hub processes over one file, or the log moving
  off-box, are excluded by the design anyway.

Rejected: **`better-sqlite3`** (mature and fast, but a native module — Node 26 prebuilds may lag, and
its absence means python and a C++ toolchain on every fresh machine); **`@libsql/client`** (a second
engine and dialect, an async API pushed through the whole event log, and replication this milestone has
no use for).
