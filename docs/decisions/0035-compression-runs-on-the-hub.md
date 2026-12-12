# 0035. Compression runs on the hub, and the provider key stays the host's

Status: accepted · 2026-12-12 · M3

## Context

[0034](0034-the-sdk-is-installed-once-per-host.md) left the model path alone: a harness reaches its
provider however its own environment says, and auth is the host's. That is correct, and it is also how
a caching/compressing proxy gets into the picture today — entirely outside the product. An operator who
runs one points the agent at it with an environment variable on the host:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787   # headroom proxy --mode cache --backend anthropic
```

That works, and it has three costs that this record is about.

- **It is per host.** One install, one cache and one configuration on every host a session might run
  on, and nothing in Stigmergy knows any of it is there.
- **The cache is per host.** Compression and caching are most valuable warm, and a cold cache is paid
  for per host and per machine rather than once for the operator.
- **The numbers stop being true.** The vendor's own cost estimate is computed from the usage a proxy
  reports, so a session can show fifteen cents for a two-word turn and no part of Stigmergy can say
  which tokens were served locally and which went upstream. A session's usage is the one thing only
  the party on the model path can report honestly, and today that party is invisible.

The hub is already allowed to put a service on a host's loopback: an agent reaches the hub's **memory
MCP** through `ssh -R` on the same connection the hub uses for `ssh -L` to hostd, and sees
`STIGMERGY_MCP_URL=http://127.0.0.1:<port>/mcp` with a per-session token (architecture, Transport and
identity). A host on a trusted network is reached by `url` instead. Nothing here needs a new hostd
operation, so G5 holds.

## Decision

**One compression service, on the hub, optional and off by default.** The hub supervises a single
proxy for every session it runs, and it is the hub's feature: a capability a client can see, a state
the session header can show, and a failure the hub reports. When it is off, the model path is exactly
what it is today and nothing else changes.

**A host reaches it the way it reaches memory.** The hub adds the base URL the harness's provider
client reads — `ANTHROPIC_BASE_URL` for claude, and whatever names it for a harness that has one — to
the relay's `env`, pointing at a loopback port forwarded with `ssh -R` on the connection to that host,
or at the hub's own address for a `url` host that can already reach it. A local host — hostd as the
hub's detached child — dials the hub directly. The relay spec already carries `env`, so this adds a
value, not an operation.

**The proxy is authenticated by the hub, and the provider key passes through it.** The token in that
URL is the hub's per-session token, minted at spawn like the MCP's, and it authorises the session to
use the proxy. It is not the provider's credential: the host's `Authorization` header arrives inside
the request and leaves unmodified. The hub never mints, stores, logs or requires a provider key, and
the proxy adds no second log of its own.

**A host that cannot be reached is not compressed, and says so.** No tunnel, no proxy: the session
runs direct, and the harness's state reports compression as unavailable for that host rather than
quietly shipping it uncompressed.

**The service is supervised, not vendored.** What the hub runs in this record is an installed program,
probed the way 0034 probes the SDK — a probe that answers for it, a path derived in one module, one
visible sentence when it is missing. Reimplementing compression in the hub, or bundling a Python tool
inside a Node bundle, is not decided here and would be its own record.

**A request is never keyed by session.** The proxy's cache key is a pure function of the request, so a
warm cache is shared across sessions and hosts by construction, and a response can never be served to
a request that differs in a byte.

## What it locks in

- The hub is on the model path when compression is on, and off it entirely when it is off. There is no
  mode where some sessions take a different route without a per-host, per-session record of it.
- Credentials do not move. A provider key stays wherever the host already keeps it; the hub's
  authority over a session is the session token, which it already mints for the MCP.
- The cache and the compression policy are the operator's, once, and not a property of a host.
- Compression being unavailable degrades to today's behaviour, never to a broken session.
- The hub's own environment stops deciding where a session's provider traffic goes. Today a base URL
  set where the hub was started is inherited by hostd and by every session it spawns — an accident of
  process inheritance with no record in the product. After this, an endpoint is per session, declared,
  and visible.
- Because the hub sees both ends, usage can become what actually happened rather than the vendor's
  estimate — which is what the usage-rows ticket (DEV-10) needs to stop guessing.

## Consequences

- A hub that dies, or a proxy that stalls, is now in the path of a running turn. Falling back mid-turn
  is a property to design rather than assume: a session that has started against the proxy either
  gets an honest `host_error` or continues, and the record of which is in the transcript.
- Prompt bodies take one extra hop, host → hub → provider. On a LAN that is nothing; over a slow link
  it is worse than direct, which is one more reason the feature is opt-in per hub.
- The proxy's own behaviour has to be checked before it is wired in: whether it forwards an inbound
  `Authorization` header untouched, whether it passes SSE through without buffering, and what its own
  usage reporting looks like. This record commits to the shape of the arrangement, not to one tool's
  internals.
- It gives the session header something new to be honest about — compression on or off, and which
  endpoint — which pairs with the model-and-effort ticket (DEV-11) and the usage rows above.
