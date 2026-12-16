# 0043. The pty harness, amended: every frame unlogged, the bytes kept, and a terminal never idle-closed

Status: accepted · 2026-12-16 · M2 · supersedes parts of [0042](0042-the-pty-harness.md)

## Context

A review of ADR 0042 after it was accepted found three places where it was wrong:

- **Two commands would log keystrokes.** § 3 sends `steer` and `followUp` to the terminal the same way
  as `prompt` (the text followed by `\r`), but § 6 lists only `input`, `key`, `prompt`, `abort` and
  `resize` as `unlogged`. A password sent through either would be written in full to the raw log, which
  is never trimmed.
- **The idle-close rule overrode ADR 0029 without saying so.** § 5 says the sweep never closes a
  session whose harness lacks `resume`. ADR 0029 lets the sweep close any idle session, and says that a
  harness with no `resume` starts fresh when it is reopened, with the hub's transcript as its context.
  A chat harness loses little that way. A terminal loses its live state: the shell's working
  directory, a running process, a login. That is a property of a terminal, not of a missing `resume`.
- **Decoding in the companion threw bytes away.** § 2 has the companion decode output as UTF-8 and
  turn invalid bytes into U+FFFD before the relay sees them. ADR 0009 keeps a terminal's non-UTF-8
  bytes as base64 in the raw log, and 0042 itself says the transcript is the byte stream and that
  bytes can be recovered from it. Decoding before the log makes both untrue.

## Decision

The rest of ADR 0042 stands. These three parts replace what it says.

### 1. Every frame the pty harness sends is unlogged

This replaces the list of commands in 0042 § 6. The pty harness marks **every** frame it returns from
`command` as `unlogged`, whatever command produced it, including `steer`, `followUp` and any command
added later. A terminal's input never becomes an event, so no reindex needs it, and a rule with no
list cannot leave anything out. The harness's tests assert it for every command it does not refuse.

### 2. The raw log keeps the terminal's bytes, and the translator decodes them

This replaces the decoding in 0042 § 2. The companion does not decode. Each output frame carries the
bytes it read as base64, `{"t":"out","b":"<base64>"}`, so the raw log holds exactly what the terminal
wrote, as ADR 0009 requires, at about a third more disk.

The translator decodes to text for the `terminal` events. A character split across two frames is
completed from the next one: the translator keeps the incomplete bytes in its state, and holds its
checkpoint at the start of the frame they came from, which is how a message still streaming is
handled today (ADR 0027). Bytes that are not valid UTF-8 become U+FFFD in the event only; the log
still has them, so a better decoder can reindex them later.

### 3. The idle sweep never closes a terminal

This replaces the idle-close rule in 0042 § 5. The sweep never closes a session whose harness has the
`terminal` capability. ADR 0029 is unchanged for every other harness: a chat harness with no `resume`
may still be closed, and starts fresh when it is reopened.

## Consequences

- A terminal's raw log is about a third larger than its output, because the output is base64.
- The pty translator carries state between frames (the incomplete bytes), so its checkpoint does not
  always move to the end of a chunk.
- A terminal session left open runs until it is stopped, the relay's 12-hour reap ends it, or the
  host restarts.

Rejected: **listing the commands to mark unlogged**, which is how two were missed; **raw bytes in the
companion's frames**, because the relay frames by lines and a JSON line cannot carry arbitrary bytes;
**keeping the rule on a missing `resume`**, which would change ADR 0029 for chat harnesses for a reason
only a terminal has.
