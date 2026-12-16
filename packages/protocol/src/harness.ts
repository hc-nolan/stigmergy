// The harness slot's contract: what the hub asks of a harness, and what a harness answers
// (docs/architecture.md § Harness).
//
// Everything here is protocol vocabulary. A harness's own types — its frames, its translator's
// state — never appear, which is what lets the hub hold a `Map<HarnessName, Harness>` and the client
// keep knowing nothing about any one harness.

import type { Capability } from "./capability.ts";
import type { ClientCommand } from "./client.ts";
import type { SessionEvent } from "./events.ts";
import type { Inventory, Probe, RawChunk, RelaySpec } from "./hostd.ts";
import type { HarnessName, SessionInfo } from "./session.ts";
import type { SessionId } from "./session-id.ts";
import type { CommandInfo, ModelInfo } from "./shapes.ts";

/** What a harness asks hostd to run for a new session. */
export interface SpawnRequest {
  sessionId: SessionId;
  cwd: string;
  /** The model to start on, named the way this harness names models. Absent: its default. */
  model?: string;
  /** The permission mode to start in, from this harness's own list. */
  mode?: string;
  /** A stored agent session to resume. */
  resume?: string;
  /** With `resume`: start a new agent session branched from that one. */
  fork?: boolean;
  /** The command a terminal session runs. Only a `pty` harness reads it. */
  command?: string;
  /** The grid a terminal starts at, from the view that will draw it, so it is drawn only once. */
  cols?: number;
  rows?: number;
}

/**
 * Something put in the agent's context as it spawns: the memory index, a standing instruction. The
 * hub decides what it says; the harness decides how it gets in, because only it knows its channels.
 */
export interface Injection {
  text: string;
}

export interface SpawnContext {
  /** What the host reported, so a harness can pick flags or refuse a version it cannot drive. */
  inventory: Inventory;
  /** The memory block for this session (docs/architecture.md § Memory). */
  memory: Injection;
}

/** One translated event, with the time its frame carried. That `ts` is what the hub stores. */
export interface TranslatedEvent {
  event: SessionEvent;
  ts: number;
}

/**
 * What an agent reports about itself that is not a line of the transcript: the model it says it
 * is on, and what it can switch to. The two scalars become the session's row — the header says
 * what runs, not what was asked for — and the lists are live state the client's pickers read (G3).
 *
 * A patch is derived from frames like an event is, so a reindex reproduces the same ones; but it is
 * never stored, because it is a statement about now rather than something that happened.
 */
export interface LivePatch {
  model?: string;
  thinkingLevel?: string;
  models?: readonly ModelInfo[];
  thinkingLevels?: readonly string[];
  /** The slash commands the agent takes, for the composer to complete. */
  commands?: readonly CommandInfo[];
}

/** One chunk's worth of translation: what it produced, and where translation may restart. */
export interface TranslatedBatch<S> {
  /** Where the next chunk starts from. In memory only: a restart replays the frames (ADR 0023 §5). */
  state: S;
  events: readonly TranslatedEvent[];
  /** Message ids whose streaming rows these events replace (ADR 0024). */
  coalesce?: readonly string[];
  /**
   * What the batch says about the session right now — its model, its levels — for a chunk that
   * carried no transcript line at all. Absent when the frames said nothing about any of it.
   */
  live?: LivePatch;
  /**
   * The raw offset a driver may persist for this chunk: its checkpoint. Never inside a frame, and
   * never inside a group of frames whose translation is not finished — a translator holds it at the
   * start of an open group (a message still streaming) and pins it there, so an adopting driver
   * drops the events past the checkpoint and translates those frames again rather than resuming a
   * translator that has lost half its state (ADR 0027).
   */
  safeOffset: number;
}

/**
 * A harness's translator, a pure function of the raw log (ADR 0023). `S` is that harness's own
 * state: the hub keeps one instance in memory per session, drives it, and never looks inside — the
 * state is rebuilt by replaying frames, never stored (ADR 0023 §5).
 */
export interface HarnessTranslator<S> {
  initial(): S;
  translate(state: S, chunk: RawChunk): TranslatedBatch<S>;
}

/** One frame for `relay.input`, which the hub logs before the agent reads it. */
export interface CommandFrame {
  /** A plain JSON value: the harness's own rpc frame, serialized by the caller. */
  frame: unknown;
  /**
   * The relay passes the frame on but logs only its time and length. For input nothing is
   * translated from, which can hold a secret: a terminal's keystrokes.
   */
  unlogged?: true;
}

/** The harness has nothing to carry this command: reported, not answerable. */
export interface Unsupported {
  unsupported: true;
}

/** What a harness makes of a client command: the frames it becomes, or an honest refusal. */
export type CommandFrames = CommandFrame[] | Unsupported;

/**
 * A harness whose agent runs under a companion process (ADR 0032): one file the hub installs on the
 * host and hostd puts in front of the harness's argv. The hub holds the bytes, so the hub is the
 * party that hashes them and the hash is one a harness never has to name.
 */
export interface HarnessCompanion {
  /** The name it is installed under, and the stem of the file on the host. */
  name: string;
  /** This build's bytes. Read when the hub installs, not when the package is imported. */
  bundle(): Uint8Array;
}

/** A harness: what it can do, how it starts, and how its frames become events. */
export interface Harness {
  name: HarnessName;
  /** Drives which controls a client shows, and nothing else. */
  capabilities: readonly Capability[];
  /** The process this harness's agent runs under, when it has one. Absent: the agent is the argv. */
  companion?: HarnessCompanion;
  /** The argv hostd's `inventory` runs to learn this harness's version, e.g. `["pi", "--version"]`. */
  probe: Probe;
  detect(inv: Inventory): { installed: boolean; version?: string };
  /** The relay hostd spawns for a session. */
  spawn(req: SpawnRequest, ctx: SpawnContext): RelaySpec;
  /** A fresh translator, with its state at the start of a log. */
  translator(): HarnessTranslator<unknown>;
  /** The frames that carry a command, or `unsupported` when this harness has no channel for it. */
  command(cmd: ClientCommand, session: SessionInfo): CommandFrames;
  /**
   * The frames that ask the agent what it offers — its models, the thinking levels the model it is
   * on has, and its slash commands — or `unsupported` when it has no channel for that. The hub sends these to a session
   * whose lists it does not hold, and again when the model changes, because the levels belong to
   * the model. Absent on a harness whose capabilities claim neither.
   */
  discover?(session: SessionInfo): CommandFrames;
  /** The standing memory instruction, in the way this harness can take it. */
  memoryPrompt(ctx: SpawnContext): Injection;
}
