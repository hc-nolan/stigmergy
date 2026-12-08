# 0012. Test fakes: harnesses, an in-process hostd, and isolation

Status: accepted · 2026-12-07

## Context

Everything that drives an agent needs tests that never touch a real one: a test that spawns the
real agent passes where it is installed and fails where it isn't. The hub's tests also need a
hostd before the real one exists, and its transport isn't chosen yet ([0009](0009-hostd-protocol.md)).
Tests that share a state directory or leak detached processes break each other. A relay ignores
SIGTERM while its agent lives, so a teardown that only sends SIGTERM leaks it.

## Decision

`@stigmergy-dev/testing` holds the fakes.

- **Fake harnesses are executables** in `packages/testing/bin`: `pi` (a stand-in for
  `pi --mode rpc`) and `claude-host` (a stand-in for the claude companion, not the `claude` CLI
  under it, since the companion's output is what the raw log holds). Each emits the frames its
  harness emits and is scripted per test with a JSON script: rules that match an input frame and
  emit frames, raw bytes, stderr, delays, an exit or a signal. A `claude` in the same directory
  refuses to run, so nothing reaches the real CLI by accident. Only these two folders know a
  harness.
- **The fake hostd has no transport.** `FakeHost.connect()` returns the hub's end of an
  in-process connection that carries JSON text and checks every message against
  `MAX_FRAME_BYTES`. A transport later moves the same text. Relays, raw logs and companions
  belong to the `FakeHost`, so a test can drop the connection and connect again, as a restarted
  hub does.
- **Its relays are in-process**: a child process per session with a real append-only raw log,
  read back from disk by byte offset. They don't detach, write descriptors or reap; that is the
  real relay's work (M1).
- **Isolation** gives a test a private directory holding its HOME and XDG dirs, and an
  environment with the fakes first on `PATH` and any `STIGMERGY_*` or `FAKE_*` variable
  removed. The environment is returned, never written to `process.env`. Cleanup SIGKILLs every
  process whose environment carries the isolation's marker (`STIGMERGY_TEST_ID`, read from
  `/proc`), so it reaches detached grandchildren that ignore SIGTERM. Where there is no `/proc`
  it falls back to pids the fakes register.

Where the protocol leaves a choice to hostd, the fake answers as follows, for M1's hostd to keep
or change:

| Case                                                     | Answer                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------ |
| `relay.spawn` with a `companion`                         | runs `node <bundle> ...argv`: argv are its arguments         |
| `relay.spawn` with an `env`                              | merged over hostd's own environment                          |
| `relay.spawn` for an id that has a relay or a raw log    | `bad-params`                                                 |
| `relay.spawn` or `exec` of a command that doesn't exist  | `not-found`, and nothing is logged                           |
| `relay.input` after the agent ended                      | `not-found`                                                  |
| `relay.input` frames                                     | written to the agent with a `\n` after the joined frame      |
| `relay.read` with an `after` that doesn't start a record | `bad-params`                                                 |
| `relay.read` with `follow` after the agent ended         | streams until cancelled, like any follow                     |
| A frame from the agent                                   | one line of stdout or stderr, without its `\n`               |
| `relay.list`                                             | every relay this hostd ran, ended ones with `exit`           |
| `fs.*` outside the roots, or a symlink out of them       | `outside-roots`, checked before whether the path exists      |
| `fs.read` with a `length` over `MAX_CHUNK_BYTES`         | clamped to `MAX_CHUNK_BYTES`                                 |
| `exec` output                                            | streamed as it comes, in parts of at most `MAX_RECORD_BYTES` |
| `exec` with no `cwd`                                     | hostd's HOME                                                 |
| `companion.install` chunk out of order                   | `bad-params`, and the upload starts again from 0             |
| A request id already in flight                           | `error` with that id, `bad-params`                           |

## Consequences

- No test needs pi, claude or an API key, and the e2e container needs none either.
- A raw log the fake writes is a real one, so translators and reindex can be tested against it.
- A relay splitting by lines means a pty's raw bytes are not faked yet. The pty harness adds
  that when it needs it.
- The fakes copy each harness's protocol as it was when ported. When a harness changes its
  protocol, its fake changes with it.
