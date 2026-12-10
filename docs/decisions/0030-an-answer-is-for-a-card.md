# 0030. An answer is for a card

Status: accepted · 2026-08-23

## Context

A card — a permission, a question — is an event the hub derives from the agent's frames, and an
answer is a command the hub writes back down the relay as a frame. The two are not a request and its
response on one connection: the card travels as an event in an append-only log, and the answer
travels as a frame into the agent's input. Nothing structural ties them together.

So a client can answer a card that is not open. Two ways it happens in practice:

- **An invented id.** A client that renders the card from a remembered shape (or a test that knows
  the id the fake uses) can send an answer for `ui1` before any card named `ui1` was raised.
- **A card re-derived after the answer was committed.** Adoption truncates the log to the
  session's checkpoint and re-derives from the raw frames (ADR 0027). A card can therefore land at a
  higher `seq` than an answer already in the log — the answer is in the transcript, the card is
  raised again behind it, and the agent waits for an answer it already has.

Both failed silently. The hub wrote whatever frame it was handed, the agent had no pending request
with that id, and the operator's words went nowhere: no error, no event, nothing in the log to say a
decision had been lost.

Harnesses avoid this because they hold the other half. Pi's extension UI and the Claude SDK keep a
map from request id to resolver in the agent's own process, so an id that is not in the map cannot be
answered — the request never existed as far as the agent is concerned. The hub is not that process:
it stores cards and forwards answers, so the pairing has to be made explicit here or not at all.

## Decision

**The hub answers only cards it has raised and not settled, of the kind the answer settles.** A
`permission` command is refused with `not-found` unless the id is an open permission; an `answer` is
refused unless it is an open question. Desk prompts are tracked and never answerable. Nothing is
written to the relay on a refusal. Every other command is unaffected.

- The set lives in the hub's memory, keyed per session, as a map of id to kind and deadline, and is
  kept current from committed events: a raised event adds its id, a settlement event removes it
  (`packages/hub/src/cards.ts`).
- **The kind matters, not just the id.** One set of ids would accept a `permission` carrying a
  question's or a desk prompt's id, which is the same silent drop in a smaller costume.
- **A card expires when the agent stops waiting for it.** A timed-out permission raises no settlement
  event — the harness simply gives up — so a card carrying `timeoutMs` is live for that long and no
  longer. Without it the hub would keep approving answers for a dialog nobody is holding, and keep
  the session out of the idle sweep for as long as the process runs.
- It is **read back from the log on first use**, per session, when the hub has not seen that session's
  events yet. A restart empties memory while the agent is still blocked on the card it raised before
  the restart, and refusing that answer would be the same loss in the other direction. The query is
  bounded by the number of cards the session has raised, not by its events.
- **A miss is only evidence once the driver has caught up.** Adoption truncates the log to the
  session's checkpoint before re-deriving (ADR 0027), so a card can be missing from the log until the
  driver recovers it, however recently it was raised. Until that session's driver has committed once,
  an unknown id is forwarded rather than refused: a possible silent drop is better than a certain
  loss, and the client sees no error it cannot act on.
- The same set decides whether the idle sweep may stop a session (ADR 0029), so the two readings of
  "waiting on the operator" cannot disagree — including on a card that has expired.

## Consequences

- An answer for a card that is not open is reported as `not-found` — the same code a stale queue
  item gets — so a client can say so instead of no-op'ing. It is a real state to surface: it means
  the transcript and the agent disagreed.
- The hub now has to know card ids at all. That is a small amount of harness knowledge, but it is
  the protocol's own event shapes rather than any harness's naming, and it replaces an in-memory
  count the idle sweep already needed.
- A re-derived card still means the operator sees a card behind an answer they already gave. The
  guard does not prevent that; it makes it answerable, because the card is open and a second answer
  settles it. Preventing it would need the answer and the card to share an identity in the log,
  which the pi frames do not offer.
- A card settled while the hub is down is still open when it comes back: the settlement event is in
  the raw log, so the driver's re-derivation repairs the set on the first commit.
- Desk prompts are tracked in the same set and are not answerable, so a command carrying one's id is
  refused. When a desk prompt becomes answerable, its kind joins the two that are.
- Before a session's first commit the hub cannot tell an invented id from a card it is about to
  recover, so it forwards. That window is small (one commit) and honest, but it means the guard is a
  guarantee about _settled_ knowledge, not about the instant after a restart.
