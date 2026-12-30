# Decisions

Short records of choices that shape the code. Each one says what was decided, why, and what it costs.
A decision changes through a new record that supersedes the old one, not by editing it.

| #                                                          | Decision                                                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [0001](0001-license.md)                                    | License: Apache-2.0                                                                          |
| [0002](0002-npm-scope.md)                                  | npm scope `@stigmergy-dev`, published as `@stigmergy-dev/cli`                                |
| [0003](0003-bundler.md)                                    | tsdown for single-file bundles; the file's hash is its version                               |
| [0004](0004-test-runner.md)                                | Vitest for unit and component tests, Playwright for e2e                                      |
| [0005](0005-lint-format.md)                                | Biome for lint and format, svelte-check for Svelte                                           |
| [0006](0006-node-version.md)                               | Node: 24 and later LTS lines                                                                 |
| [0007](0007-typescript-version.md)                         | TypeScript pinned to 6.0                                                                     |
| [0008](0008-web-build.md)                                  | Web: SvelteKit with adapter-static, as a client-only SPA                                     |
| [0009](0009-hostd-protocol.md)                             | The hostd protocol: messages, versions, raw log and limits                                   |
| [0010](0010-client-protocol.md)                            | The hub ↔ client protocol: requests, replies and following                                   |
| [0011](0011-content-hash.md)                               | Content hashes are SHA-384, written `sha384-<hex>`                                           |
| [0012](0012-test-fakes.md)                                 | Test fakes: harnesses, an in-process hostd, and isolation                                    |
| [0013](0013-ci-guards.md)                                  | CI guards: GitHub secret scanning, a literal denylist                                        |
| [0014](0014-e2e-playwright.md)                             | E2E in a Playwright container, as a user with no config                                      |
| [0015](0015-node-26-floor.md)                              | Node: the floor moves to 26                                                                  |
| [0016](0016-typescript-7.md)                               | TypeScript 7                                                                                 |
| [0017](0017-delta-retention.md)                            | A finished turn's deltas are deleted when its message is coalesced                           |
| [0018](0018-sqlite-binding.md)                             | The hub's event log uses `node:sqlite`                                                       |
| [0019](0019-hostd-local-run.md)                            | On the operator's machine, hostd is the hub's detached child                                 |
| [0020](0020-relay.md)                                      | The relay: one detached process per session, in hostd's bundle                               |
| [0021](0021-hostd.md)                                      | hostd: one connection, no filesystem scoping, finished logs are read                         |
| [0022](0022-seq-is-a-cursor.md)                            | `seq` is a cursor, not a count: coalescing leaves gaps                                       |
| [0023](0023-pi-translator.md)                              | The pi translator: raw frames into events                                                    |
| [0024](0024-coalesce-per-message.md)                       | The pi translator's boundaries are the ones pi names                                         |
| [0025](0025-driver-adoption.md)                            | The hub's driver and adoption: translating a relay into the event log                        |
| [0026](0026-hub-program-and-spawn.md)                      | The hub is a program, and the client can spawn a session                                     |
| [0027](0027-a-checkpoint-is-a-pair.md)                     | A checkpoint is a pair: the raw offset and the last `seq`                                    |
| [0028](0028-pi-bridge-waits.md)                            | The pi bridge waits for the cut-over, and is a spawn mode                                    |
| [0029](0029-the-queue-and-the-idle-clock.md)               | The queue, unread and idle-close are the hub's live state                                    |
| [0030](0030-an-answer-is-for-a-card.md)                    | An answer is for a card the hub raised, or it is refused                                     |
| [0031](0031-a-desk-prompt-ends-with-its-turn.md)           | A desk prompt is closed by the turn that raised it                                           |
| [0032](0032-the-claude-companion-owns-the-query.md)        | The claude companion owns the SDK query                                                      |
| [0033](0033-a-bundle-keeps-its-build-name.md)              | A bundle keeps its build name; the hash is taken when the hub ships it                       |
| [0034](0034-the-sdk-is-installed-once-per-host.md)         | The Agent SDK is installed once per host, and the probe answers for it                       |
| [0035](0035-compression-runs-on-the-hub.md)                | Compression runs on the hub, and the provider key stays the host's                           |
| [0036](0036-pis-questions-wait-for-the-extension.md)       | Pi's `questions` waits for the extension channel                                             |
| [0037](0037-a-usage-row-is-priced-by-its-turn.md)          | A usage row is priced by its own turn, and called an estimate                                |
| [0038](0038-the-model-and-its-levels.md)                   | The model and its levels are live state, asked of the agent                                  |
| [0039](0039-one-account-of-capabilities.md)                | One account of which capability has a control, and what reports itself                       |
| [0040](0040-tabs-park-the-session-view.md)                 | Tabs keep the session view mounted, and only the tab in front is followed                    |
| [0041](0041-the-session-cost-lives-in-the-details-rail.md) | The session's running cost lives in the details rail, not on each usage row                  |
| [0042](0042-the-pty-harness.md)                            | The pty harness: a companion owns the terminal, and its transcript is bytes                  |
| [0043](0043-the-pty-harness-amended.md)                    | The pty harness, amended: every frame unlogged, the bytes kept, a terminal never idle-closed |
| [0044](0044-sign-in-through-an-oidc-provider.md)           | Sign-in through an OIDC provider, and no token over HTTP once it is on                       |
| [0045](0045-ssh-host-verification.md)                      | ssh reaches hostd with a verified host key and a hybrid key exchange                         |
| [0046](0046-signed-release-tags.md)                        | Releases are signed annotated tags, and a deploy verifies the tag it pins                    |
| [0047](0047-session-usage-totals-from-the-log.md)          | Session usage totals come from the log, folded by the hub                                    |
| [0048](0048-closing-a-session-from-the-client.md)          | Closing a session from the client stops its agent                                            |
| [0049](0049-deleting-a-session.md)                         | Deleting a session removes its row, transcript, queue and host raw log                       |

New records copy this shape:

```md
# NNNN. Title

Status: accepted · YYYY-MM-DD

## Context

## Decision

## Consequences
```
