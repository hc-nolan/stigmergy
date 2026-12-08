# 0006. Node: 24 and later LTS lines

Status: accepted · 2026-12-07 · superseded by [0015](0015-node-26-floor.md)

## Context

The hub and hostd run on the user's own machines, some of which update slowly. hostd needs nothing on a host
but Node. We want a modern baseline (type stripping, `node:sqlite`) without
chasing every release.

## Decision

- The floor is Node 24. `engines.node` is `>=24`, and `.nvmrc` is 24, so development runs on the
  floor and catches use of newer APIs.
- Support every LTS line from the floor up that is still maintained upstream. Today that is 24 and 26.
- CI runs the checks on every supported line.
- When the floor reaches end of life upstream (24: April 2028), raise it in a new record.

## Consequences

- Code can use what Node 24 ships, including native TypeScript type stripping and `node:sqlite`.
- Hosts on Node 22 or older can't run hostd until they upgrade.
- Raising the floor is a breaking change for hosts, listed in the changelog.
