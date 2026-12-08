# 0011. Content hashes are SHA-384, written `sha384-<hex>`

Status: accepted · 2026-12-07 · supersedes the hash in [0003](0003-bundler.md)

## Context

A hostd or companion bundle's version is the hash of its bytes ([0003](0003-bundler.md)), and
hostd checks a companion bundle against its hash before storing it ([0009](0009-hostd-protocol.md)).
The hub and hostd must agree on the algorithm and how a hash is written. 0003 named a truncated
SHA-256 for file names; nothing named the format the protocol carries.

Current guidance on moving to post-quantum cryptography is aimed at public-key algorithms. For
hashing, the NSA's CNSA 2.0 suite keeps SHA-2 at SHA-384 or SHA-512. A quantum computer speeds up
attacks on a hash only generically, so SHA-256 stays sound for this use, but SHA-384 costs nothing
here and leaves no question open.

## Decision

- A content hash is SHA-384 of the bytes, written `sha384-` followed by the 96 lowercase hex
  digits, untruncated: `contentHash()` and `isContentHash()` in `@stigmergy-dev/protocol`, on
  Web Crypto, so the protocol package stays browser-safe.
- The algorithm is part of the value. Moving to another one is a new prefix that a peer which
  doesn't know it refuses, not a guess.
- The same string names bundle files (`hostd-<hash>.mjs`) and units (`stigmergy-hostd@<hash>`).
  Hex has no `/` or `+`, so it is safe in both.

## Consequences

- Hashes are long: 103 characters. File and unit names stay well under their limits.
- The hash is an identity and an integrity check on a channel the hub already authenticates. It is
  not a signature. Signed releases and the ssh key exchange are separate decisions.
