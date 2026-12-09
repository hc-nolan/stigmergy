# 0024. The pi translator's boundaries are the ones pi names

Status: proposed · 2026-12-08 · refines [0023](0023-pi-translator.md)

## Context

[0023](0023-pi-translator.md) mapped pi's frames to events but took three boundaries from the shape
that looked natural rather than from pi's own vocabulary, and implementing it showed each one wrong:

- **The turn end.** 0023 said the translator writes the coalesced `message` at `agent_end` and treats
  that as the end of the turn. pi's docs say the opposite: `agent_end` closes one low-level run, and
  retries, overflow recovery, compaction, steering and follow-up work can all continue after it —
  "wait for `agent_settled`". A turn with a tool call also finishes more than one assistant message,
  so buffering text until `agent_end` would show a follower nothing for the whole turn.
- **Persisting the offset.** The hub may store the raw offset it has translated up to, and resume
  there. A record can be the middle of a frame, so the last record read is not necessarily a place
  translation can restart from.
- **Fire-and-forget.** 0023 listed `notify`, `setStatus`, `setWidget` and `setTitle`; pi also has
  `set_editor_text`, which an extension can emit on every paste.

## Decision

**Every boundary comes from the frame that names it, and the offset that is persisted is a frame
boundary.**

1. **A message ends at its `message_end`.** The translator writes the `message` and the hub deletes
   the deltas carrying the same id, in one transaction. A message whose content is only a tool call,
   or whose reply failed, has no text: it is not written as an empty bubble, but its id still
   coalesces so its deltas do not outlive it. `stopReason` is read: `error` becomes a `notice` with
   `errorMessage`, `length` a warning that the reply was cut off.
2. **A turn ends at `agent_settled`.** That frame writes the turn's `usage` — summed over its
   messages, since pi reports usage per response — and `status idle`; `aborted: true` adds a notice.
   `agent_end` writes nothing, except a warning when `willRetry` is true, and `auto_retry_start` /
   `auto_retry_end` become notices, so a backoff is visible instead of looking like a dead session.
3. **`status running` is written once per run.** pi emits both `agent_start` and `turn_start`, and
   every event is a permanent row.
4. **The offset a driver persists is the translator's `safeOffset`**, not the last record's `next`.
   A frame can be part-received while later records complete, so the translator **holds** every frame
   that comes after an unfinished one and emits nothing past it: the offset only advances over a
   contiguous prefix of the log, and a restart re-translates exactly what was never emitted. `exit`
   releases what a half-written line blocked — the line is not a frame, the frames behind it are.
   Storing an offset inside a frame makes a resume decode half a line, which is a live run and a
   reindex disagreeing about the same log.
5. **`Translation.coalesce` is a list.** A driver may batch several records into one `commit`, and
   each `message_end` in that batch closes its own message, so the hub's `commit` takes one id or
   many.
6. **Fire-and-forget is `notify`, `setStatus`, `setWidget`, `setTitle` and `set_editor_text`**:
   `notify` is a `notice`, the rest are live state the console shows elsewhere, never events.
7. **A refused command is reported.** The relay logs input before writing it, so a prompt pi rejects
   is still in the log; the `response` carrying `success: false` becomes a `notice`, or the
   transcript shows an operator message the agent never took.

## Consequences

- A client sees each assistant message as it completes, sees retries and aborts as lines, and never
  gets an `idle` it cannot type into.
- A crash mid-frame resumes at the frame's start: the events a session already showed are the events
  a reindex derives.
- The translator's state is still nothing but the frame in progress, the current message id and the
  turn's usage so far, all rebuilt from the log.

Rejected: **`agent_end` as the turn end** (pi says it is not, and a retried run would look idle);
**persisting `chunk.next`** (cheap, and a resume from inside a frame silently forks the transcript);
**one coalesce id per `commit`** (forces a driver to stop batching, or to leave a message's deltas
behind).
