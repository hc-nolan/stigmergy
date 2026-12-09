# 0026. The hub is a program, and the client can spawn a session

Status: accepted · 2026-12-08

## Context

M1's core is built and its exit check passes, but two pieces still separate it from "drive a real pi
session from the browser". There is no hub program — only `createHubServer`, whose sole caller is the
fake-host e2e launcher — and there is no way for a client to start a session: the client can only
read sessions that adoption already found. ADR 0019 decided the hub runs hostd as a detached child;
this record is that decision's implementation, plus the new spawn surface. The two land together
because the spawn path has nothing real to run against until the program exists.

## Decision 1 — the hub is a program

`@stigmergy-dev/hub` gains an entry point (`src/main.ts`) that runs the whole hub:

1. Open `hub.db` under `XDG_DATA_HOME` (`paths.ts` already points at it).
2. Ensure a hostd is running and dial it. A live `hostd-<hash>.json` descriptor is adopted (ADR
   0019); otherwise the hub spawns the **workspace hostd** as a detached child. Until the bundle
   build lands (M3), "spawn" means running the workspace entry `packages/hostd/src/main.ts --hostd`
   under the current Node, resolved relative to the hub's own source. M3's bundle install changes
   only which file is spawned — the descriptor-adopt and dial code is the same.
3. Adopt sessions and serve the web build + WebSocket, through `createHubServer` unchanged.

Loopback by default; `--bind`, `--port`, `--token` and `--web-root` are the same options
`createHubServer` already takes. A fresh clone runs with no install step, because the hostd source is
in the workspace.

Rejected: **require a prebuilt `dist/` hostd before the hub runs** — that pulls M3's bundle build
into M1 for no M1 gain. **Require the operator to run hostd separately** — drops ADR 0019's "spawns
by default" and adds a manual step the exit check is supposed to prove unnecessary.

## Decision 2 — the client spawns sessions

A new request and reply, at the envelope level alongside `command`/`events`/`follow`:

- `{ type: "spawn", id, harness, cwd }`. M1 carries harness and cwd only; `model`, `mode`, `resume`
  and `fork` are accepted but a harness refuses what it cannot yet map (the honest refusal of ADR
  0023 — the pi harness already does this for `resume`/`fork`/`mode`).
- The hub mints the session id (`<host>:<uuid>`), builds the `SpawnRequest`, calls the harness's
  `spawn(req, ctx)` for the `RelaySpec`, hostd `relay.spawn`, writes the session row, adopts it, and
  answers `{ type: "spawned", id, sessionId }`. The client then `follow`s it like any other session.
- The client learns what it may spawn from a `harnesses` frame the hub pushes after `hello` (and on
  inventory change): the installed harnesses with their capabilities and versions, from hostd's
  `inventory`. The picker lists names; the spawn form renders from capabilities, never from the name
  (G9).
- `cwd` is operator-entered text for M1. Deriving repo, branch, ticket and work item from it is M4.
- A spawn naming an unknown or uninstalled harness is refused with the existing `error` reply
  (`unsupported`), never guessed.

## Consequences

- The e2e launcher keeps its fake host and fake pi; the program is the real one. Both go through
  `createHubServer`, so there is still one server path.
- This slice's exit check is the first real-pi run: spawn, drive a turn, answer a card, restart the
  hub, confirm no replay — the same assertions as `packages/hub/test/exit-check.test.ts`, against a
  real `pi --mode rpc` instead of the fake. It is also the first time the translator meets real
  frames, which is expected to need fixes: ADR 0023's contract has only ever been exercised against
  the fake until now.
- Queue, idle-close and unread stay out of this slice; they are the next M1.4 work and do not gate
  spawning.
