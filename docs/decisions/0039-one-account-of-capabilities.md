# 0039. One account of which capability has a control

Status: accepted · 2026-12-14

## Context

`@stigmergy-dev/protocol` lists fourteen capabilities. Each control the client renders was gated on
the capability the session reported — `abort`, `steer`, `models`, `thinkingLevels` — which is what
G9 asks for and needed no change when a second harness declared the same thing.

What was not accounted for was the other half: the header line naming what the agent offers and
this build cannot drive. It was a hand-kept array in `+page.svelte` (`UNDRIVEN`), filtered against
the session. It went stale twice in one milestone: adding the model and effort pickers meant
deleting two names from it in the same commit, and nothing failed if somebody forgot — a session
would have shown a picker and a line saying there was no control for models.

There was also no answer for a capability the client had never heard of. The array only knew names
somebody had typed into it, so a hub on a newer protocol reporting one made it vanish.

## Decision

- **`packages/web/src/lib/controls.ts` holds the account.** `CONTROLS` lists each capability this
  build drives and, as a comment for a reader checking the table, the file its control is in.
- **Every control asks `drives`.** `drives(declared, capability)` is true when the capability is in
  `CONTROLS` and the harness declared it, and it is what the composer's send now, the queue's send
  now, both of `Options.svelte`'s pickers, the new-session sheet's model list and the header's abort
  button ask. The table is load-bearing rather than a second record of what the markup does: a
  capability missing from it renders no control, so the two cannot disagree.
- **The reported line is derived, never listed.** `undriven(declared)` is the declared capabilities
  minus the driven ones: the protocol's names in the protocol's order, so the line reads the same
  whatever order a harness listed them in, then any name the protocol does not know, sorted.
  `Reported.svelte` renders the line, or nothing when it is empty.
- **A capability nobody registered reports itself.** The functions take `readonly string[]`, not
  `Capability[]`: a name from a newer protocol is news, not noise, and the client says so instead of
  dropping it.
- **The accounting is a test, not a comment.** `packages/web/test/controls.test.ts` pins the set of
  capabilities this build has no control for, so gaining or losing a control, or a new entry in the
  protocol's list, fails until it is decided. `reported.test.ts` mounts the line and asserts in both
  directions: an undriven capability is named, a driven one is not.
- **Two declared capabilities are reported even though the ability is not missing.** Nothing in the
  client sends `followUp` or `resume`: a message typed mid-turn is the hub's queue, which drains as
  a plain `prompt` (ADR 0029), and a resume is the hub's own behaviour on reopen. So the line names
  them — there is no control — while the operator loses nothing and the composer below says where
  the words go.

## Consequences

- Adding a capability to a harness needs no client change: it shows its control, or the line saying
  this build has none. Adding one to the protocol's list fails `controls.test.ts` until the client
  decides which it is.
- The registry asserts nothing about markup: a control can be deleted while its entry stays, and
  then `drives` is true for something no longer rendered. Mounted component tests are what would
  catch that, and three of the six have one (composer and queue for `steer`, options and the sheet
  for `models`, options for `thinkingLevels`); `abort`, `permissions` and `questions` have none
  yet, so a deleted button or card there fails nothing.
- `CONTROLS` names files, so a moved or renamed control is a stale comment. That is deliberate: the
  alternative is a table of component handles, which couples the account to rendering.
