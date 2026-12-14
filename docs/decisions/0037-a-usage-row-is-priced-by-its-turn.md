# 0037. A usage row is priced by its own turn, and called an estimate

Status: accepted · 2026-12-13 · refines the usage rule in
[0027](0027-a-checkpoint-is-a-pair.md)

## Context

One claude turn in the v0.2 client wrote two footer lines for a session that had spent one turn's
worth of tokens:

```
usage · in 2 · out 2
usage · in 2 · out 19 · $0.1489
```

The numbers in the log were right. The row was built from the wrong frames and from the wrong field.

The first line is the `assistant` frame's usage, which the SDK reports while the message streams. It
is partial, and there is one per message, so a turn of three messages wrote three of them. The
second line is the `result` frame, which counts the turn once.

Neither line carried the cached tokens. The result frame held
`{ input_tokens: 2, output_tokens: 19, cache_creation_input_tokens: 18570, cache_read_input_tokens: 0 }`
and the usage event held only `input` and `output`, so the 21 tokens were shown and the 18,570 cache
writes were dropped. pi reports the same split (`cacheRead`, `cacheWrite`).

The price came from `total_cost_usd`, which on a claude result is cumulative for the session: a
six-message session's results climbed 0.1459 → 0.1888 → 0.2019 → 0.2153 → 0.2252. The event stored
that figure in `costUsd`, so every row after the first showed the session's whole spend as its own.
The figure is also the SDK's arithmetic over the usage it reported, and this host reaches Anthropic
through a caching proxy, so reported tokens need not be billed tokens.

## Decision

**The usage event carries the split and two kinds of cost, as the frames reported them.**
`cacheRead` and `cacheWrite` join `input` and `output`, both optional, so a harness that does not
report them has no number invented for it. `costUsd` is the cost of what the event covers, which is
pi's per-message figure. `sessionCostUsd` is the running total for the session, which is claude's
`total_cost_usd`.

**claude writes one usage event per turn, from its `result` frame, and none from `assistant`
frames.** The assistant frame's figure is what the turn had spent so far.

**The translator never differences the cumulative figure.** A difference between two frames spans
frames, which [0027](0027-a-checkpoint-is-a-pair.md) forbids: a rebuilt translator replaying from
`raw_offset` would produce a different number than the one already stored. The client differences it
instead, since it holds the events in `seq` order whichever page they arrived on. A page that begins
mid-session holds a session total it cannot difference, so that row shows the session figure and no
price.

**The row marks money as an estimate.** It is the harness's arithmetic over the usage it reported,
and anything between the harness and the provider can make the reported tokens differ from the
billed ones.

**The client branches on which fields the event carries.** `sessionCostUsd` present means
difference it; `costUsd` present means take it as it is. No harness name appears in the client
(G9).

## Consequences

- A turn that dies before its `result` frame writes no usage row. The frames stay in the log and the
  `turn ended` notice still reports the failure.
- A row priced by a difference holds no session context beyond the previous figure. A client that
  pages in earlier events re-derives the differences from the events it then holds. Two clients
  holding different slices agree on every row apart from the earliest in each slice.
- The absolute size of these numbers is not addressed here: no session chooses a model, so every one
  inherits the SDK's default. That is a decision about the default, and it is not this one.
- pi reports a per-message cost and no cumulative figure, so a turn of three messages shows three
  priced rows and no turn total. `sessionCostUsd` is the field a session total reads when one is
  wanted.
