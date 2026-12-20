// The hostd protocol: the hub's only way into a host. hostd's operations are fixed; a harness,
// forge, tracker or recipe builds on them and never adds one. See docs/decisions/0009.

import type { ContentHash } from "./hash.ts";
import type { SessionId } from "./session-id.ts";

/**
 * The largest message either side sends, in bytes of its JSON text. Senders cap and chunk below
 * it; readers accept up to it. Anything that can grow without bound is split by its sender, in
 * both directions: a frame to or from the agent, a file, a companion bundle, exec output.
 */
export const MAX_FRAME_BYTES = 1024 * 1024;

/**
 * The largest binary payload one message carries (`fs.read`, `companion.install`), in bytes
 * before base64. Base64 grows it by a third; the rest of `MAX_FRAME_BYTES` is the envelope.
 */
export const MAX_CHUNK_BYTES = 512 * 1024;

/**
 * The largest `data` of one raw record, and of one `relay.input` part, in UTF-8 bytes of the
 * string. JSON escaping can grow a string up to six times (`\u0000`), and a record still has to
 * fit in one message with its envelope, so this is well under a sixth of `MAX_FRAME_BYTES`. A
 * longer frame goes as parts marked `more`.
 */
export const MAX_RECORD_BYTES = 128 * 1024;

/**
 * Split bytes into chunks of at most `max`, in order. Empty input is one empty chunk. Each chunk
 * is a plain `Uint8Array` copy, so the caller may reuse the source buffer while the chunks are
 * still being sent. (A subclass's own `slice` may return a view, as Node's `Buffer` does, so this
 * never calls it.)
 */
export function chunkBytes(bytes: Uint8Array, max: number = MAX_CHUNK_BYTES): Uint8Array[] {
  if (!Number.isInteger(max) || max <= 0) throw new RangeError(`bad chunk size: ${max}`);
  if (bytes.length === 0) return [new Uint8Array(0)];
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < bytes.length; start += max) {
    chunks.push(new Uint8Array(bytes.subarray(start, start + max)));
  }
  return chunks;
}

// The raw log -------------------------------------------------------------------------------

/**
 * One line of a relay's append-only raw log, `<sessionId>.raw.jsonl`. It holds every frame in both
 * directions, so translation is a pure function of the log and a reindex reproduces the events:
 * `in` is what was written to the agent (logged before it is written), `out` and `err` are what
 * the agent wrote. The relay appends one `exit` record when the agent ends.
 */
export type RawRecord =
  | {
      /** Epoch ms. */
      ts: number;
      dir: "in" | "out" | "err";
      /** One frame (a JSON line for most harnesses), or a chunk of a terminal's bytes. */
      data: string;
      /** `data` is base64 (bytes that are not valid UTF-8 on their own). Absent: UTF-8 text. */
      encoding?: "base64";
      /**
       * The frame was longer than `MAX_RECORD_BYTES`: it continues in the next record of the same
       * `dir`. Each part's `data` stands alone: a base64 part is decoded on its own, and the reader
       * joins the decoded bytes, never the base64 text, before translating. The parts of one
       * frame share an encoding.
       */
      more?: true;
      /**
       * The frame was sent `unlogged`: it reached the agent, and this record keeps only that it
       * happened and its length. `data` is empty. A terminal's keystrokes come this way, because
       * nothing is translated from them and they can hold a password.
       */
      unlogged?: true;
      /** With `unlogged`: how many bytes the frame (or this part of it) had. */
      bytes?: number;
    }
  | { ts: number; exit: { code: number | null; signal: string | null } };

export function isRawExit(record: RawRecord): record is Extract<RawRecord, { exit: unknown }> {
  return "exit" in record;
}

/**
 * A record as `relay.read` serves it. `offset` is the byte position in the raw log where its line
 * starts; `next` is where the following line starts. The hub stores `next` of the last record it
 * translated as the session's `raw_offset` and resumes with `relay.read {after: raw_offset}`.
 */
export interface RawChunk {
  offset: number;
  next: number;
  record: RawRecord;
}

// Operation shapes --------------------------------------------------------------------------

/** What a harness asks hostd to run for a session. */
export interface RelaySpec {
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  /** A companion the relay runs instead of the agent directly, installed earlier by hash. */
  companion?: { name: string; hash: ContentHash };
}

/** A relay as hostd reports it, read from the descriptor the relay writes beside its log. */
export interface RelayInfo {
  sessionId: SessionId;
  /** The protocol version of the hostd that spawned it, which it speaks until it ends. */
  protocolVersion: number;
  /** The content hash of the hostd that spawned it. */
  hostdHash: ContentHash;
  /** The relay's own pid. */
  pid: number;
  /** The agent process, while it lives. */
  agentPid?: number;
  /** Epoch ms. */
  startedAt: number;
  /** Bytes in the raw log so far: the offset a reader at the end would pass. */
  rawBytes: number;
  /** Set once the agent has ended. */
  exit?: { code: number | null; signal: string | null };
}

export interface FsEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size?: number;
  /** Epoch ms. */
  mtime?: number;
}

export interface FsChange {
  path: string;
  kind: "change" | "rename";
}

export type ExecOutput = { stream: "stdout" | "stderr"; data: string; encoding?: "base64" };

export interface ExecExit {
  code: number | null;
  signal: string | null;
  /** The run hit `timeoutMs` and was killed. */
  timedOut?: boolean;
  /** The run wrote more than hostd streams; the rest was dropped and the process killed. */
  truncated?: true;
}

/** A probe: a command whose first line of stdout is a version. `null` in the answer: not found. */
export type Probe = string[];

export interface Inventory {
  os: string;
  arch: string;
  /** hostd's own content hash. */
  hostdHash: ContentHash;
  protocolVersion: number;
  /** Version per probe the hub sent. hostd knows no harness by name. */
  harnesses: Record<string, string | null>;
  /** Version per tool probe the hub sent, plus `node`, which hostd always reports. */
  tools: Record<string, string | null>;
  /**
   * Where recipes are expected to work and the UI offers by default. Advisory: `fs.*` and `exec`
   * are not scoped to these, because a host with `exec` is a shell by design (ADR 0021).
   */
  roots: string[];
}

/**
 * Every hostd operation: its params, its result, and the items it streams before the result.
 * `relay.read` with `follow`, and `fs.watch`, stream until cancelled; their result comes then.
 */
export interface HostdOps {
  "relay.spawn": { params: { sessionId: SessionId } & RelaySpec; result: RelayInfo };
  "relay.list": { params: Record<string, never>; result: RelayInfo[] };
  "relay.stop": { params: { sessionId: SessionId }; result: { stopped: boolean } };
  /**
   * Delete everything hostd keeps for a session: its raw log and relay log, and any stale
   * descriptor or socket. A live relay is refused so nothing appends to an unlinked file; already
   * missing files are a success, which makes deleting after a lost response safe to retry.
   */
  "relay.delete": { params: { sessionId: SessionId }; result: { deleted: boolean } };
  /**
   * Write one frame to the agent. A frame longer than `MAX_RECORD_BYTES` (a prompt with images)
   * is sent as parts, every part but the last marked `more`, all with the same encoding. Each
   * part is logged as an `in` record as it arrives; after the last one the relay writes the
   * joined frame to the agent (base64 parts are each decoded, then the bytes joined).
   * `offset` is where the part's record starts in the raw log. With `unlogged`, the record keeps
   * the time and the byte length and not the bytes; the parts of one frame agree on it.
   */
  "relay.input": {
    params: {
      sessionId: SessionId;
      frame: string;
      encoding?: "base64";
      more?: true;
      unlogged?: true;
    };
    result: { offset: number };
  };
  /**
   * Serve a session's raw records from `after`, following new ones while `follow`. It serves a
   * finished session's log as well as a live one, so a session that ended while the hub was away
   * can still be translated from where it stopped; `follow` on a finished log ends at its end.
   */
  "relay.read": {
    params: { sessionId: SessionId; after: number; follow?: boolean };
    stream: RawChunk;
    /** Where the read stopped: the `after` to resume from. */
    result: { next: number };
  };
  /**
   * One chunk of a file per call, at most `MAX_CHUNK_BYTES`. Read on from `offset` plus the
   * **decoded** length of `data` (not its base64 length) until `eof`.
   */
  "fs.read": {
    params: { path: string; offset?: number; length?: number };
    result: { data: string; encoding: "base64"; size: number; eof: boolean };
  };
  "fs.list": { params: { path: string }; result: FsEntry[] };
  "fs.watch": {
    params: { path: string; recursive?: boolean };
    stream: FsChange;
    result: null;
  };
  exec: {
    params: {
      argv: string[];
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      /** `stdin` is base64. Absent: UTF-8 text. */
      stdinEncoding?: "base64";
      timeoutMs?: number;
    };
    stream: ExecOutput;
    result: ExecExit;
  };
  inventory: {
    params: { harnesses?: Record<string, Probe>; tools?: Record<string, Probe> };
    result: Inventory;
  };
  /**
   * Store a companion bundle under its hash, in chunks sent in order (`index` from 0). hostd
   * checks the hash of the whole bundle when `last` arrives and refuses a mismatch.
   */
  "companion.install": {
    /** `chunk` is base64 of at most `MAX_CHUNK_BYTES` of the bundle. */
    params: {
      name: string;
      hash: ContentHash;
      index: number;
      last: boolean;
      chunk: string;
      encoding: "base64";
    };
    result: { stored: boolean };
  };
}

export type HostdOp = keyof HostdOps;

export const HOSTD_OPS = [
  "relay.spawn",
  "relay.list",
  "relay.stop",
  "relay.delete",
  "relay.input",
  "relay.read",
  "fs.read",
  "fs.list",
  "fs.watch",
  "exec",
  "inventory",
  "companion.install",
] as const satisfies readonly HostdOp[];

export function isHostdOp(value: unknown): value is HostdOp {
  return typeof value === "string" && (HOSTD_OPS as readonly string[]).includes(value);
}

export type HostdParams<Op extends HostdOp> = HostdOps[Op]["params"];
export type HostdResult<Op extends HostdOp> = HostdOps[Op]["result"];
export type HostdStreamItem<Op extends HostdOp> = HostdOps[Op] extends { stream: infer Item }
  ? Item
  : never;

// Envelope ----------------------------------------------------------------------------------

export type HostdErrorCode =
  | "unsupported-version"
  | "unauthorized"
  | "unknown-op"
  | "bad-params"
  | "not-found"
  | "too-large"
  | "hash-mismatch"
  | "failed";

export interface HostdError {
  code: HostdErrorCode;
  message: string;
}

/**
 * The hub's first message on a connection: every protocol version it speaks, and the token it was
 * given. hostd is a shell with a socket, so the token is the whole of the access control (ADR 0021);
 * a missing or wrong one is `refused` with `unauthorized`.
 */
export interface Hello {
  type: "hello";
  versions: number[];
  token?: string;
}

/** hostd's answer: the version it picked, or an error if it shares none with the hub. */
export type HelloReply =
  | { type: "welcome"; protocolVersion: number; hostdHash: ContentHash }
  | { type: "refused"; error: HostdError };

/** Ids are the hub's own, unique per connection. */
export type HostdRequest = {
  [Op in HostdOp]: { type: "request"; id: number; op: Op; params: HostdParams<Op> };
}[HostdOp];

/** Stop a streaming request; hostd then sends its result. */
export interface HostdCancel {
  type: "cancel";
  id: number;
}

/** What the hub sends after the hello. */
export type HubToHostd = HostdRequest | HostdCancel;

/** What hostd sends about request `id`: stream items, then exactly one result or error. */
export type HostdToHub =
  | { type: "stream"; id: number; item: unknown }
  | { type: "result"; id: number; result: unknown }
  | { type: "error"; id: number; error: HostdError };
