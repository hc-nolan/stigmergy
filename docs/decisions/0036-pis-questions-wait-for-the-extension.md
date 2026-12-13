# 0036. Pi gets its `questions` capability back with the extension channel, not before

Status: accepted · 2026-12-12 · supersedes the last paragraph of
[0031](0031-a-desk-prompt-ends-with-its-turn.md)

## Context

[0031](0031-a-desk-prompt-ends-with-its-turn.md) left questions out of pi on purpose — pi has no
built-in questionnaire, so answering one means an extension speaking the harness's own protocol —
and closed with a holding state: "Pi's `questions` capability stays declared and stays undriven in
the client, which is the honest state: reported, not answerable."

Both halves of that have since stopped being true.

The card exists. Claude reaches a questionnaire through the SDK's own permission callback
([0032](0032-the-claude-companion-owns-the-query.md)), so `AskUserQuestion` arrives as a `question`
event and the client now draws a card beside the permission card: options as buttons, a typed row
per question, one answer per question, and the answer travels as the `answer` command
([0030](0030-an-answer-is-for-a-card.md) refuses one for a card that is not open). A client that
kept listing `questions` under "no control for these, reported, not answerable" would be reporting
a control it has.

And pi's declaration names nothing. `questions` is in `PI_CAPABILITIES`, but nothing in this build
carries it: pi's translator never emits a `question` event, and its `command()` answers `answer`
with `unsupported`. The v0.1 console did have a pi questionnaire — the bridge extension publishing
its own, dialled by `src/pi-asks.ts` — but that channel is not in v0.2 yet, and a capability that
describes a channel nobody has ported is a client being told about a control that cannot work.

## Decision

- **A capability names what carries it** — a `Query` method, a message field, a callback, or an
  extension the harness dials ([0032](0032-the-claude-companion-owns-the-query.md)). It is about the
  channel, not about the harness's nature: pi's questionnaire exists and v0.1 drove it, so this is
  not a record saying pi cannot ask.
- **Pi drops `questions` until that channel is ported.** Nothing in v0.2 dials the extension: no
  translator turns its frames into a `question` event, and `answer` has no route to it. The capability
  comes back in the change that ports the channel, and is re-declared there rather than decided again
  here.
- **The client draws the card from the event, not from the capability.** A `question` event renders
  a card wherever it comes from; `questions` no longer appears in the client's "reported, not
  answerable" list, because the list is for capabilities whose control this build cannot draw.
- **The capability still gates the command.** The hub refuses an `answer` for a harness without it
  (`REQUIRED_CAPABILITY`), so a client that shows a card for a session whose harness does not carry
  the channel gets a refusal rather than a frame into nothing.

## Consequences

- A pi-backed session cannot ask a question in v0.2, and now says so by omission rather than by a
  promise it cannot keep. Porting the extension channel is its own work, and when it lands the change
  is a capability, a translator branch and a command path.
- The card, the event, the hub's card set and the client's fold stay as they are when that happens.
- The refusal a client sees for an `answer` its harness cannot carry is an `error` reply, shown as
  the page's problem line, not as a `question-result` in the transcript. No harness emits
  `question-result` today; the client folds it anyway, so a future one draws correctly.
