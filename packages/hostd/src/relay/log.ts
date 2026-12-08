// The append-only raw log: every frame in both directions, then the agent's exit.
//
// It is the session's only durable state on the host. Translation is a pure function of it, and
// the hub's position in it is `raw_offset`, so nothing here may rewrite, truncate or reorder a
// byte: a fixed translator re-derives a session's events by reading it again (`reindex`).

import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import {
  isRawExit,
  MAX_RECORD_BYTES,
  type RawChunk,
  type RawRecord,
} from "@stigmergy-dev/protocol";
import { badParams, fromSystemError } from "../failure.ts";
import { toParts } from "./raw.ts";

export class RawLog {
  readonly path: string;
  #fd: number;
  #size = 0;
  /** Every offset a record starts at, plus the end: the only valid `after` values. */
  readonly #boundaries = new Set<number>([0]);
  readonly #listeners = new Set<() => void>();
  #closed = false;

  private constructor(path: string, fd: number, size: number) {
    this.path = path;
    this.#fd = fd;
    this.#size = size;
  }

  /**
   * Create the log for a new session. Never an existing file: offsets count from this relay's
   * first byte, so a second relay behind the same name would otherwise serve another session's
   * frames as its own.
   */
  static create(path: string): RawLog {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      return new RawLog(path, openSync(path, "wx+", 0o600), 0);
    } catch (error) {
      throw fromSystemError(error, `create ${path}`);
    }
  }

  /**
   * Open a log that already exists, to read it without a relay: what a reindex does, and what a
   * test needs after the session ended. Offsets recorded while the relay ran stay valid, because
   * appends only ever count on from the end.
   */
  static open(path: string): RawLog {
    try {
      const fd = openSync(path, "r+");
      const log = new RawLog(path, fd, fstatSync(fd).size);
      // The boundaries lived in the relay's memory. Rebuilding them is what makes a stored
      // `raw_offset` resumable against a log whose relay has ended (a reindex, a late replay),
      // so `serve` accepts an offset nobody in this process appended.
      log.#index();
      return log;
    } catch (error) {
      throw fromSystemError(error, `open ${path}`);
    }
  }

  /** Every offset a complete line starts at, in the file as it stands. */
  #index(): void {
    const chunk = Buffer.alloc(64 * 1024);
    let position = 0;
    while (position < this.#size) {
      const read = readSync(
        this.#fd,
        chunk,
        0,
        Math.min(chunk.length, this.#size - position),
        position,
      );
      if (read <= 0) break;
      for (let index = 0; index < read; index += 1) {
        if (chunk[index] === 0x0a) this.#boundaries.add(position + index + 1);
      }
      position += read;
    }
  }

  get size(): number {
    return this.#size;
  }

  /** Whether `offset` is where a record starts: only those are valid to resume from. */
  isBoundary(offset: number): boolean {
    return this.#boundaries.has(offset);
  }

  /** Called after every append, so a following reader can serve the new records. */
  onAppend(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Append one record; returns the offset its line starts at. */
  append(record: RawRecord): number {
    const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    const offset = this.#size;
    const written = writeSync(this.#fd, line);
    if (written !== line.length) throw new Error(`short write to ${this.path}`);
    this.#size += line.length;
    this.#boundaries.add(this.#size);
    for (const listener of [...this.#listeners]) listener();
    return offset;
  }

  /** One line of the agent's output, as however many records `MAX_RECORD_BYTES` needs. */
  appendFrame(dir: "out" | "err", line: Buffer): void {
    const parts = toParts(line, MAX_RECORD_BYTES);
    parts.forEach((part, index) => {
      this.append({
        ts: Date.now(),
        dir,
        data: part.data,
        ...(part.encoding ? { encoding: part.encoding } : {}),
        ...(index < parts.length - 1 ? { more: true } : {}),
      });
    });
  }

  appendExit(exit: { code: number | null; signal: string | null }): void {
    this.append({ ts: Date.now(), exit });
  }

  /** Whether the agent's exit is already logged, so a second one is never appended. */
  get exited(): boolean {
    if (this.#size === 0) return false;
    const tail = Buffer.alloc(Math.min(this.#size, 4096));
    readSync(this.#fd, tail, 0, tail.length, this.#size - tail.length);
    const text = tail.toString("utf8");
    const line = text.slice(text.lastIndexOf("\n", text.length - 2) + 1).trim();
    if (line === "") return false;
    try {
      return isRawExit(JSON.parse(line) as RawRecord);
    } catch {
      return false;
    }
  }

  /** Serve the records from `from` to the end of the log; returns the new end. */
  serve(from: number, serve: (chunk: RawChunk) => void): number {
    if (!this.isBoundary(from)) {
      throw badParams(`offset ${from} is not the start of a record in ${this.path}`);
    }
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

  /** Idempotent: a failure on the way up may close the log its caller also closes on the way out. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    closeSync(this.#fd);
  }
}
