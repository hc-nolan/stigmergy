# 0029. The queue, unread and idle-close are the hub's live state

Status: proposed · 2026-12-09 · M2, slice 1

## Context

M1 shipped the protocol but not the behaviour: `protocol` has a `queue` frame whose items are
`{id, text, images?}`, the client commands `queueEdit`, `queueRemove` and `queueSteer`, and
`Unread`/`idle-close` have no representation at all. Nothing on the hub holds a message the operator
typed while a turn was in flight.

v0.1 did, and its rules are the ones a daily user noticed missing: a `Session.queue` with edit, drop
and send-now; a `queueFlushing` flag so a second `idle` in the same breath cannot send the head twice;
an `unread` flag set when a turn settles with nobody watching; and a 15-minute idle sweep that refuses
to close a session with a turn in flight, a card pending, a queue, a follower, or an unread answer.

## Decision (proposed)

**The queue is the hub's, per session.** An ordered list of what the operator typed while the agent
was busy. It is broadcast whole on every change and snapshotted on attach — never an event, never part
of the transcript (G3). The hub mints each item's id, so two clients edit the same item.

**Sending follows the turn.** With no turn in flight a prompt goes straight down as it does today.
While one is in flight it is enqueued. `queueEdit` replaces an item's text, `queueRemove` drops it, and
`queueSteer` sends it now — with the `steer` capability it interrupts the turn, and without it the
control is absent and the item simply becomes the next one, because the client renders what the
harness declares and nothing else (G9).

**Draining is one at a time, on the turn settling.** When the harness reports `idle`, `exited` or
`error`, the hub sends the head as a prompt and does not send another until the agent has said it is
running — v0.1's flush flag, kept because an agent that settles twice would otherwise send two
messages as one.

**Unread is an answer nothing was watching.** A turn that settles while no client follows the session
marks it unread; following the session clears it. It rides on the session row and the session frame,
where a desk can sort on it.

**Idle-close stops the agent, never the record.** After 15 minutes with no activity — and with no
follower, no turn in flight, no card pending, nothing queued and nothing unread — the hub stops the
relay. Unlike v0.1, the row and the transcript stay: the status becomes `exited` with one `notice`
saying why, and opening the session again spawns an agent for it. Trimming the log is not on the
table (G1), so "close" can only mean "stop the process".

**The clock is real activity.** A committed event or a command moves the row's `last_activity`;
adoption, reindex and a hub restart do not, because counting them would hand every parked session a
fresh window on every deploy — the lesson v0.1 recorded for RA-45.

## Choices this proposal puts to the operator

1. **Is the queue durable?** v0.1's was memory-only, so a restart lost it. Cheapest and probably
   right for words typed a minute ago; a small table is the alternative and costs a schema change.
2. **Does a reopened session resume or restart?** The harness contract has `resume` and `fork`; a
   session that idle-closed holds an `agent_session_id` when its harness has one. Resuming keeps the
   agent's own context; restarting keeps the hub's transcript as the only context.
3. **Is 15 minutes right for this machine?** It is v0.1's number. A hub on an always-on box with a
   laptop that sleeps argues for longer; the alternative is a per-host value in M3's `hosts.json`.

## What it locks in

- The queue lives on the hub, so every client sees and edits the same one, and a phone that attaches
  mid-turn sees what is waiting without asking the agent.
- Nothing queues inside the agent as the primary mechanism. A harness's `followUp` is a transport the
  hub may use, not where the operator's words live — a queue inside the agent cannot be edited from
  another device and is lost when the agent is.
- `unread` and `last_activity` become columns on `session`, so they survive a restart and a desk query
  can sort on them.

Rejected: **the queue as events** (live state in the transcript; editing an item would rewrite
history, and a coalesced case could not represent "no longer pending"); **closing a session by
deleting its row** (the log is the product; there is nothing to delete and a client holding a cursor
into it would be reading a session that no longer exists).
