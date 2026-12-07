# 0009. The hostd protocol: messages, versions, raw log and limits

Status: accepted · 2026-12-07

## Context

The hub reaches every host only through hostd's fixed operations, and reaches each session's relay
only through `relay.*`. The architecture fixes what those operations are, that the relay keeps an
append-only raw log read by byte offset, and that the hub supports protocol N and N-1. It leaves
the message shapes, the limits and the id format to the implementation. `@stigmergy-dev/protocol`
types all of it, so the choices are recorded here.

## Decision

- **One protocol, one version number.** `PROTOCOL_VERSION` covers hostd's operations and the relays
  it spawned. A relay speaks the version of the hostd that spawned it for as long as it lives, and
  the hub keeps talking to that hostd. The hub supports N and N-1; anything further apart is
  refused at the handshake, never guessed at.
- **Handshake.** The hub's first message is `hello` with every version it speaks. hostd answers
  `welcome` with the newest version both share and its content hash, or `refused`.
- **Messages.** After the handshake, the hub sends `request {id, op, params}` and `cancel {id}`.
  hostd answers each request with zero or more `stream` items and then exactly one `result` or
  `error`. A streaming request (`relay.read` with `follow`, `fs.watch`) ends when it is cancelled.
  The transport (a WebSocket or a framed stream over the ssh tunnel) is chosen with hostd itself; the
  messages don't depend on it.
- **Raw log.** Each line of `<sessionId>.raw.jsonl` is a record: `{ts, dir: "in" | "out" | "err",
  data}` for a frame in either direction, or `{ts, exit}` once the agent ends. `in` is logged before
  it is written to the agent. Bytes that aren't valid UTF-8 on their own (a terminal's output) are
  base64 with `encoding: "base64"`. A record's `data` is at most `MAX_RECORD_BYTES`. A longer
  frame is split into parts marked `more`, and the reader joins them before translating.
- **Input.** `relay.input` takes one frame, or one part of a frame, of at most `MAX_RECORD_BYTES`.
  The hub sends a longer frame (a prompt with images) as parts marked `more`. The relay logs each
  part as an `in` record when it arrives and writes the joined frame to the agent after the last
  one.
- **Offsets.** `relay.read {after}` serves each record with `offset` (where its line starts) and
  `next` (where the following one starts). The hub stores the `next` of the last record it
  translated as `raw_offset`.
- **Limits.** No message is larger than `MAX_FRAME_BYTES` (1 MiB of JSON), in either direction.
  - Binary payloads go in chunks of at most `MAX_CHUNK_BYTES` (512 KiB before base64). `fs.read`
    reads a file a chunk per call. `companion.install` sends a bundle in ordered chunks, and hostd
    verifies the whole bundle's hash on the last one.
  - A frame's text goes in parts of at most `MAX_RECORD_BYTES` (128 KiB). JSON escaping can grow
    a string up to six times, so a part still fits in one message with its envelope.
- **Session ids.** `<host>:<uuid>`, where the host name is 1–63 characters of letters, digits,
  `.`, `_` and `-`, starting with a letter or digit, and the uuid is a lowercase v4. The host name
  can't contain `:`, so an id always splits at its first colon.
- **Nothing per harness.** Harness names, permission modes and usage-limit providers are open
  strings. `inventory` runs the version probes the hub sends it (each harness's `detect` says what to
  probe), so hostd holds no list of harnesses.

## Consequences

- A reindex reproduces a session's events from its raw log alone, operator input included.
- A change that an N-1 peer could misread bumps `PROTOCOL_VERSION`, and the hub must keep the N-1
  path until no relay speaks it. Additive optional fields don't need a bump.
- Senders own the size limits: the hub splits long input, the relay splits long frames, and hostd
  chunks files and output, so a reader never has to cope with an unbounded message.
- Base64 adds a third to binary payloads. That's acceptable for bundles and files read in chunks.
