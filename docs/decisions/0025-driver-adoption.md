# 0025. The hub's driver and adoption: translating a relay into the event log

Status: accepted · 2026-12-08

## Context

The pieces around M1's exit check are all landed and green: the relay appends every frame in both
directions and serves it by byte offset (0020); hostd exposes its eleven operations over loopback
with a token, adopts relays by reading descriptors, and serves a finished session's log through the
same `relay.read` (0021); the hub has a transcript with `commit`, a cursor whose gaps are legal and
redaction at write (0017, 0018, 0022); and pi's translator is a pure function from raw records to
events with a `safeOffset` a driver persists (0023, 0024). Nothing yet connects the last two: the
event log is never written, because the loop that reads a session's raw log, translates it and
commits batches — and that re-finds those loops after a restart — does not exist. That loop is a
core component, so it starts here.

## Decision

**One driver per session, owned by the hub, and nothing else writes that session's events.** The
driver is the translator's only caller, in a single async loop:

1. It reads the session's log with `relay.read { after: session.rawOffset, follow: true }`. A live
   relay streams; a finished one ends at its end, so the driver does not need to know which it has
   (0021).
2. For each `RawChunk` it calls `translate(state, chunk)` and carries `translation.state` forward.
   The state is in memory only: on restart the driver starts at `initialTranslateState()` and the
   frames replay rebuild it, exactly as a reindex would (0023 §5).
3. When `translation.safeOffset` moved past what the driver last committed, it commits
   `translation.events` with `translation.coalesce` and `rawOffset: translation.safeOffset`. Each
   `TranslatedEvent` carries its own `ts`, so the driver passes it straight through as an
   `EventEntry`. It commits **per chunk** — a message's deltas land in earlier chunks and are
   coalesced away by the `message_end` chunk's commit in one transaction, which 0024 already allows
   a batched driver to do; per-chunk is just the smallest batch.

The rules that make a restart reproduce the log:

- **Persist `safeOffset`, never `chunk.next`.** `safeOffset` is a frame boundary; `next` can be the
  middle of a frame the translator is holding. Persisting `next` would make a resume decode half a
  line, forking a live run from a reindex of the same log (0024 §4).
- **A batch that produces nothing new is not committed.** `EventLog.commit` already refuses a
  `rawOffset` that does not move forward, and the driver calls it only when the offset moved. A
  chunk that only extends an unfinished frame advances nothing and is held, not committed. A chunk
  that advances the offset but emits no event (a fire-and-forget frame like `set_editor_text`) is
  committed with empty entries so the offset moves.
- **One writer per session.** The hub holds a `Map<SessionId, Driver>` and refuses a second driver
  for the same id. `commit`'s monotonic check and `setRawOffset`'s `max()` are the second line, not
  the first.
- **Backpressure is the loop's own await.** `node:sqlite` commits synchronously, so the driver
  reads one chunk, translates, commits, and only then awaits the next: there is no read-ahead and no
  unbounded buffer of translated-but-uncommitted events. If translation ever outruns SQLite, the
  fix is a bounded high-water mark on that buffer, not a second transcript.
- **Adoption is the same code as a restart.** On hub start, the hub reads the local hostd
  descriptor, dials it (or spawns hostd as a detached child when none is live — 0019), and for every
  session row that is not `exited` it starts a driver at the row's `raw_offset`. The driver's
  `follow` catches it up to live; nothing is replayed, because the offset was only ever persisted at
  frame boundaries. A session whose `harness` is not in the hub's registry is **reported, not
  dropped**: the row stays, its status becomes `error`, and the hub writes one `notice` event saying
  so, but no driver is started for it.
- **`reindex` with a live driver.** `reindex` stops the driver (cancels its `relay.read`),
  `clear`s the session and rewinds `raw_offset` to 0, then starts a fresh driver from 0. The raw
  log is append-only, so the new driver re-reads whatever was written while it was stopped and
  catches up. The CLI itself is not part of this slice; the rule is.

## Consequences

- The hub's `event` table stays the only transcript. The driver holds nothing durable and no second
  copy of events: a committed batch is handed to the server for fanout and then dropped.
- A hub crash loses at most the events since the last `commit`, which the raw log re-derives
  identically; a hub restart mid-frame resumes at the frame's start.
- A session whose harness the hub no longer knows is visible as an error, not silently absent, which
  is the honest "reported, not answerable" state.
- The driver is the single seam between translation and storage, so a translator fix is still just a
  `reindex` away.

## Settled during review

Both open questions are decided to the defaults the record already states:

1. **Commit granularity** is per chunk, for now. Batching several chunks into one `commit` stays
   available to a driver that measures a need for it; nothing in the shape assumes it.
2. **Adoption** is eager on hub start for every non-`exited` session row. Lazy adoption on first
   `follow` is a later change to when a driver starts, not to what a driver is.

Rejected: **translating and committing in the server's request path** (a client prompt would block
on translation, and two code paths would write the log); **a batch service shared across sessions**
(backpressure and one-writer become a queue with its own state, for no M1 gain); **persisting the
translator's state in the database** (durable state that can disagree with the log, which 0023 §5
already rejected).
