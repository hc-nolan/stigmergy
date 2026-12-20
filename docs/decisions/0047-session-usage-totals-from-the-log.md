# 0047. Session usage totals come from the log, folded by the hub

Status: accepted · 2026-12-20 · supersedes the last consequence of
[0041](0041-the-session-cost-lives-in-the-details-rail.md) ("A harness that reports only per-message
costs (pi) has no running total, so its rail shows no session cost")

## Context

The details rail showed the newest cost a harness reported, which only a harness with a running
total (claude) could give, and the newest usage report's tokens, read as they came. A reader on pi
saw no session cost, and nobody saw what the session had spent in tokens across the whole log.

Summing on the client does not work: a client holds only the pages it has read, so a long session
would show a smaller total than it spent. The log holds every usage event, and the hub is the one
reader with all of it.

## Decision

**The hub folds a session's usage events when it builds the session frame.** Every token field a
report carried is summed over the whole log: `input`, `output`, `cacheRead`, `cacheWrite`. The
cost is the newest `sessionCostUsd` a harness reported plus any running totals a restart
superseded, or the sum of the per-event `costUsd` figures when no report carried a running total.
A running total covers only the harness process that reported it, so a lower figure after a
restart adds the previous total to what the new one says. A field no report carried stays absent.
The totals travel as an optional `SessionInfo.usage` on the `session` frame, so the client holds
no second copy (G1, G3).

**The fold is a query on every session frame, not state written on commit.** The hub reads the
usage rows when it builds a session frame, whether the client is attaching or the session moved.
Nothing is added to the `session` row, so the totals cannot drift from the log and a reindex
reproduces them.

**The session frame goes out again when a committed batch holds a usage event**, so a rail open
while a turn is running sees the total move without waiting for the turn to end.

**The rail shows the whole-log token total and the estimated session cost from `SessionInfo.usage`.**
The cost line keeps its estimate label, because it is still the harness's arithmetic rather than a
bill (G13). The newest single report's tokens leave the rail; the newest context reading stays,
since it is a reading rather than a sum.

## Consequences

- A harness that reports only per-message costs now gets a session cost line in the rail.
- Building a session frame reads the session's usage rows. They arrive once per turn or message,
  so the query stays small beside the transcript.
- The totals include every usage event the log holds, whether or not the client has paged to it.
