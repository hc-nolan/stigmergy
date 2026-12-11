# 0033. A bundle keeps its build name; the hash is taken when the hub ships it

Status: accepted · 2026-12-11 · supersedes the rename step of [0003](0003-bundler.md)

## Context

[0003](0003-bundler.md) decided that a post-build step renames each bundle to `<name>-<hash>.mjs`, and
that this hash is the version the hub compares. Two decisions since then moved where the comparison
happens: [0011](0011-content-hash.md) fixed the hash itself (SHA-384 over the bytes, written
`sha384-<hex>`), and [0032](0032-the-claude-companion-owns-the-query.md) gave the hub the install —
it hashes the file it ships, `companion.install`s it in chunks, and names `{name, hash}` on the spawn.

Once the hub hashes the bytes it sends, the hash in a build's own file name is a claim the hub cannot
use: it would still have to hash the file to trust the name, and a stale `dist/` from an earlier
checkout would name a version nobody shipped. A name that must be verified is worse than no name.

## Decision

- A build writes one file at a stable path, `<package>/dist/<name>.mjs`, with no hash in it.
- A bundle's version is the hash the hub computes from the bytes it is about to ship, at install time.
  The name the bytes are stored under on the host is still `<name>-<hash>.mjs` (hostd's
  `companion.install`), which is where 0003's naming rule now lives.
- A rebuild is a new hash and therefore a new installation; nothing is overwritten under a session
  that is already running one (G7).

## Consequences

- What `pnpm build:companions` leaves behind is not self-describing, and does not need to be: it is
  input to an install, not an artifact anyone versions.
- 0003's substance is unchanged — one file with its dependencies bundled, and a version that cannot
  drift from its content. Only the file name it lands under moved.
- hostd and the hub follow the same rule when their bundles land; they report their version by
  hashing their own bytes at startup, as 0003 says.
