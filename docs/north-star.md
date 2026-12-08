# Stigmergy — North Star

One sentence: bring whatever agent harness and forge you like — Pi, Claude Code, OpenCode,
GitHub or something of your own — Stigmergy is the layer on top: a shared trace your agents leave
and read, a console to watch them, and a desk where the decisions come to you.

## The idea

Stigmergy is coordination through the environment. Ants find their way to food with no one in
charge: each leaves a pheromone mark, and the marks steer the next. That's the whole product.
Sessions leave marks in a shared graph — files touched, tickets worked, errors hit, findings
recorded — and later sessions, whatever harness they run in, are steered by them.

It's the only coordination model that works across _different_ agents with no shared runtime and no
hierarchy — because the thing they share is the trace, not the loop. Every other harness is "bring
your own model." Stigmergy is "bring your own harness."

## What it is — and isn't

- Not another agent harness. We never run the loop; Pi / Claude Code / OpenCode do.
- Not a pipeline. No planner → implementer → reviewer. A hierarchy is workflow imposed on the work,
  and that's what slows it.

## The boundary

Stigmergy owns the agent↔human boundary and the trace that spans sessions. The harness owns its
loop. We render a harness's features uniformly; we never reimplement them. Where a harness demands
in-process code, we ship a thin companion, installed and versioned by us.

## The mental model

You are the manager of a team of autonomous individual contributors. You hold the direction and
allocate attention; the sessions do the work and come to you only when needed. The work item is the
atom; the session is incidental. And the thing that lets a flat team ship fast with no chain of
command is the stigmergic trace — the shared memory.

## Three places — Act, Observe, Remember

1. The desk — where you act. A triage queue, sorted by "needs you," sub-ordered by decision shape
   (yes/no → options → read-and-decide). Session chat is a drill-in. A card is a work item: ticket
   title + status, current state, and the shape of what's waiting on you.
2. The office — where you observe. An ambient, hands-off view of your team at work: the live tool
   call, the stream of activity, the rhythm. Nothing demands you. Phase and time-to-response are
   _seen_ here, never computed.
3. The memory — the trace itself. A lossless log of every session, plus a graph of **procedures and
   findings**, each tied to the session it came from. Facts that are cheap to re-find are answered
   from the log; the graph keeps what was expensive to learn and will be needed again. The desk and
   the office are both just queries over it.

## Principles

- Derive, don't impose: organize by what the user already trusts (filesystem, tickets, branches) —
  automatically, never curated.
- Stigmergy holds the map; the agent is a row in it, never its author.
- Make states legible; don't predict the future (no phase or time-to-response guessing).
- Shape over classification: the nature of a pending decision is in the shape of the pending item,
  which the event stream already types.
- Where a fact belongs to a source of truth, put it there (effort/size = a ticket label), don't
  infer it.
- What a harness can't bridge is "reported, not answerable" — honest degradation, not a wall.

## The spine

Four pieces, one product — build them as one thing, not four:

1. The ticket is first-class: a session knows the work item it belongs to, derived from its branch,
   its ticket reference and its pull request.
2. Its status is visible where the work is, taken from the tracker rather than re-keyed.
3. The desk and the office: where you act, and where you watch.
4. The trace: one graph of sessions to work, written live and kept after, that the other three read
   from.
