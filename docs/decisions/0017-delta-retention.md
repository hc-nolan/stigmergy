# 0017. A finished turn's deltas are deleted when its message is coalesced

Status: accepted · 2026-12-07

## Context

The architecture says streaming deltas are kept for live followers and **coalesced into their final
`message` at turn end**, and that the deltas of a finished turn may be dropped after a few days: "that
is the only compaction, and it loses nothing". The plan left the period open (open question 5), so the
question is when a delta stops existing and what that costs.

Nothing reads a finished turn's deltas. A client that attaches mid-turn is served them from the
`event` table; once the turn ends it is served the coalesced `message`. The raw log on the host still
holds every frame either way, so deltas are recoverable by `reindex`.

## Decision

**Coalesce and delete in one transaction at turn end.** When the translator sees the turn end, it
writes the `message` event and deletes that turn's delta rows, in the same transaction. There is no
retention period, no sweeper, no setting.

- **The coalesced `message` is a new event at the highest `seq`.** `seq` is a cursor, not a count, so
  the gaps a delete leaves are legal: paging is strictly `seq > after`, never `after + 1`. Giving the
  message a new `seq` rather than the last delta's means a reader's cursor never moves backwards.
- **The boundary comes from raw frames.** `reindex` is translate-then-coalesce, and the turn end is
  whatever the translator derives from the log — never a clock, an idle probe or a process exit.
  Otherwise two indexes of the same raw log would differ, and G2 would not hold.
- **The live client replaces by `messageId`.** A streamed delta and its final message carry the same
  id, so the client swaps content instead of matching positions.

## Consequences

- `reindex` reproduces the same events, including the deletion: the delta rows come back from the log
  and are coalesced away again by the same rule.
- Every read and search path is simpler: nothing filters "is this row a delta" outside a live turn.
- Token-rate or typing-speed history is not in the hub's log. It is still in the host's raw log, and a
  future feature can reindex what it needs rather than paying for it in every query now.

Rejected: **keeping deltas for N days** (a sweeper, a retention setting, a schema column, and every
read path filtering them, to serve a consumer that does not exist); **keeping them forever** (the
design names coalescing as the only compaction, and deltas are roughly ten rows per message in both
`event` and `event_fts`).
