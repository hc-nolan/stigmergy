# 0028. The pi bridge waits for the cut-over, and a bridge is a spawn mode

Status: accepted · 2026-12-09 · settles open question 6 of the v0.2 plan

## Context

v0.1 can join a pi that is already running in a terminal. A TUI pi owns its TTY and cannot be
attached to, so the pi process publishes itself instead: `<pid>.sock` plus a `<pid>.json` descriptor
in a `0700` directory under the state dir, and the console dials the socket. Filters in
`src/bridge.ts` treat those descriptors as untrusted input — the directory is user-writable, so a
hostile descriptor must not be able to point the console at an arbitrary socket or path.

That is the opposite of v0.2's model. The relay owns an agent's stdin and stdout and appends both
directions to the session's raw log, which is what `raw_offset`, reindex and every checkpoint in
[0027](0027-a-checkpoint-is-a-pair.md) rest on. A TUI pi's frames arrive over a socket the agent
published; nothing in the relay owns them.

`docs/architecture.md` already says a bridge is a pi _spawn mode_ (`attach`), not a separate adapter
kind, but it also says pi has no host companion — and M1 shipped without either.

## Decision

**Deferred past the M3 cut-over, with the shape settled now** so the next session does not invent it:

- **A bridge session is spawn mode `attach`**, chosen per session like any other spawn option. It is
  not a second kind of adapter and not a second raw source.
- **The relay still owns the transport.** It spawns a thin **connector** — a pi host companion,
  bundled and versioned by content hash like any other — which dials the pi's socket and pipes the
  frames to its own stdin and stdout. The relay logs them like any other session's, so the raw log,
  `raw_offset`, translation, checkpoints, reindex and the event log are untouched, and **hostd gains
  no operation**: `relay.spawn {argv}` already covers it (G5).
- **A descriptor is untrusted input.** A connector may only dial a socket inside the descriptor's
  own directory, for a live pid, named by an absolute path — the rule v0.1 learned and wrote down.
- **What a TUI pi will not answer over the bridge is reported, not answerable** (G13). It is the same
  honesty rule as anywhere else, not a special case.
- Until it lands, sessions start from the console, and v0.1 stays available as the fallback the M2
  week is measured against.

## Consequences

- No hostd protocol change, no relay change, and no change to the raw log's shape: the connector is
  the whole difference, and it is a harness's own file.
- `docs/architecture.md`'s "pi has none" becomes "pi has one, for `attach`" in the same pull request
  that lands the connector — not before, so the document stays true.
- If a week of console-spawned work shows the bridge was not needed, the connector is simply not
  written and this record is superseded by one that says so. Nothing else depends on it.
- A pi companion exists after this decision, which means M2's claude companion and this one should
  be built from the same bundling and hash machinery rather than one after the other.

Rejected: **`relay.spawn {socket}`** — a hostd operation changed to serve one harness's mode, when the
relay's ownership of stdio is what every checkpoint rests on; **the pi extension pushing frames to
the hub directly** — a second raw source, so the hub would have no log to reindex from and a
translator fix could no longer re-derive a session.
