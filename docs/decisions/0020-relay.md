# 0020. The relay: one detached process per session, in hostd's bundle

Status: accepted · 2026-12-07

## Context

The architecture gives the host the agent's process, its stdio and an append-only raw log, and gives
the hub the translating. ADR 0009 fixes the record shapes, the size limits and the offsets; §3.2
fixes the five `relay.*` operations. What is left is how the relay is packaged and how long it lives.

hostd is replaced on disk while sessions run (G7: no change may require restarting a running
session), so whatever holds the agent's stdio must outlive hostd.

## Decision

**The relay is a separate, detached process that owns the agent's stdio, started from hostd's own
bundle:** `node hostd-<hash>.mjs --relay --id <sessionId> -- …`.

- **It outlives hostd, so it cannot be hostd's stdio.** `setsid`, its own process group, stdout and
  stderr to `<sessionId>.log`. Replacing hostd on disk cannot touch a relay that is already running,
  because it read its script at start.
- **It listens before anything can find it.** It spawns the agent, listens on its unix socket, and
  only then writes `<sessionId>.json` (`pid`, `agentPid`, `socket`, `protocolVersion`, `hostdHash`,
  `sessionId`, `startedAt`). A descriptor without a working socket is never observable.
- **A unix socket, not a loopback port.** hub ↔ hostd is the tunnelled, token-bearing hop (ADR 0019);
  hostd ↔ relay is the same user on the same machine and is never tunnelled, so `0700` on the
  directory and `0600` on the socket is the whole authentication.
- **The log is the state.** `relay.read {after}` seeks in `<sessionId>.raw.jsonl` and streams
  `{offset, next, record}`, following by watching the file grow. There is no in-memory ring, so v0.1's
  replay cap and its filter on attach are gone and memory per session is flat. The log is never
  rotated or truncated (G2).
- **`in` is appended before the frame reaches the agent,** so operator input — a prompt, a permission
  answer, a mode switch — is in the log a reindex reads.
- **Adoption is reading descriptors.** hostd keeps no session state: `relay.list` reads the directory,
  drops a descriptor whose pid is dead or whose socket refuses, and dials the rest. A hub restart, a
  hostd restart and an upgrade are then the same event.
- **Signals.** SIGTERM is ignored while the agent lives, with one exception: a relay no peer ever
  attached to exits, because that is the leftovers of a hostd that died between spawning it and
  connecting, and its agent has no turn anybody is waiting for. Once the agent has ended, SIGTERM
  unlinks the socket and the descriptor. `relay.stop` is SIGTERM to the agent with SIGKILL after the
  grace window.
- **Twelve hours of silence with nobody attached reaps it.** A relay with no connected peer, and no
  frame in either direction, for 12 h stops its agent and exits; the session resumes later through
  `agentSessionId`. It is a leak guard, not a policy about parked sessions: with the hub attached,
  the hub's translator is a client, so it never fires for a session somebody is driving. The relay
  cannot tell a console from the hub, and must not try to. The window is fixed, not a setting:
  `STIGMERGY_RELAY_REAP_MS` exists so a test need not wait twelve hours, and is not an operator knob.

## Consequences

- A relay-only fix bumps hostd's hash and restarts hostd. That is allowed and does not touch a
  running relay, so the coupling in a single bundle costs nothing that matters.
- Every per-session fact lives in three files beside the session id, which is what lets any hostd
  adopt any relay and makes the hub restart in the M1 exit check empty.
- The reap fires only when nothing is connected: a hub restart leaves relays to be re-adopted, and a
  hub that never returns leaves agents that stop themselves after 12 h. Stopping a parked session
  while the hub is up is the hub's idle-close policy (plan M1, work package 4), not the relay's.
- Raw logs grow without bound, by design. Disk, not memory, is the resource to watch.

Rejected: **hostd owning the agent's stdio** (an update would end every session; G7 rules it out);
**a separate `relay-<hash>.mjs`** (a second artifact and version to ship, and a relay fix still cannot
mean anything to a relay that is already running); **never reaping a live agent** (overnight parked
sessions hold a process and its model context for nothing); **a configurable window** (a knob to
document and test before there is any evidence the twelve hours are wrong).
