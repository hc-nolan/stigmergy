# 0010. The hub ↔ client protocol: requests, replies and following a session

Status: accepted · 2026-12-07 · its ordering rule is superseded by [0022](0022-seq-is-a-cursor.md)

## Context

Every client reads a transcript with one call, `events(after | before, limit)`, and then follows
it live. The architecture fixes that call, and that the hub's event log is the only transcript.
It leaves open how a client sends commands, how it learns that one failed, and how a page read
and a live stream fit together without a duplicate or a gap.

## Decision

- **Requests and replies.** A client sends `command`, `events`, `follow` and `unfollow`, each with
  an `id` of its own. The hub answers each with exactly one reply carrying that id: `ok`, `page`
  (for `events`) or `error` with a code.
- **What `ok` means.** The hub took the command, not that the agent carried it out. A refusal the
  agent reports later arrives in the transcript (a `notice`, a `question-result`), where every client
  sees it. A command the harness has no capability for is refused at once with `unsupported`.
- **Following.** `follow {sessionId, after}` makes the hub send every event with a higher `seq`,
  catching up from the log first, in order and without gaps. It then sends the session's
  `session` and `queue` frames, and keeps them current.
- **One ordering rule.** A session's `seq` is contiguous, so a client applies an event only if it
  is the next one, skips any it already has, and on a gap follows again from its last `seq`
  (`placeEvent`). A page and a follow can overlap freely.
- **Pages.** An `events` page says whether there are `older` events before it and `newer` events
  after it, so it can be read in either direction.
- **Notices that repeat.** A notice with an `id` is stored again on every send, so the log stays
  append-only and a reindex reproduces it. A reader shows only the copy with the highest `seq`
  per id.
- **Transport.** One WebSocket per client, carrying every session it follows. The messages don't
  depend on the transport.

## Consequences

- There is no replay marker and no epoch: the cursor alone says what a client has.
- A client that misses frames repairs itself with one `follow`, and a duplicate is harmless.
- A repeated notice costs a stored row per send. They're rare and short.
