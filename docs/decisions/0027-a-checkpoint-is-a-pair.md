# 0027. A checkpoint is a pair: the offset and the last `seq`

Status: accepted · 2026-12-09 · supersedes the offset-only checkpoint in
[0025](0025-driver-adoption.md) and the usage timing in [0023](0023-pi-translator.md) · its usage
rule is refined by [0037](0037-a-usage-row-is-priced-by-its-turn.md)

## Context

[0025](0025-driver-adoption.md) said the driver "commits what came out with the offset the translator
says is safe — a frame boundary" and that "a hub crash loses at most the events since the last
commit, which the raw log re-derives identically". As implemented, the second half was not true.

Translation is not finished at every frame boundary. An assistant message arrives as
`message_start`, then many `message_update` deltas, then `message_end`, and the id its deltas and its
final `message` share is minted from the `message_start` frame's offset. `raw_offset` nevertheless
advanced on every completed frame, so a hub that died between `message_start` and `message_end`
re-adopted with the offset _past_ the start: the rebuilt translator had no open message, the next
delta minted an id from its own offset, and `message_end` wrote the message under that new id. The
pre-crash deltas were left in the table as orphans, and a `reindex` from 0 produced different ids —
the one property [0022](0022-seq-is-a-cursor.md) rests on.

The same shape appeared twice more: pi summed a turn's `usage` across its messages in memory and wrote
it when the turn settled, and it remembered the last subagent snapshot per tool id, so a rebuilt
translator could not reproduce that number either.

## Decision

**A checkpoint is a pair.** `session.raw_offset` is where an adopting driver reads from, and
`session.raw_seq` is the last `seq` minted from the frames before it. They are written in the same
transaction as the events. Adoption drops the session's events past `raw_seq` and translates the
frames from `raw_offset` again — a reindex in miniature — so a resume replaces what it re-derives
instead of appending a second copy.

**`safeOffset` never advances inside a group whose translation is incomplete.** For pi that is an
open assistant message: while one is streaming, the translator answers with the offset the message
started at. The deltas it emits meanwhile are stored against that checkpoint, and they are exactly
what the next adoption drops and derives again. A translator holds the offset at the _start of the
open group_, not at the start of the turn: a turn is re-derivable without renumbering events a client
has already read.

**Nothing a rebuilt translator cannot recover may span a checkpoint.** pi's per-turn usage sum was
such a value, so the translator now writes one `usage` event per assistant message. A turn's cost is
the sum of the usage events in it, which the hub or the client can do; nothing has to be remembered
between them. The standing rule for any translator: state that spans frames keeps the checkpoint
behind it, or does not exist.

**`seq` is minted from a high-water mark.** Truncation lowers a session's tail, and [0022](0022-seq-is-a-cursor.md)'s
"a number is not reused" now covers that too: `session.seq_high` holds the highest number ever
minted, and inserts take the next one from it. `reindex`, which clears the whole log and mints from 1
again, resets it; truncation does not.

**Hub-authored events are not the translation of a frame**, so they must not sit inside a
re-derivation window. `EventLog.append` moves the high-water mark and nothing else; today the only
such write is the notice for a session whose harness this build does not carry, and no driver adopts
that session.

Accepted exception: pi's subagent dedupe map spans a session, so after a crash an identical snapshot
can be stored once more. It is a repeated snapshot, not a line of the transcript, and it is reported
here rather than hidden.

## Consequences

- A crash costs at most the open message (or tool call) that was in flight, which is re-derived with
  the same ids, the same coalescing and the same order. `reindex` and adoption now agree by
  construction, and the test in `packages/hub/test/driver.test.ts` asserts it by comparing a restart
  against a reindex from 0.
- A client that stays connected across a re-adoption may see the in-flight message arrive again under
  the same id at a higher `seq`; events are applied by id, so the transcript converges rather than
  doubling.
- `session.raw_seq` and `session.seq_high` are two columns and one migration (schema 2). A file from
  before them is backfilled with its own tail, which is the assumption the old code made.
- The driver commits a batch whose events are non-empty even when the checkpoint does not move, so
  `EventLog.commit` no longer refuses an offset equal to the session's; it refuses only one that
  moves backwards.
- Two drivers for one session are now refused rather than discovered later by a losing write:
  `adoptSessions` takes the map of live drivers and skips any session already in it.

Rejected: **persisting the translator's state beside the offset** (it puts a harness's internals in
the hub's schema, and it drifts from what the raw log implies, so reindex and resume stop agreeing);
**holding the checkpoint at the start of the turn** (correct about usage, but adoption would then drop
and renumber a whole turn, and a follower would be shown every card again); **keeping deltas out of
the table until their message ends** ([0017](0017-delta-retention.md) keeps them so a mid-message
attach can replay, and a reconnect would otherwise see no partial text at all).
