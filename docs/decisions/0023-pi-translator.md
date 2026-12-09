# 0023. The pi translator: raw frames into events

Status: accepted · 2026-12-08 · its turn-end rule is refined by [0024](0024-coalesce-per-message.md)

## Context

M1's host half is landed: the relay appends every frame in both directions to an append-only raw log
and serves it by byte offset (ADR 0020), hostd exposes the operations over loopback (ADR 0021), and
the hub has a transcript, a cursor and a write path that redacts (ADR 0017, 0018, 0022). What is
missing is the pure function between them: the thing that turns a session's raw records into
`SessionEvent`s. Until it exists nothing writes the hub's log, so M1's exit check — a pi session that
survives a hub restart with no replay quirks — cannot run.

This is a core component, so it starts here: the shape, the alternatives, and what it locks in. The
open questions at the end are the operator's to settle; nothing below is implemented yet.

## Decision (proposed)

**One pure function per harness, in that harness's `hub/` folder, living on the hub side of the
protocol.** For pi: `packages/harnesses/pi/src/hub/translator.ts`, with `harness.ts` beside it for the
name, capabilities, `detect`, `spawn` and `memoryPrompt`, and `index.ts` re-exporting both. Beyond
`@stigmergy-dev/protocol` the harness shares no code with any other.

```ts
// No clock, no I/O, no session: records in, events and the next state out.
function translate(state: State, record: RawRecord): { state: State; events: SessionEvent[] };
```

1. **The input is the relay's record, not a line.** A frame longer than `MAX_RECORD_BYTES` arrives as
   parts sharing `dir` and `more: true`; the translator buffers bytes per direction and translates
   only complete frames, joining the decoded bytes and never the base64 text. `raw_offset` is always
   a record's `next`, so a resumed read starts on a boundary: a frame half-read at a hub restart is
   re-read whole, not stitched from memory.
2. **`out` is pi's JSON-lines RPC, mapped by a table.** The mapping is the reviewable part of this
   decision:

   | pi record                                               | event                                                                                                                   |
   | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
   | `agent_start`, `turn_start`                             | `status running` with `since` = the record's `ts`                                                                       |
   | `message_start` / `message_update`                      | `delta` (text) and `thinking` (reasoning), both carrying the message id                                                 |
   | `message_end` (assistant)                               | the streamed text buffered, not yet written: the turn-end `message` is written once                                     |
   | `message_end` (user), echoed from `in`                  | `message role: user`, written when the `in` frame is logged                                                             |
   | `tool_execution_start`                                  | `tool status: running` with `args`                                                                                      |
   | `tool_execution_update`                                 | `tool` again, same `id`, for a subagent's progress or a todo list                                                       |
   | `tool_execution_end`                                    | `tool status: ok \| error` with `result`, same `id`                                                                     |
   | `extension_ui_request` (select)                         | `permission kind: "select"`, the frame's `options` and `timeout`                                                        |
   | `extension_ui_request` (confirm)                        | `permission kind: "confirm"`                                                                                            |
   | `extension_ui_request` (input)                          | `permission kind: "input"`, the frame's `placeholder`                                                                   |
   | `extension_ui_request` (editor)                         | `permission kind: "editor"` with `prefill`; the answer is the text the operator edited                                  |
   | `extension_ui_request` (an unknown method)              | `desk-prompt`: reported, not answerable — this build lacks its response shape                                           |
   | `extension_ui_request` (notify)                         | `notice` at the frame's `notifyType`                                                                                    |
   | `extension_ui_request` (setStatus, setWidget, setTitle) | live session state: a `session` frame, never stored                                                                     |
   | `extension_ui_response`                                 | `permission-resolved` / `question-result` — from the `in` frame, not the agent's echo                                   |
   | `agent_end`                                             | `endTurn`: the coalesced `message` (text + thinking), the deltas deleted with it, `status idle`, then `usage`/`context` |
   | `agent_settled`                                         | `status idle` if the turn did not already end there                                                                     |
   | `thinking_level_changed`, `session_info_changed`        | `status` with the new level/model; live state, so it is also a `session` frame at the hub                               |
   | `err` stream                                            | `raw stream: stderr`, clipped and indexed; a failing exit adds `notice error`                                           |
   | `exit` record                                           | `status exited`, plus a `notice error` for a non-zero code or a signal                                                  |

   **Pi asks nothing the console cannot answer** (RPC mode; `docs/rpc-extension-ui.md` in the
   harness). Every dialog method accepts `cancelled: true`, a request carrying a `timeout` resolves
   agent-side, and `custom()` degrades to `undefined` rather than blocking — so only a method a newer
   pi adds can be unanswerable here. The protocol already carries what each card needs:
   `PermissionKind` is `select | confirm | input | editor`, and `permission` has `options`,
   `placeholder` and `prefill`. An `editor` answer is the operator's edited text, not an
   accept-unchanged.

   **A `raw` event is searchable.** Stderr is the one place a failing extension or MCP server says
   why, so `searchTextOf` gains `raw` (clipped): a line is a console entry and a search hit, with no
   `notice` per line filling the transcript.

3. **The turn boundary comes from frames.** `agent_end` is the turn end: the translator writes the
   coalesced `message` with the accumulated text and reasoning, and the hub deletes that message's
   delta rows in the same transaction (ADR 0017). Never a clock, an idle probe or a process exit.
4. **Operator input is echoed from `in`.** The relay logs an `in` record before the bytes reach the
   agent, so the translator sees a prompt, a permission answer, a question answer and a mode switch
   as they happen. A prompt becomes a user `message` with a fresh id; an answer becomes the
   resolved event; a switch is reported when pi reports it, never assumed from the bytes sent.
5. **Resume holds no durable translator state.** Everything the function needs is rebuilt from the
   log: the hub resumes `relay.read { after: raw_offset }` and the translator starts in its initial
   state, buffering the frame in progress. A hub crash loses at most the events since the last
   `commit`, which the log re-derives identically.
6. **`reindex` is the same function over the whole log.** `clear`, `rewindRawOffset(0)`, then replay
   every record: the events, the seq numbers and the coalescing deletions must come out the same,
   because translation is a pure function of the frames (ADR 0022).
7. **Redaction stays after translation.** The hub's `commit` redacts before storing and indexing; the
   raw log on the host keeps the bytes verbatim, and a translator fix that re-derives a session
   re-redacts it by the same rule. The translator never sees or needs the hub's credentials.
8. **Capabilities are claimed coarsely.** pi offers `steer`, `followUp`, `abort`, `permissions`,
   `permissionModes`, `questions`, `models`, `thinkingLevels`, `fork`, `resume`, `slashCommands`,
   `images`, `subagents` and `usageLimits`. A client offers what is claimed and shows the rest as not
   reported; the list is not a promise that every sub-behaviour works.
9. **Tests drive the fake pi, not a model.** A test writes a raw log from the fake harness (or a
   fixture file), runs the translator over it, and compares events — no model, no process, no clock.
   The fake already emits every record in the table above (`packages/testing/src/fake-pi/main.ts`), so
   the table is testable as written.

## What this locks in

- A harness folder's `hub/` holds its translator, and the translator is a pure function of `RawRecord`s
  with no I/O and no clock.
- The turn is `agent_end` for pi, and the turn-end `message` is the only coalescing point.
- `reindex` is meaningful for any harness: it is the same function, so a fix can re-derive a session.

## Alternatives rejected

- **Translating in the hub, keyed by harness name.** The hub would learn each harness's dialect, which
  is the slot rule reversed, and a client-visible event would depend on hub code for every agent.
- **A shared translator base class or interface across harnesses.** Parity is each harness's own work;
  the shapes are written after the second implementation, not before it.
- **Translating in the relay.** The host would own meaning, the hub would receive events rather than
  frames, and a translator fix could no longer re-derive a session from its raw log.
- **Keeping translator state in the hub's database.** Translation must be able to rebuild it, so
  storing it only invents durable state that can disagree with the log.

## Settled during review

The four questions this record opened with are decided, and the decision above is written to them:

1. **`err` frames** are one `raw` event per line, clipped and indexed, with a `notice error` only for
   an exit that is a failure. Nothing is hidden, no line is stored twice, and a failed MCP load is
   findable by search.
2. **`extension_ui_request`** dialogs are permission cards the console answers — `select`, `confirm`,
   `input`, and `editor` with its `prefill` — because pi accepts a value or `cancelled` for every one
   of them. `desk-prompt` is only for a method this build does not know; `notify` is a `notice`, and
   `setStatus`/`setWidget`/`setTitle` are live session state, never events.
3. **Tool results** are stored whole; clipping is the client's, and redaction and the index both want
   the text.
4. **`usage` and `context`** are written per turn at `agent_end`, not per message.

Remaining: none. Accepted with the four questions above settled, which is what this record now says.
