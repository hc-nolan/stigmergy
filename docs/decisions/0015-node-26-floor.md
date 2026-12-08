# 0015. Node: the floor moves to 26

Status: accepted · 2026-12-08 · supersedes [0006](0006-node-version.md)

## Context

[0006](0006-node-version.md) set the floor at Node 24 and supported both 24 and 26, on the argument
that a floor low enough to be boring leaves hosts alone. Two things have moved since.

The type definitions track the runtime they describe, and `@types/node` 26 is the current line. With
types from 26 and a floor of 24, the checker accepts calls a host may not have, and the only signal is
whether a test happens to cover that call — a guarantee that reads stronger than it is.

Node 26 has been LTS since October. Nothing in the repo needs 24, and the floor is a one-line change
today: nothing beyond the protocol and testing packages exists yet. After a release, the same change
means upgrading hosts.

## Decision

- The floor is Node 26. `engines.node` is `>=26` and `.nvmrc` is `26`, so development runs on the
  floor and catches use of anything newer.
- CI runs the checks on the floor, which is now the only supported line. Another LTS line joins the
  matrix when it arrives, and every line in the matrix has to pass.
- `@types/node` tracks the floor rather than the newest line: types describing 26 are what a session
  on 26 can actually run.

## Consequences

- A host on Node 24 or older cannot run hostd until it upgrades. ssh and Node 26 is the whole host
  requirement, so it is one upgrade per machine, and the recipes make it visible.
- Code can use what Node 26 ships, including native type stripping, `node:sqlite` and
  `import.meta.dirname`. Nothing is tested below the floor, so a regression specific to an older line
  is out of scope by definition rather than missed.
- Raising the floor again is a breaking change for hosts and belongs in the changelog.
