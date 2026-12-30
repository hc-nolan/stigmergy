// The fake hostd's relay: one agent process and its append-only raw log. It runs inside the test
// process rather than detached, so it lives as long as its FakeHost, not across one.

import { type ChildProcess, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { dataBytes, isBase64, LineSplitter, partBytes, toParts } from "@stigmergy-dev/hostd";
import {
  type ContentHash,
  MAX_RECORD_BYTES,
  type RawChunk,
  type RawRecord,
  type RelayInfo,
  type SessionId,
} from "@stigmergy-dev/protocol";
import { badParams, fromSystemError, HostdFailure } from "./failure.ts";

export interface RelayOptions {
  sessionId: SessionId;
  logPath: string;
  /** The command the relay runs, already resolved (a companion becomes `node <bundle> …`). */
  command: string[];
  cwd: string;
  env: Record<string, string>;
  protocolVersion: number;
  hostdHash: ContentHash;
  /** How long `stop` waits after SIGTERM before SIGKILL. */
  stopGraceMs?: number;
}

type Exit = { code: number | null; signal: string | null };

export class FakeRelay {
  readonly sessionId: SessionId;
  readonly logPath: string;
  readonly #options: RelayOptions;
  readonly #startedAt = Date.now();
  readonly #fd: number;
  #closed = false;
  #child: ChildProcess | undefined;
  #size = 0;
  /** Every offset a record starts at, plus the end: the only valid `after` values. */
  readonly #boundaries = new Set<number>([0]);
  readonly #listeners = new Set<() => void>();
  /** Parts of an input frame received so far, waiting for the part without `more`. */
  #input: { encoding: "base64" | undefined; unlogged: boolean; parts: Buffer[] } | undefined;
  #exit: Exit | undefined;
  readonly #exited: Promise<Exit>;
  #onExit!: (exit: Exit) => void;

  private constructor(options: RelayOptions) {
    this.#options = options;
    this.sessionId = options.sessionId;
    this.logPath = options.logPath;
    mkdirSync(dirname(options.logPath), { recursive: true });
    // Never an existing log: offsets count from this relay's first byte.
    this.#fd = openSync(options.logPath, "wx+");
    this.#exited = new Promise((resolve) => {
      this.#onExit = resolve;
    });
  }

  /** Start the agent. Resolves once it is running; rejects (and logs nothing) if it can't start. */
  static async spawn(options: RelayOptions): Promise<FakeRelay> {
    const relay = new FakeRelay(options);
    try {
      await relay.#start();
    } catch (error) {
      closeSync(relay.#fd);
      // Nothing ran, so nothing is logged: the id can be spawned again.
      unlinkSync(options.logPath);
      throw fromSystemError(error, `spawn ${options.command[0] ?? ""}`);
    }
    return relay;
  }

  async #start(): Promise<void> {
    const [file, ...args] = this.#options.command;
    if (file === undefined) throw badParams("argv is empty");
    const child = spawn(file, args, {
      cwd: this.#options.cwd,
      env: this.#options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    this.#child = child;
    // Writing to an agent that just died must not take the test process with it.
    child.stdin?.on("error", () => {});
    const out = new LineSplitter((line) => this.#frame("out", line));
    const err = new LineSplitter((line) => this.#frame("err", line));
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    // `close`, not `exit`: every byte the agent wrote is read by then.
    child.once("close", (code, signal) => {
      out.end();
      err.end();
      const exit = { code, signal };
      this.#exit = exit;
      this.#append({ ts: Date.now(), exit });
      this.#onExit(exit);
    });
  }

  info(): RelayInfo {
    return {
      sessionId: this.sessionId,
      protocolVersion: this.#options.protocolVersion,
      hostdHash: this.#options.hostdHash,
      // The relay is part of the process running the fake.
      pid: process.pid,
      ...(this.#exit === undefined && this.#child?.pid !== undefined
        ? { agentPid: this.#child.pid }
        : {}),
      startedAt: this.#startedAt,
      rawBytes: this.#size,
      ...(this.#exit ? { exit: this.#exit } : {}),
    };
  }

  get exited(): Promise<Exit> {
    return this.#exited;
  }

  /**
   * One frame, or one part of a frame, for the agent. Logged before it is written; an `unlogged`
   * part is logged as its time and byte length only.
   */
  input(frame: string, encoding: "base64" | undefined, more: boolean, unlogged = false): number {
    if (this.#exit || !this.#child?.stdin?.writable) {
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
    const offset = this.#append(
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
    if (!more) {
      const joined = Buffer.concat(this.#input.parts);
      this.#input = undefined;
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
    if (!this.#boundaries.has(after)) {
      throw badParams(`offset ${after} is not the start of a record in ${this.sessionId}`);
    }
    let next = this.#serve(after, serve);
    if (!follow || signal.aborted) return next;
    await new Promise<void>((resolve) => {
      const onAppend = (): void => {
        next = this.#serve(next, serve);
      };
      this.#listeners.add(onAppend);
      signal.addEventListener(
        "abort",
        () => {
          this.#listeners.delete(onAppend);
          resolve();
        },
        { once: true },
      );
    });
    return next;
  }

  /** Stop the agent: SIGTERM, then SIGKILL after the grace period. False if it had ended. */
  async stop(): Promise<boolean> {
    if (this.#exit || !this.#child) return false;
    this.#child.kill("SIGTERM");
    const timer = setTimeout(() => this.#child?.kill("SIGKILL"), this.#options.stopGraceMs ?? 2000);
    await this.#exited;
    clearTimeout(timer);
    return true;
  }

  /** Kill the agent outright and close the log. */
  async kill(): Promise<void> {
    if (!this.#exit && this.#child) {
      this.#child.kill("SIGKILL");
      await this.#exited;
    }
    this.#listeners.clear();
    this.#close();
  }

  /** Close the log and remove it, once the agent has ended. False when there was no file. */
  remove(): boolean {
    this.#listeners.clear();
    this.#close();
    if (!existsSync(this.logPath)) return false;
    unlinkSync(this.logPath);
    return true;
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    closeSync(this.#fd);
  }

  #frame(dir: "out" | "err", line: Buffer): void {
    const parts = toParts(line);
    parts.forEach((part, index) => {
      this.#append({
        ts: Date.now(),
        dir,
        data: part.data,
        ...(part.encoding ? { encoding: part.encoding } : {}),
        ...(index < parts.length - 1 ? { more: true } : {}),
      });
    });
  }

  /** Append one record; returns the offset its line starts at. */
  #append(record: RawRecord): number {
    const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    const offset = this.#size;
    writeSync(this.#fd, line);
    this.#size += line.length;
    this.#boundaries.add(this.#size);
    for (const listener of [...this.#listeners]) listener();
    return offset;
  }

  /** Serve the records between `from` and the end of the log; returns the new end. */
  #serve(from: number, serve: (chunk: RawChunk) => void): number {
    const end = this.#size;
    if (from >= end) return from;
    const bytes = Buffer.alloc(end - from);
    readSync(this.#fd, bytes, 0, bytes.length, from);
    let offset = from;
    for (
      let newline = bytes.indexOf(0x0a);
      newline >= 0;
      newline = bytes.indexOf(0x0a, offset - from)
    ) {
      const line = bytes.subarray(offset - from, newline);
      const next = from + newline + 1;
      serve({ offset, next, record: JSON.parse(line.toString("utf8")) as RawRecord });
      offset = next;
    }
    return offset;
  }
}
