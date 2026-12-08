# 0021. hostd: one multiplexed connection, no filesystem scoping, and reads of a finished log

Status: accepted · 2026-12-07

## Context

The architecture fixes hostd's operations (§3.2) and what runs where; ADR 0009 fixes the messages,
the limits and the error codes; ADR 0019 fixes the local process and the transport; ADR 0020 fixes
the relay. Three questions were left, and one of them blocks M1's exit check rather than merely
shaping the code.

## Decision

**One connection per hub, multiplexed by request id.** A hub opens one link to one hostd and every
operation, including one `relay.read` follow per live session, is a request on it with its own id and
its own `cancel`. A hub restart is a reconnect and nothing else.

**No filesystem scoping.** `fs.read`, `fs.list`, `fs.watch` and `exec.cwd` accept any absolute path
the hostd user can reach. `inventory.roots` becomes advisory: the directories recipes are expected to
work in and the UI offers as defaults. The reasoning is that `exec` runs shell commands as the user,
so a prefix check on `fs.read` protects nothing that `exec` cannot already reach — it is a check
that looks like a boundary without being one. The boundary is the token and the network the hub sits
on, which `SECURITY.md` states bluntly. The `outside-roots` error code is removed rather than left
as a code nothing can produce. This supersedes ADR 0012's `outside-roots` row: the fake host stops
scoping too, so the fake and the real hostd agree.

**`relay.read` serves a session's log whether or not its relay is alive.** hostd derives the path
from the session id, never from a path a caller supplies; `follow` on a finished log ends at its end;
an id with no log on this host is `not-found`. `relay.list` still lists only live relays.

That last one is the tail, not a repair tool. A relay is detached, so it keeps logging while the hub
is down — but when the agent ends the relay exits, and the hub's `raw_offset` then points into a file
no operation can open. A session that finished while the hub was away would keep a hole in the
transcript forever. Reading a finished log from the same operation closes it, and `reindex` then
re-derives a session's events from that same read.

**The token travels in the handshake.** `hello` gains an optional `token`, hostd requires it, and a
missing or wrong one is `refused` with `unauthorized`. Loopback only, one token per process, written
in the descriptor after listen, mode 0600.

## Consequences

- The hub never learns where a host keeps its files. The only path-shaped thing it can name is a
  session id, and hostd maps that itself.
- The token is a shell credential, not a read credential. That is why the hub's own authentication
  and the network it listens on are the whole boundary, and why `SECURITY.md` says not to expose it.
- `SECURITY.md` loses "a read outside the configured roots" from its in-scope list: with no scoping
  there is no such bug to report. What remains is what was always true — unauthenticated network
  access that becomes a shell.
- Adding `unauthorized` and `truncated` and removing `outside-roots` needs no `PROTOCOL_VERSION`
  bump: no peer one version back can misread them, and an unrecognised error code is still an error.
- Limits a caller sees, recorded here because they are behaviour rather than implementation detail:
  `exec` is argv-only and never a shell, has a default timeout of 120 s, kills its process group on
  timeout, streams output in chunks of at most `MAX_CHUNK_BYTES`, and stops a stream at 4 MiB with
  `truncated: true`. A companion is stored immutable at
  `<data>/stigmergy/companions/<name>-<hash>.mjs`, verified over the joined bytes on the last chunk,
  and a relay runs one as `node <bundle> …`.

Rejected: **a connection per session** (N handshakes and a second thing for the hub to track, for
isolation the request ids already give); **root scoping** (see above — it is theatre while `exec`
exists, and the honest alternative is to say the boundary is authentication and the network);
**a broker between hub and hostd** (a daemon to install on a host that must work with nothing
installed, a correlation layer over queues to get request/cancel with one result, and durable
buffering of a log we deliberately keep in one place); **a new `relay.history` operation** (§3.2 is
closed, and widening what `relay.read` serves adds no reach the hub did not have).
