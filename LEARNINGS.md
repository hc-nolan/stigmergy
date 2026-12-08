# Learnings

What a session worked out the hard way, so the next one does not have to.

This file is a **rail, not the memory**. It has no provenance, no conditions and no feedback: it cannot
say which session learned something, when it stops being true, or whether it ever worked. The trace
described in [docs/architecture.md](docs/architecture.md#memory) is where findings and procedures
belong, and this file is deleted when that lands. Do not build anything that depends on it growing.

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
