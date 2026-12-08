// Drives a fake harness directly over its stdio, as a relay would, for tests of the fakes
// themselves.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { join } from "node:path";
import { FAKE_BIN } from "../src/index.ts";

export type Frame = Record<string, unknown>;

export class Driver {
  readonly child: ChildProcessWithoutNullStreams;
  readonly frames: Frame[] = [];
  stderr = "";
  #read = 0;
  #buffer = "";
  #waiters: (() => void)[] = [];
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(bin: string, args: string[], env: Record<string, string>) {
    this.child = spawn(join(FAKE_BIN, bin), args, { env, stdio: "pipe" });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.#buffer += chunk;
      for (let at = this.#buffer.indexOf("\n"); at >= 0; at = this.#buffer.indexOf("\n")) {
        this.frames.push(JSON.parse(this.#buffer.slice(0, at)) as Frame);
        this.#buffer = this.#buffer.slice(at + 1);
      }
      this.#wake();
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.exited = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        this.#wake();
        resolve({ code, signal });
      });
    });
  }

  send(frame: Frame): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** Frames written since the last call, up to and including the first that satisfies `done`. */
  async until(done: (frame: Frame) => boolean, timeoutMs = 5000): Promise<Frame[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex((frame, i) => i >= this.#read && done(frame));
      if (index >= 0) {
        const taken = this.frames.slice(this.#read, index + 1);
        this.#read = index + 1;
        return taken;
      }
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        throw new Error(
          `exited before the frame came; got ${JSON.stringify(this.frames.slice(this.#read))}`,
        );
      }
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(`timed out; got ${JSON.stringify(this.frames.slice(this.#read))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** The type of each frame, a compact way to assert an order. */
  static types(frames: Frame[]): string[] {
    return frames.map((frame) =>
      frame.type === "system" || frame.type === "result"
        ? `${String(frame.type)}/${String(frame.subtype)}`
        : String(frame.type),
    );
  }

  async end(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    this.child.stdin.end();
    return this.exited;
  }

  #wake(): void {
    for (const waiter of this.#waiters.splice(0)) waiter();
  }
}

export const isType =
  (type: string) =>
  (frame: Frame): boolean =>
    frame.type === type;
