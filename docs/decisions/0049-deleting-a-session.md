# 0049. Deleting a session removes its transcript and raw log

Status: accepted · 2026-12-20 · M2 · extends [0009](0009-hostd-protocol.md), [0020](0020-relay.md), [0021](0021-hostd.md) and [0048](0048-closing-a-session-from-the-client.md)

## Context

Closing a session stops its agent and keeps the row and transcript (ADR 0048). The operator also
wants a delete that removes the session from the list for good: its row, events, search entries,
queue and the host's raw log, with no hidden flag. That is the one explicit exception to "the event
table is never trimmed", so it needs its own record.

The operator settled three open questions:

- A session whose agent is still running is stopped first, then deleted.
- `relay.delete` is a new hostd operation so hostd keeps mapping session ids to its own paths.
- When the memory graph exists, findings and procedures sourced from a deleted session survive;
  only their `FROM_SESSION` edges go.

## Decision

**`delete` is a hub-owned `ClientCommand`, ungated by any capability.** The hub handles it before
consulting a harness, like `close`. A live agent is stopped through the same driver-and-relay stop
path as `close`; if stopping fails, the command answers an error and leaves the row, transcript
and raw log as they were. A session already `exited` needs no stop.

**The host raw log is removed before the hub row.** The hub waits for the stopped relay to leave
`relay.list`, then calls `relay.delete {sessionId}` and deletes the `session` row only after hostd
confirms. If hostd fails to delete the files, the row stays so the operator can retry. The row
delete is one SQLite statement: foreign keys cascade `event` and `queue_item`, and the event
delete trigger removes the matching `event_fts` rows.

**`relay.delete {sessionId} → {deleted}` is a new hostd operation, protocol version 3.** hostd
derives the session's four paths from the id and removes its raw log and relay log, plus any stale
descriptor or socket. It refuses while a relay is alive, so nothing appends to an unlinked log,
and treats missing files as success so a retry after a lost answer is safe. The hub supports
protocol versions 3 and 2; deleting on a hostd that speaks 2 answers `unsupported` with a message
to update hostd rather than stopping the agent and leaving its raw log behind.

**The hub drops all live state for the session and tells every client.** In-flight drivers stop;
followers, cursors, timers, activity, options, cards, queues and mode requests are forgotten. A new
`removed {sessionId}` frame is broadcast to every welcomed connection and the command answers `ok`.
The client drops the session's card, tab, transcript, queue and options; if the deleted session was
in front, it falls back to the newest tab left.

**The delete control is on every session card, next to Close.** It always asks for confirmation,
saying the transcript and raw log are permanently removed and, for a live agent or terminal, that
the agent or shell will stop. Close keeps its existing behaviour (ADR 0048).

**Memory graph.** When the graph exists, procedures and findings sourced from a session survive
its deletion; their `FROM_SESSION` edges to the deleted session are removed. The graph has no
tables yet, so this records the rule for the implementation.

**The exception is narrow.** A whole session's events leave the log only through this explicit
operator `delete` (or an explicit reindex rebuilding them, which `clear` already defines). Other
maintenance of derived rows stays as ADR 0017 and ADR 0027 describe.

Rejected: **refusing delete until the session is closed** (the operator chose stopping first);
**deleting hub rows before hostd** (a host failure would leave a raw log with no row to retry
from); **using `exec` to run `rm`** (the hub would have to learn hostd's paths); **extending
`relay.stop` with a delete flag** (an older hostd would ignore the flag and silently keep the raw
log); **deleting memory findings sourced from the session** (curated knowledge outlives the
transcript).

## Consequences

- A deleted session leaves no `session`, `event`, `event_fts` or `queue_item` row and no raw log.
- Deletion requires hostd protocol 3 on the host; an older hostd refuses the command cleanly.
- A stopped session that fails host deletion stays `exited` with its transcript and raw log so the
  operator can retry.
- The version bump leaves the hub's pre-2 compatibility branches reachable only by a build that
  supports protocol 1; with `[3, 2]` the hub no longer negotiates it. The branches stay for any
  later build that widens the supported range.
- The memory graph rule is recorded now and takes effect with that package.
