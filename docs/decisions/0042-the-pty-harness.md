# 0042. The pty harness: a companion owns the terminal, and its transcript is bytes

Status: accepted · 2026-12-15 · M2 · in part superseded by [0043](0043-the-pty-harness-amended.md)

## Context

M2 wants a session whose harness is a terminal, for the interactive commands an agent harness does
not cover: a login, a REPL, `htop`, a TUI that wants a key at a time. It is the one M2 item that is a
new harness rather than client work, so its shape is decided here before any code. Three questions
have to be settled: whether the pty is a harness at all, how its output becomes events, and whether a
terminal's transcript is bytes or lines. The harness shares only the protocol and the capability list,
like every other one.

What is already in place:

- `packages/harnesses/pty` exists as an empty package. `SpawnRequest.command` and
  `SessionInfo.command` ("the command a terminal session runs") exist and nothing reads them. The
  client commands `input`, `key` and `resize` exist and the hub passes them through ungated.
- The architecture already says a pty "fills the harness slot too … simply a harness with almost no
  capabilities", that "a pty's byte chunks use the same record", and that the client has "a raw
  terminal (xterm.js) for pty sessions". ADR 0009 lets a raw record carry bytes as
  `encoding: "base64"`.
- The relay does **not** fit a terminal as it stands: it spawns the agent on three pipes, splits its
  stdout into lines and appends `\n` to every input frame (`packages/hostd/src/relay/agent.ts`). A
  pipe is not a tty, so a TUI sees no terminal, and nothing on the host can set a window size.
- The companion mechanism is generic (ADR 0032): the hub installs a hash-named bundle with
  `companion.install`, and the relay puts `node <bundle>` in front of the harness's argv.
- v0.1 ran the command under util-linux `script -qefc <command> /dev/null`, which gives it a pty with
  no native module. It resized by finding the pty device through `/proc` and running
  `stty -F <dev> cols … rows …`, which makes the kernel send SIGWINCH to the foreground job. Its
  browser view was xterm.js fed the bytes as they came.

Node has no pty API and no `ioctl`. `node-pty` is a native addon, which a single-file, content-hashed
bundle cannot carry and a fresh host cannot be assumed to build.

## Decision

### 1. The pty is a harness, and a companion owns the terminal

`packages/harnesses/pty` is a harness like pi and claude: a `Harness` with a `spawn` that returns a
`RelaySpec`, a translator and a `command` mapping. Its `RelaySpec` names a **pty companion**, a small
bundle in `pty/src/host/`, and the argv is the command to run (`SpawnRequest.command`, or the host
user's `$SHELL -l` when it is absent).

The companion does what v0.1's adapter did, on the host, under the relay:

- It runs the command under `script -qefc <command> /dev/null` with `TERM=xterm-256color`, at the size
  the spawn asked for.
- It speaks JSON lines to the relay, like every other harness. Out: `{"t":"out","d":"…"}` for
  terminal output, gathered for about 16 ms per frame so a burst is not one frame per byte, and
  `{"t":"size","cols":…,"rows":…}` once the size is applied. In: `{"t":"in","d":"…"}` (bytes for the
  terminal, written as they are, with no newline added) and `{"t":"resize","cols":…,"rows":…}`.
- It applies a resize with `stty -F <dev>`, finding the device through `/proc` as v0.1 did, and
  clamps it to 20–500 columns and 4–300 rows.

The relay still reads and writes lines, so it needs no pty-aware spawn and no host operation is
added. The one change it does need is in § 6.

### 2. The transcript is bytes, carried as events

The translator turns the companion's frames into two new event kinds:

- `{type: "terminal", data: string}`: one chunk of output, in order. The companion decodes with a
  streaming UTF-8 decoder, so a character split across reads is never split across events and
  `data` is text. The few bytes that are not valid UTF-8 become U+FFFD, which is what xterm.js would
  show for them anyway.
- `{type: "terminal-size", cols, rows}`: the grid the output after it was drawn for.

Keystrokes produce no event, because the terminal echoes what it wants shown. The agent's exit is
the session status the hub already has.

**The client replays a terminal from its first event.** A terminal's screen is the result of every
byte before it, so the tail page that a chat opens on would draw half a screen. The terminal pane
reads `events(after: 0)` a page at a time into xterm.js and then follows live. This uses the same
`events` call every client uses, and the event table stays the only transcript. A long-lived shell
replays more each time it is opened. The fix for that is a periodic `terminal-screen` snapshot that
the translator derives with a headless xterm, so it stays a pure function of the raw log and a
reindex produces the same snapshots. It is left for when a real session is slow to open.

### 3. A `terminal` capability decides the view

A new capability, `terminal`, makes the client show the xterm.js pane in place of the chat, before
any output arrives. The client still never checks a harness's name. `input`, `key` and `resize` gate
on `terminal` in `REQUIRED_CAPABILITY`, so a chat harness answers them as "reported, not answerable"
from the hub rather than relying on each harness to refuse.

The pty declares `terminal` and `abort` and nothing else. Its `command`:

- `input` → `{"t":"in","d":text}`
- `key` → the key's escape sequence (Enter, Tab, Esc, arrows, Ctrl-C, Ctrl-D, …), from a table in the
  harness
- `prompt`, `steer` and `followUp` → the text followed by `\r`, so the composer on a phone sends a
  line
- `abort` → `\u0003`
- `resize` → `{"t":"resize",cols,rows}`
- anything else → `unsupported`

### 4. The spawn carries the grid

`SpawnRequest` gains optional `cols` and `rows`, which the client fills from the pane it will draw
in. If the terminal started at a default size and resized when the first client attached, a TUI would
draw twice, the first time wrapped wrongly on a phone. v0.1 avoided this by holding the spawn for up
to 1.5 s waiting for a size. Passing the size in the spawn does the same without the wait.

When several clients have the session open at different sizes, the last `resize` wins, as in v0.1.
The `terminal-size` event tells every pane what the output is drawn for, and a pane smaller than
that scrolls rather than reflowing.

### 5. The rest

- **Memory.** `memoryPrompt` returns nothing, because a terminal has no context to put it in. When an
  agent gets a memory credential in its environment, a terminal does not: it is the operator's own
  shell, and `env` would print the credential.
- **Resume and fork.** Neither: a terminal cannot be resumed. A pty session that exits stays a
  readable transcript.
- **Idle-close.** A shell at its prompt with nobody watching looks idle, and closing it would lose
  it. The idle sweep never closes a session whose harness lacks `resume`. That is a rule about the
  capability, so it covers any later harness that cannot resume either.
- **Tests.** Companion tests run the real `script` over `printf` and `cat`, which are not agents.
  A fake `script` would test nothing. Translator and hub tests use a fake pty companion that echoes,
  as the fake claude companion does. e2e opens a terminal session on the fake host, types into it,
  reloads, and asserts that the screen comes back, at both viewports.

### 6. Keystrokes are not logged

`relay.input` gains `unlogged?: true`. For such a frame the relay appends a stub `in` record carrying
only `ts`, `unlogged: true` and the byte length, writes the frame to the agent, and keeps the bytes
nowhere. The stub records that input happened, and it still counts as activity for the relay's reap
clock.

The pty harness marks every `input`, `key`, `prompt`, `abort` and `resize` frame `unlogged`. The chat
harnesses never set it: their input is translated into events (the prompt echoed as a user message,
a permission answer), so it has to be in the log for a reindex.

A terminal's input produces no event, because the terminal echoes what it wants shown, so nothing a
reindex derives depends on it. Logging it would keep every password typed at an `ssh` or `sudo`
prompt in a file on disk for good, because the raw log is never trimmed. Session recorders draw the
same line: asciinema records input only with `--stdin`, and tlog and sudo's I/O log keep input
logging off by default because of passwords.

This is a hostd protocol change, so `PROTOCOL_VERSION` moves to the next number. The hub supports the
previous one as usual, and does not offer a pty session on a hostd that speaks it, since that hostd
would log every keystroke. `docs/architecture.md` names this as the one exception to "`relay.input`
is logged before it is written to the agent".

## What it locks in

- A terminal's transcript is the byte stream, as text, in events. Anything line-shaped (search,
  memory, the desk) is derived from it later and never stored instead of it.
- Terminal sessions are Linux only: they depend on util-linux `script` and on `/proc` for resizing.
  On any other host `detect` reports the pty as not installed rather than offering a terminal that
  cannot resize. Supporting another system is out of scope.
- A terminal session cannot be reindexed from its input, only from its output. A translator that
  ever wanted keystrokes would have nothing to read.

Rejected:

- **`node-pty`**: a native addon in a single-file, content-hashed bundle, built per host and per
  Node ABI.
- **A raw mode in the relay** (a pty-aware spawn and byte records): it changes the core component
  every session runs through, for one harness, and resizing would still need a new host operation.
- **A transcript of lines**, from a headless emulator on the hub: it loses colour, cursor and the
  alternate screen, so a TUI cannot be redrawn on reattach. Lines can be derived from bytes, but bytes
  cannot be recovered from lines.
- **Base64 `data`**: it is a third larger, unreadable in the database, and buys nothing that xterm.js
  would show.
- **Branching the view on the first `terminal` event**: an empty terminal would open as a chat.
- **Logging keystrokes**: it keeps passwords on disk forever, for a reindex that does not read them.
- **Logging keystrokes only while the terminal has echo off**: the relay would read the terminal's
  mode before each write, which races with the program switching it, and a miss leaks a password.
