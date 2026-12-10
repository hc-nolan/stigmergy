# 0031. A desk prompt is closed by the turn that raised it

Status: accepted · 2026-08-24

## Context

A desk prompt is the one card this build cannot answer: a dialog the agent opened on the host's own
screen — an extension's input box, a TUI editor — which only someone at that machine can settle. The
client shows it as reported, not answerable (G6), and the session reads "waiting on you" while it is
open.

Two problems came out of rendering it honestly.

**The settlement had no producer.** The protocol has `desk-prompt-closed`, and nothing emitted it.
Pi's translator raised the card from an unknown `extension_ui_request` method and then had no path
for the answer, so the card stayed open in the transcript for the rest of the session. That is not
cosmetic: the hub's open-card set keeps the session out of the idle sweep (ADR 0030), so one desk
prompt answered on a terminal would have kept that session from ever being stopped.

**The hub cannot learn the choice, and should not pretend to.** When the operator answers on the
host's screen, pi says nothing. There is no frame carrying the verdict — the choice never reaches the
relay. So there is nothing to translate into "resolved with value X", and inventing one would be a
lie in a transcript whose whole purpose is to be the record.

The signal that does exist is the turn. While a desk prompt is open the agent is blocked on it; when
it is answered, the turn resumes and ends normally (`agent_settled`, or the agent exiting).

## Decision

**The translator tracks the ids it raised as desk prompts, and closes them when the turn ends.**

- `TranslateState` carries the open desk ids and the offset the first of them was raised at.
- `agent_settled` — the turn ending — closes every open desk prompt with `desk-prompt-closed` before
  the `idle` status is emitted; the agent exiting closes them too.
- A response arriving for a desk id is reported as `desk-prompt-closed`, never as a resolved
  permission: a `permission-resolved` naming a card that never existed is a lie, and today nothing
  writes one.
- **The checkpoint is pinned while a desk prompt is open**, at the frame that raised it. The ids are
  in no later frame, so a resume from past that point would forget which id was a desk prompt and
  mistranslate its settlement (ADR 0027). The agent is blocked while the dialog is open, so the pin
  costs one frame re-read and nothing else.

## Consequences

- A desk prompt row now closes — and says only that. The turn ending is not the same as the dialog
  being answered: an abort or a crash ends the turn with the dialog unanswered, and the log cannot
  tell the two apart. So the row reads "no longer open — the turn ended", and adds that what was
  chosen there is not part of this record. Claiming a verdict this build never saw is the one thing
  a transcript must not do.
- The idle sweep sees the card go. A session whose only card was a desk prompt becomes eligible for
  a stop as soon as its turn ends, which is what "nothing to lose" should mean.
- A harness whose host-screen dialogs _do_ report a verdict can keep the same event and skip the
  turn-ending fallback; the shape does not change.
- The pin means a resumed session re-reads the frame that raised the dialog. That frame is one
  record, and the dialog was blocking anyway.

## Not decided here

Questions are left out of pi on purpose. Pi has no built-in questionnaire; supporting one means an
extension that speaks the harness's own protocol, and building that against pi alone would fix a
shape before there are two implementations of it (G7). The question card and its previews wait for
the Claude harness, so parity is designed once against two harnesses rather than invented twice.
Pi's `questions` capability stays declared and stays undriven in the client, which is the honest
state: reported, not answerable.
