// One agent process, held by this relay: its stdio into the raw log, its exit as the log's last
// record, and nothing else. The relay never reads what the frames mean — that is the hub's
// translator — so it holds no turn state and needs no harness name.

import { type ChildProcess, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import type { ContentHash, RawChunk, RelayInfo, SessionId } from "@stigmergy-dev/protocol";
import { MAX_RECORD_BYTES } from "@stigmergy-dev/protocol";
import { badParams, HostdFailure } from "../failure.ts";
import type { RawLog } from "./log.ts";
import { dataBytes, isBase64, LineSplitter, partBytes } from "./raw.ts";

export interface AgentRelayOptions {
  sessionId: SessionId;
  /** The agent, already resolved: a companion bundle becomes `node <bundle> …` before this. */
  argv: string[];
  cwd: string;
  log: RawLog;
  /** The version this relay speaks: the spawning hostd's, for as long as it lives. */
  protocolVersion: number;
  /** The spawning hostd's content hash, so an adoption can tell which bundle it came from. */
  hostdHash: ContentHash;
  /** How long `stop` waits after SIGTERM before SIGKILL. */
  stopGraceMs?: number;
}

export type AgentExit = { code: number | null; signal: string | null };

export class AgentRelay {
  readonly sessionId: SessionId;
  readonly log: RawLog;
  readonly #options: AgentRelayOptions;
  readonly #startedAt = Date.now();
  readonly #listeners = new Set<() => void>();
  #child: ChildProcess | undefined;
  #exit: AgentExit | undefined;
  readonly #exited: Promise<AgentExit>;
  #onExit!: (exit: AgentExit) => void;
  /** Parts of an input frame so far, waiting for the one without `more`. */
  #input: { encoding: "base64" | undefined; unlogged: boolean; parts: Buffer[] } | undefined;
  /** When the agent last wrote, or was last written to: what the idle reap measures. */
  #lastOutputAt = Date.now();

  private constructor(options: AgentRelayOptions) {
    this.#options = options;
    this.sessionId = options.sessionId;
    this.log = options.log;
    this.#exited = new Promise((resolve) => {
      this.#onExit = resolve;
    });
  }

  /** Start the agent. Rejects, and leaves no log behind, if it cannot start at all. */
  static async spawn(options: AgentRelayOptions): Promise<AgentRelay> {
    const relay = new AgentRelay(options);
    try {
      await relay.#start();
    } catch (error) {
      relay.log.close();
      // Nothing ran, so nothing is logged: the id can be spawned again.
      rmSync(options.log.path, { force: true });
      throw error;
    }
    return relay;
  }

  async #start(): Promise<void> {
    const [file, ...args] = this.#options.argv;
    if (file === undefined) throw badParams("argv is empty");
    const child = spawn(file, args, {
      cwd: this.#options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    this.#child = child;
    // Writing to an agent that has just died must not take the relay with it.
    child.stdin?.on("error", () => {});
    const out = new LineSplitter((line) => this.#frame("out", line));
    const err = new LineSplitter((line) => this.#frame("err", line));
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    // `close`, not `exit`: every byte the agent wrote has been read by then.
    child.once("close", (code, signal) => {
      out.end();
      err.end();
      const exit = { code, signal };
      this.#exit = exit;
      this.log.appendExit(exit);
      this.#notify();
      this.#onExit(exit);
    });
  }

  get exited(): Promise<AgentExit> {
    return this.#exited;
  }

  get exit(): AgentExit | undefined {
    return this.#exit;
  }

  /** Whether the agent is gone, so no more input can be written. */
  get ended(): boolean {
    return this.#exit !== undefined;
  }

  /** Epoch ms of the last frame in either direction: what a reap measures silence by. */
  get lastActivityAt(): number {
    return this.#lastOutputAt;
  }

  /** The relay as the hub sees it. The log's size is the whole of `rawBytes`. */
  info(): RelayInfo {
    return {
      sessionId: this.sessionId,
      protocolVersion: this.#options.protocolVersion,
      hostdHash: this.#options.hostdHash,
      pid: process.pid,
      ...(this.#exit === undefined && this.#child?.pid !== undefined
        ? { agentPid: this.#child.pid }
        : {}),
      startedAt: this.#startedAt,
      rawBytes: this.log.size,
      ...(this.#exit ? { exit: this.#exit } : {}),
    };
  }

  /**
   * One frame, or one part of a frame, for the agent. Logged before it is written; an `unlogged`
   * part is logged as its time and byte length only, and its bytes are kept nowhere but on the way
   * to the agent.
   */
  input(frame: string, encoding: "base64" | undefined, more: boolean, unlogged = false): number {
    if (this.ended || !this.#child?.stdin?.writable) {
      throw new HostdFailure("not-found", `the agent of ${this.sessionId} has ended`);
    }
    if (encoding === "base64" && !isBase64(frame)) throw badParams("frame is not base64");
    if (dataBytes(frame, encoding) > MAX_RECORD_BYTES) {
      throw new HostdFailure(
        "too-large",
        `a part is at most MAX_RECORD_BYTES (${MAX_RECORD_BYTES})`,
      );
    }
    if (this.#input && this.#input.encoding !== encoding) {
      throw badParams("the parts of one frame share an encoding");
    }
    if (this.#input && this.#input.unlogged !== unlogged) {
      throw badParams("the parts of one frame agree on unlogged");
    }
    const bytes = partBytes(frame, encoding);
    const offset = this.log.append(
      unlogged
        ? {
            ts: Date.now(),
            dir: "in",
            data: "",
            unlogged: true,
            bytes: bytes.length,
            ...(more ? { more: true } : {}),
          }
        : {
            ts: Date.now(),
            dir: "in",
            data: frame,
            ...(encoding ? { encoding } : {}),
            ...(more ? { more: true } : {}),
          },
    );
    this.#input ??= { encoding, unlogged, parts: [] };
    this.#input.parts.push(bytes);
    this.#lastOutputAt = Date.now();
    if (!more) {
      const joined = Buffer.concat(this.#input.parts);
      this.#input = undefined;
      // The agent reads lines, so a frame is one line of the harness's JSON.
      this.#child.stdin.write(Buffer.concat([joined, Buffer.from("\n")]));
    }
    return offset;
  }

  /**
   * Serve every record from `after`, read back from the log on disk. With `follow`, keep serving
   * new ones until `signal` aborts. Resolves with the offset to resume from.
   */
  async read(
    after: number,
    follow: boolean,
    signal: AbortSignal,
    serve: (chunk: RawChunk) => void,
  ): Promise<number> {
    let next = this.log.serve(after, serve);
    if (!follow || signal.aborted) return next;
    await new Promise<void>((resolve) => {
      const onAppend = (): void => {
        next = this.log.serve(next, serve);
      };
      const stop = this.log.onAppend(onAppend);
      signal.addEventListener(
        "abort",
        () => {
          stop();
          resolve();
        },
        { once: true },
      );
    });
    return next;
  }

  /** Stop the agent: SIGTERM, then SIGKILL after the grace period. False if it had ended. */
  async stop(): Promise<boolean> {
    if (this.ended || !this.#child) return false;
    this.#child.kill("SIGTERM");
    const timer = setTimeout(() => this.#child?.kill("SIGKILL"), this.#options.stopGraceMs ?? 2000);
    await this.#exited;
    clearTimeout(timer);
    return true;
  }

  #frame(dir: "out" | "err", line: Buffer): void {
    this.log.appendFrame(dir, line);
    this.#lastOutputAt = Date.now();
    this.#notify();
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  /** Called on every frame and on exit, so a follower does not have to poll the log. */
  onActivity(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
