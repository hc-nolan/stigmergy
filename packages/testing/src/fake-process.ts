// What every fake harness process does around its own protocol: register its pid with the test
// that started it, run the per-test script, and read JSON lines one at a time.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";
import { exitAfterFlush, ScriptRunner } from "./script.ts";

/** Where a process started under an isolation writes its pid (see `isolate`). */
export const PIDS_ENV = "STIGMERGY_TEST_PIDS";

/** Leave this process's pid where the test's teardown looks, so it can be killed for certain. */
export function registerPid(): void {
  const dir = process.env[PIDS_ENV];
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, String(process.pid)), "");
  } catch {
    // The teardown still finds this process by its environment where /proc exists.
  }
}

export interface FakeProcess {
  /** The env var holding the path of this fake's script. */
  scriptEnv: string;
  /** Handle one parsed frame the script did not take over. */
  handle(frame: Record<string, unknown>): void | Promise<void>;
  /** stdin closed: the relay is done with the agent. Defaults to exiting with 0. */
  onEnd?(): void | Promise<void>;
}

export function writeLine(record: unknown): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** Run a fake: script start steps, then one input line at a time, in order, until stdin ends. */
export function runFake(fake: FakeProcess): void {
  registerPid();
  const script = ScriptRunner.fromEnv(fake.scriptEnv);
  // One frame at a time, so a script's delays never reorder what the fake writes.
  let chain = script.start();
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (line.trim().length === 0) return;
    chain = chain.then(async () => {
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        process.stderr.write(`fake: not JSON: ${line.slice(0, 200)}\n`);
        return;
      }
      if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return;
      if (await script.handle(frame)) await fake.handle(frame as Record<string, unknown>);
    });
  });
  lines.on("close", () => {
    chain = chain.then(async () => {
      if (fake.onEnd) await fake.onEnd();
      await exitAfterFlush(0);
    });
  });
}
