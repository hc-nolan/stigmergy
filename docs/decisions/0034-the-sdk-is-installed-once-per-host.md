# 0034. The Agent SDK is installed once per host, and the probe answers for it

Status: accepted · 2026-12-11 · M2, slice 3

## Context

[0032](0032-the-claude-companion-owns-the-query.md) gave the claude harness a companion and said what
it needs on the host: **the Agent SDK, not the CLI** — the SDK runs its own vendored CLI, so a host
with `claude` and no SDK cannot run a session, and one with the SDK and no `claude` can. It deferred
the detection ("the probe belongs with the recipe that installs the SDK") and had the companion report
a missing SDK as one `host_error` frame. That is what ships, and on a machine with the CLI and no SDK
it is what you see: the harness list offers claude, because the probe asks `claude --version`, and
every session ends in one line naming a package the operator has no recipe to install.

Two facts make the current arrangement unable to work even once the SDK is installed:

- **The companion resolves from where it lives.** The bundle is installed at
  `<XDG_STATE_HOME>/stigmergy/companions/claude-<hash>.mjs`, and the SDK is imported by bare specifier
  from there, so node looks in `…/companions/node_modules`, then `…/stigmergy/node_modules`, then
  `~/.local/state/node_modules`, and on up. An SDK installed anywhere a person would put it — a global
  prefix, `XDG_DATA_HOME`, a project — is not on that path.
- **The probe answers for the wrong dependency.** `CLAUDE_PROBE` is `["claude", "--version"]`, which
  is the one thing 0032 says a session does not need.

What hostd offers is fixed and enough: `inventory` runs one `Probe` — a `string[]` argv — per harness
on the host, and `RelaySpec` carries `argv`, `cwd` and `env`. The hub does not choose a host's
environment, and no new operation is wanted (G5).

## Decision

**One SDK per host, at a path both halves compute the same way.** The SDK lives in
`$XDG_DATA_HOME/stigmergy/harnesses/claude/sdk` (`~/.local/share/stigmergy/harnesses/claude/sdk` by
default), installed by a recipe:

```sh
npm install --prefix "${XDG_DATA_HOME:-$HOME/.local/share}/stigmergy/harnesses/claude/sdk" \
  @anthropic-ai/claude-agent-sdk
```

The path is derived in `packages/harnesses/claude/src/shared/`, imported by the hub half and the
companion, so the argv the hub probes with and the directory the companion resolves from cannot drift.
The install path is data, not runtime state: it outlives hub and companion upgrades and is shared by
every companion hash.

**The probe is the SDK's, evaluated on the host.** `detect()` reports installed from an argv-only probe
that computes the same path from the host's own environment, resolves the package there, prints its
version, and exits non-zero when it cannot. Nothing is passed in from the hub, so the probe is right for
a remote host as well as the local one. `claude --version` stops being the probe; the CLI is not what a
session needs, and the `version` a client shows becomes the SDK's.

**Resolution is explicit, and the workspace case stays.** The companion resolves
`createRequire(<base>/noop.cjs)("@anthropic-ai/claude-agent-sdk")` first, then falls back to the bare
`import()` it does today — which is what a checkout with the SDK in its own `node_modules` uses. A
failure names both places it looked, and the existing `host_error` remains the last word: if the probe
passed and the import still fails, the operator gets one visible sentence.

**Auth is the host's, and never the hub's.** The SDK reads `ANTHROPIC_API_KEY` from the relay's
environment — which is hostd's — or the CLI's own stored login. A key never goes on a command line
(the rule 0032 already set for the MCP config) and the hub never holds one.

## What it locks in

- A claude session's host requirement is one thing: an SDK that resolves. The harness list's
  `installed` for claude means exactly that, and the version shown is the SDK's.
- The recipe is the only thing that writes to that path. The hub installs companions because they are
  bytes it hashes and ships; running a package manager on a host is a different authority and stays
  outside the hub.
- An SDK upgrade touches no installed bundle, and a companion upgrade reinstalls nothing: the two
  versions move independently, which is the point of 0032 §1.
- The e2e stops leaning on the CLI. A test that drives a fake claude overrides `detect()` beside the
  fake bundle, and `packages/testing/bin/claude` goes back to refusing everything, `--version`
  included.

## Consequences

- A fresh machine needs one command for claude to work, and the CLI only if the operator wants
  `claude` itself. `docs/harnesses/claude.md` carries it until M3.3's recipe runner takes it over at
  the same path.
- The probe is another process at hub start, which is the pattern the inventory already uses: one
  argv per harness, run on the host.
- A half-removed install — a deleted `node_modules`, a version whose entry point will not load — is
  caught by the import at spawn, not by the probe, and shows up as the `host_error`.
- Nothing here decides the SDK's vendored CLI version, MCP config wiring or model defaults; the
  package carries its own CLI and the rest is 0032's.

Rejected: **keeping `claude --version` as the probe** (it answers the wrong question, and it is why
claude is offered where it cannot run); **an environment variable set in hostd's unit** (a second
place to keep right, and one the hub does not control on a host it does not own); **asking
`npm root -g` at spawn time** (a package manager inside a spawn path, per session); **installing the
SDK beside each companion version** and **bundling it** — both already rejected in 0032 §1, for the
same reasons they are rejected now.
