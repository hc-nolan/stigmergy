# 0022. `seq` is a cursor, not a count

Status: accepted · 2026-12-08 · supersedes the ordering rule in [0010](0010-client-protocol.md)

## Context

[0010](0010-client-protocol.md) gave the client one ordering rule: a session's `seq` is contiguous,
so a client applies an event only if it is the next one, skips what it already has, and treats
anything higher as a gap it must follow again from. [0017](0017-delta-retention.md) then decided that
a finished turn's deltas are deleted when its message is coalesced, and that the coalesced message
takes a new, higher `seq`. Deleting rows leaves holes in the sequence, so both statements can no
longer be true.

The two are not equally load-bearing. Contiguity was never a property worth enforcing: it bought a
client a way to notice a lost frame, and it cost every write path a renumbering or a compaction. The
cursor semantics are what the reads already use — `events(after)` is `seq > after` — and they are
what lets deletion, `reindex` and a mid-turn attach coexist.

## Decision

**`seq` identifies a position in a session's log; it is minted as one more than the session's highest,**
**so a number is not reused while the log is only appended to and coalesced.** Gaps are legal,
permanent, and not an error. (`reindex` clears a session's rows and mints from 1 again — the point of
translation being a pure function of the raw log is that it produces the same numbers.)

- **Paging is strictly by cursor:** `seq > after` and `seq < before`. Nothing computes `after + 1`,
  nothing counts rows to derive an id, and no reader may assume the next event is `last + 1`.
- **`placeEvent` no longer reports a gap.** It answers `apply` for any `seq > last` and `skip`
  otherwise. The hub guarantees order by catching up from the log before it streams, so a jump is a
  legitimate hole from coalescing and not something the client can or should repair. Removing the
  outcome removes a client-side re-fetch that would otherwise fire on every finished turn.
- **The client's convergence rule is unchanged in the cases that matter:** a page and a follow may
  overlap, the overlap is skipped, and the higher `seq` always wins.

## Consequences

- A coalesced turn costs one delete and one insert in one transaction, and no renumbering.
- `reindex` reproduces a session's events whichever way it ran: it clears the session's rows, rewinds
  `raw_offset`, and mints the sequence the first index minted, because translation is a pure function
  of the raw log.
- A client cannot tell a lost frame from a coalesced one. That is the accepted cost: the hub holds the
  follow and pages from the log, so a lost frame is a hub bug, and a client that reconnects already
  resumes from `after` rather than trusting arithmetic.
- Anything that wants "how many events did this session produce" counts rows. `seq` does not answer it
  and never will.

Rejected: **keeping `seq` contiguous** (a renumbering of the tail after every coalesce, or keeping
deltas alive in place, both of which [0017](0017-delta-retention.md) rejected on the merits);
**keeping the `gap` outcome and treating a jump as a re-fetch trigger** (correct but wasteful — it
would make the client re-read the log at the end of every turn, forever, to learn nothing).
