# Learnings

What a session worked out the hard way, so the next one does not have to.

This file is a **rail, not the memory**. A condition written here is prose: nothing reads it, nothing
records which session or commit it came from, and nothing ever tells you whether the advice worked. The
trace described in [docs/architecture.md](docs/architecture.md#memory) is where findings and procedures
belong — with provenance the hub fills in, conditions it can check, and feedback that ranks them — and
this file is deleted when that lands. Do not build anything that depends on it growing.

## What belongs here

Only what passes all three:

1. **Expensive to rediscover** — it took several steps, a dead end or a bisect. A documentation lookup
   does not qualify.
2. **True until a named condition changes** — state the condition. "The tests take 9 seconds" fails
   this; the log can answer that on demand.
3. **Likely to matter beyond the task it came from** — a technique or a trap someone will hit again.

## Format

```
## Title

Conditions: what makes this true (versions, hosts, harness).
```

Then two or three sentences: how it was established, and what to do differently. Link the pull request
or the file it concerns.

No entries yet.

## A translator has two halves, and the tests usually only hold one

Conditions: any harness whose frames are owned by a companion process, where the log holds both
`in` and `out` records (`packages/harnesses/*/src/hub/translate.ts`).

Twice now a claude defect has been invisible to a passing unit test: the exit path was never wired
(#33), and the operator's own prompt was reported as an unbridged record while the transcript showed
no user turn (#34). Both were branches on a direction or a record the fake never emitted in a test,
and both fell out in seconds of driving the app. A pure-function test proves the records it feeds;
it cannot prove the ones nothing feeds. Run the harness end to end — `e2e/claude.spec.ts` plus the
hub's fake-companion spawn test — before believing a translator is complete.

## The e2e suite shares one hub, so a spec may not change the session it opens

Conditions: `e2e/chat.spec.ts`, where every spec attaches to the same seeded session on one hub
started by `scripts/serve-e2e.mjs`, across both viewports at once.

A model switch added to one spec turned the model to one with no thinking levels, and the other
viewport's spec then failed looking for the picker — a failure that reads like a missing control. A
spec here can prove what the page shows and what a control sends; it cannot prove what a switch
does to the session, because the next spec inherits it. Anything that mutates a session belongs in
`packages/hub/test/server.test.ts`, which opens a fresh hub and session per test (#43).
