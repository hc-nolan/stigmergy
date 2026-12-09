# 0029. The queue, unread and idle-close are the hub's live state

Status: accepted · 2026-12-09 · M2, slice 1

## Context

M1 shipped the protocol but not the behaviour: `protocol` has a `queue` frame whose items are
`{id, text, images?}`, the client commands `queueEdit`, `queueRemove` and `queueSteer`, and neither
`unread` nor idle-close has a representation at all. Nothing on the hub holds a message the operator
typed while a turn was in flight.

v0.1 did, and its rules are the ones a daily user noticed missing: a `Session.queue` with edit, drop
and send-now; a `queueFlushing` flag so a second `idle` in the same breath cannot send the head twice;
an `unread` flag set when a turn settles with nobody watching; and a 15-minute idle sweep that refuses
to close a session with a turn in flight, a card pending, a queue, a follower, or an unread answer.

## Decision

**The queue is the hub's, per session, and it is on disk.** An ordered list of what the operator typed
while the agent was busy, in `queue_item (session_id, id, position, text, images JSON, created_at)`.
It is still live state in the sense that matters — broadcast whole on every change and snapshotted on
attach, never an event in the transcript (G3) — but a hub restart no longer loses it: adoption reads
the table back. The hub mints each item's id, so two clients edit the same item.

**An item leaves the table before it is written to the agent.** Deleting the row is what makes the
send happen; a crash between the two can lose one queued message, and can never send one twice. If the
write to the agent is refused, the item goes back at the head with a notice, so the failure is visible
rather than silent.

**Sending follows the turn.** With no turn in flight a prompt goes straight down as it does today.
While one is in flight it is enqueued. `queueEdit` replaces an item's text, `queueRemove` drops it, and
`queueSteer` sends it now — with the `steer` capability it interrupts the turn, and without it the
control is absent and the item becomes the next one, because the client renders what the harness
declares and nothing else (G9).

**Draining is one at a time, on the turn settling.** When the harness reports `idle` or `error`, the
hub sends the head as a prompt and does not send another until the agent has said it is running —
v0.1's flush flag, kept because an agent that settles twice would otherwise send two messages as one.
An `error` is tried because the process may still be there, and the restore path covers a relay that
is not. `exited` is not tried at all: the process is gone by definition, so the queue stays and one
notice says the session ended with messages still waiting. (Amended while implementing this slice: an
attempted write into a stopped relay can be accepted by the transport and lost, which is the one
failure the queue exists to prevent.)

**Unread is an answer nothing was watching.** A turn that settles while no client follows the session
marks it unread; following the session clears it. It rides on the session row and the session frame,
where a desk can sort on it.

**Idle-close stops the agent, never the record.** The sweep exists, with the v0.1 predicate: nothing
queued, no turn in flight, no card pending, no follower, nothing unread, and no activity for the
window. What it does is stop the relay — the row and the transcript stay, the status becomes `exited`
with one `notice` saying why, because trimming the log is not on the table (G1) and "close" can only
mean "stop the process".

**The window is off during M2.** It ships as `--idle-close <minutes>` with a default of `0`, meaning
never, so the exit check's week is measured with no agent killed under the operator and no behaviour
that only a configured machine has. The relay's own 12-hour reap remains the only limit. M3 gives
hosts a configured window and turns it on.

**Reopening resumes when the harness can.** A session that idle-closed and is opened again spawns with
the harness's `resume` when the harness declares `resume` and the row holds an `agent_session_id`;
otherwise it spawns fresh and the hub's transcript is the only context. pi runs `--no-session` and has
neither, so it restarts fresh; claude does.

**The clock is real activity.** A committed event or a command moves the row's `last_activity`;
adoption, reindex and a hub restart do not, because counting them would hand every parked session a
fresh window on every deploy — the lesson v0.1 recorded for RA-45.

## What it locks in

- The queue lives on the hub and on its disk, so every client sees and edits the same one, a phone
  that attaches mid-turn sees what is waiting without asking the agent, and a deploy does not eat the
  operator's words.
- Nothing queues inside the agent as the primary mechanism. A harness's `followUp` is a transport the
  hub may use, not where the operator's words live.
- `unread`, `last_activity` and `agent_session_id` become columns on `session`, so they survive a
  restart and the desk (M6) can sort on them without a new store.
- The idle sweep is a hub decision with a hub config, not a relay behaviour, so a future host setting
  is one field rather than a second clock.

Rejected: **the queue as events** (live state in the transcript; editing an item would rewrite history
and "no longer pending" cannot be represented); **closing a session by deleting its row** (the log is
the product; a client holding a cursor into it would be reading a session that no longer exists);
**a memory-only queue** (v0.1's, and one deploy would eat what was waiting).
