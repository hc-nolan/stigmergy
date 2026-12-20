# 0041. The session's running cost lives in the details rail, not on each usage row

Status: accepted · 2026-12-14 · supersedes the last sentence of the third decision paragraph of
[0037](0037-a-usage-row-is-priced-by-its-turn.md) ("that row shows the session figure and no price")
· its last consequence is superseded by [0047](0047-session-usage-totals-from-the-log.md)

## Context

[0037](0037-a-usage-row-is-priced-by-its-turn.md) put the session's running total on every usage row
that carried one, beside the turn's own price, and made it the only money on a row it could not
price: the first row of a page that begins mid-session. The result was a figure under nearly every
response, the same kind of number each time and larger each time, where the reader was looking at the
conversation.

The session view now has a details rail: a column beside the transcript on a wide screen, and a sheet
behind a Details button on a phone. It holds the facts about the session rather than about one
exchange, and the running total is one of those.

## Decision

**The usage row shows the turn's own estimated cost and nothing else in money.** A row the client
cannot price, because its page holds no earlier total to difference, shows its tokens and no money.

**The rail shows the newest running total any usage event reported, as "session cost", marked as an
estimate.** It is read as the harness reported it; the client does not sum anything to produce it.

Everything else in 0037 stands: what the usage event carries, one claude usage event per turn,
differencing in the client and never in the translator, the estimate label, and branching on fields
rather than harness names.

## Consequences

- A reader who never opens the rail on a phone does not see the session's spend. Opening it is one
  tap on the session's header.
- A harness that reports only per-message costs (pi) has no running total, so its rail shows no
  session cost. A total across the whole log is the hub's to compute, not the client's, because a
  client holds only the pages it has read.
