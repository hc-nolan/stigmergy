// Per-test scripts for the fake harnesses. A test writes a script into its private directory and
// passes its path in the fake's environment; the fake runs the script's rules before its own
// behaviour. Nothing here knows a harness: frames are JSON values and steps are bytes.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * One thing a fake does. Steps run in order, and a fake handles one input frame at a time, so a
 * script's output is in a fixed order however the steps are timed.
 */
export type ScriptStep =
  /**
   * One JSON line on stdout. Any string `"$input.<path>"` inside it is replaced by that part of
   * the input frame (`"$input.id"`, `"$input.message.content.0"`), keeping its type.
   */
  | { emit: unknown }
  /** Bytes as given, with no newline added: a line in pieces, or bytes that are not UTF-8. */
  | { stdout: string; encoding?: "base64" }
  | { stderr: string; encoding?: "base64" }
  | { delayMs: number }
  /** End the process with this code once stdout is flushed. */
  | { exit: number }
  /** The process signals itself. */
  | { kill: NodeJS.Signals }
  /** From now on SIGTERM does nothing, as an agent stuck in a turn may behave. */
  | { ignoreSigterm: true };

export interface ScriptRule {
  /**
   * Fires when every key here matches the input frame: deep equality on a subset of its keys,
   * and `{ $includes: "text" }` for a string that contains `text`.
   */
  match: Record<string, unknown>;
  steps: ScriptStep[];
  /** Fire at most this many times. Absent: every time it matches. */
  times?: number;
  /**
   * After the steps, let the fake handle the frame as it would have. Absent: the rule replaces
   * that, so a rule with no steps swallows the frame (an agent that never answers).
   */
  thenDefault?: boolean;
}

export interface Script {
  /** Steps run once at startup, before any input is read. */
  start?: ScriptStep[];
  /** Tried in order; the first that matches (and has firings left) is the one that runs. */
  rules?: ScriptRule[];
}

let scripts = 0;

/** Write a script into `dir` and return its path. */
export function writeScript(dir: string, script: Script): string {
  const folder = join(dir, "scripts");
  mkdirSync(folder, { recursive: true });
  scripts += 1;
  const path = join(folder, `script-${process.pid}-${scripts}.json`);
  writeFileSync(path, JSON.stringify(script));
  return path;
}

/** Whether `value` matches `pattern` as `ScriptRule.match` describes. */
export function matches(pattern: unknown, value: unknown): boolean {
  if (
    isRecord(pattern) &&
    typeof pattern.$includes === "string" &&
    Object.keys(pattern).length === 1
  ) {
    return typeof value === "string" && value.includes(pattern.$includes);
  }
  if (Array.isArray(pattern)) {
    return (
      Array.isArray(value) &&
      value.length === pattern.length &&
      pattern.every((item, index) => matches(item, value[index]))
    );
  }
  if (isRecord(pattern)) {
    return (
      isRecord(value) && Object.entries(pattern).every(([key, item]) => matches(item, value[key]))
    );
  }
  return Object.is(pattern, value);
}

/** `template` with every `"$input.<path>"` string replaced by that part of `input`. */
export function substitute(template: unknown, input: unknown): unknown {
  if (typeof template === "string" && template.startsWith("$input.")) {
    let value: unknown = input;
    for (const key of template.slice("$input.".length).split(".")) {
      value =
        isRecord(value) || Array.isArray(value)
          ? (value as Record<string, unknown>)[key]
          : undefined;
    }
    return value;
  }
  if (Array.isArray(template)) return template.map((item) => substitute(item, input));
  if (isRecord(template)) {
    return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, substitute(v, input)]));
  }
  return template;
}

/** Runs a script inside a fake. */
export class ScriptRunner {
  readonly #script: Script;
  readonly #fired = new Map<ScriptRule, number>();

  constructor(script: Script = {}) {
    this.#script = script;
  }

  /** The script whose path is in `process.env[name]`, or an empty one. */
  static fromEnv(name: string): ScriptRunner {
    const path = process.env[name];
    if (!path) return new ScriptRunner();
    return new ScriptRunner(JSON.parse(readFileSync(path, "utf8")) as Script);
  }

  async start(): Promise<void> {
    await runSteps(this.#script.start ?? [], undefined);
  }

  /** Run the first rule that matches `frame`. True: the fake should still handle it itself. */
  async handle(frame: unknown): Promise<boolean> {
    for (const rule of this.#script.rules ?? []) {
      const fired = this.#fired.get(rule) ?? 0;
      if (rule.times !== undefined && fired >= rule.times) continue;
      if (!matches(rule.match, frame)) continue;
      this.#fired.set(rule, fired + 1);
      await runSteps(rule.steps, frame);
      return rule.thenDefault === true;
    }
    return true;
  }
}

async function runSteps(steps: ScriptStep[], input: unknown): Promise<void> {
  for (const step of steps) {
    if ("emit" in step) process.stdout.write(`${JSON.stringify(substitute(step.emit, input))}\n`);
    else if ("stdout" in step) process.stdout.write(bytes(step.stdout, step.encoding));
    else if ("stderr" in step) process.stderr.write(bytes(step.stderr, step.encoding));
    else if ("delayMs" in step) await new Promise((done) => setTimeout(done, step.delayMs));
    else if ("exit" in step) await exitAfterFlush(step.exit);
    else if ("kill" in step) process.kill(process.pid, step.kill);
    else if ("ignoreSigterm" in step) {
      process.removeAllListeners("SIGTERM");
      process.on("SIGTERM", () => {});
    }
  }
}

function bytes(data: string, encoding: "base64" | undefined): Uint8Array | string {
  return encoding === "base64" ? Buffer.from(data, "base64") : data;
}

/** Exit once everything written so far has left the process. Never resolves. */
export function exitAfterFlush(code: number): Promise<never> {
  return new Promise<never>(() => {
    process.stdout.write("", () => {
      process.stderr.write("", () => process.exit(code));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
