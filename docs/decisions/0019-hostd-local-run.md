# 0019. On the machine the operator runs it on, hostd is the hub's detached child

Status: accepted · 2026-12-07

## Context

hostd is installed and updated by content hash, run under a systemd user unit with a `nohup`
fallback, and a hub can also be a host (architecture § Installing and updating hostd). M1 is one
machine and a pi session, and the plan left open who owns the local hostd process: the hub, or its own
unit.

Relays are already detached processes that write their descriptor **after** they listen and ignore
SIGTERM while the agent lives, so a session outlives whatever spawned it. Anything hostd knows can be
rebuilt from those descriptors or from a probe.

## Decision

**The hub starts hostd as a detached child by default**, and a `hosts` record may instead name a
running endpoint. Both are the same transport: a loopback TCP port with a per-boot bearer token.

- **Loopback TCP, not a unix socket**, so the local path and M3's `ssh -L` tunnel are the same code
  and the same protocol.
- **hostd writes `hostd-<hash>.json`** (url, token, content hash, protocol version) after it listens,
  the same rule relays follow. A hub that starts and finds a live descriptor with a matching hash
  adopts that hostd instead of spawning another.
- **hostd holds nothing a restart would lose.** It adopts live relays with `relay.list`, and an
  inventory is a probe the hub asks for, not a cache hostd keeps.
- A hostd with no connected hub and no live relays exits after an idle window, so a hub restart does
  not accumulate daemons.

## Consequences

- `pnpm dev` and a fresh clone need no install step, and killing the hub does not kill the turn: the
  agent lives under the relay, and the next hub re-adopts it. That is the M1 exit check.
- The systemd unit flow stays M3's work. When it lands it changes the spawn mode of a `hosts` record,
  not the transport or the operations, so no relay and no session has to restart (G7).
- Inventory is recomputed after a hostd restart. It is a handful of `exec` probes; if that ever gets
  expensive, the answer is a hub-side cache, not host-side state (G6).

Rejected: **always a user unit on the operator's machine** (an install step before the first run, no
user systemd on macOS, WSL or in the e2e container, so the `nohup` fallback is a second path anyway,
and a hostd update becomes a manual restart); **both paths in M1** (two things to keep green for a
gain the fallback erodes).
