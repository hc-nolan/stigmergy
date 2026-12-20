# 0048. Closing a session from the client stops its agent

Status: accepted · 2026-12-20 · M2 · extends [0029](0029-the-queue-and-the-idle-clock.md) and [0040](0040-tabs-park-the-session-view.md)

## Context

Closing a tab only unfollows the session (ADR 0040), and the idle sweep — off by default in M2 —
was the only path that stopped an agent (ADR 0029). The operator wants a way to close a session
from the client, with the operator's decisions recorded on STIG-141:

- Close stops the process, like quitting Claude Code mid-turn. An open tool call, a pending card
  and a queued message are left unanswered; nothing is cancelled or cleaned up and the transcript
  is not rewritten.
- A closed session stays in the list. Separating active from closed sessions is later UI work.
- Removing a session from the list is a separate delete that removes its row, events and raw log.
- The close control lives on the session's card in the session list.

## Decision

**`close` is a hub-owned `ClientCommand`, ungated by any capability.** Every session has a process
to stop, so the hub handles the command before the harness is consulted and no harness sees it. It
reuses `relay.stop`, the hostd operation the idle sweep already uses, so there is no new host
operation.

**Closing stops the driver and the relay, then records why.** The driver stops first so the exit
frames are not committed, then the relay is stopped, the row's status becomes `exited`, and `notice` events say
the session closed from the client and, when a message was queued, that the queue is still waiting.
The transcript, queue, pending cards and session row otherwise stay as they were (G1, G3). A
session that is already `exited`, or a second close while one is stopping the process, answers `ok`
without another notice. If `relay.stop` fails for any reason other than the relay already being
gone, the command answers an error and the row stays as it was so the operator can retry.

**The client puts a Close button on each session card that has not exited.** When the session has a
turn in flight or is a terminal, the page asks for confirmation before sending the command. The
session remains in the list after the row arrives as `exited`. Closing a tab still only unfollows
it (ADR 0040).

## Consequences

- A session closed from the client is `exited` with its transcript and queued messages intact.
- Hub-written events are streamed to followers as they are appended, so the notice arrives without
  refollowing the session.
- Deleting a session stays out of this record; that is the one exception to never trimming the log
  and needs its own record.
