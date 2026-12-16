// The companion run as hostd runs it, over the real util-linux `script`. The commands are `sh`,
// `printf` and `stty`, none of them an agent: what is under test is the terminal itself.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import { clampGrid, parseArgs, scriptLine } from "../src/host/main.ts";

const MAIN = resolve(import.meta.dirname, "..", "src", "host", "main.ts");

interface Run {
  /** Every frame the companion wrote, in order. */
  frames: Array<{ t: string; b?: string; cols?: number; rows?: number }>;
  /** The terminal's output, decoded. */
  output(): string;
  send(frame: object): void;
  exited: Promise<number | null>;
  /** The companion's own pid. */
  pid: number;
}

function start(args: string[]): Run {
  const iso = useIsolation();
  const child = spawn(process.execPath, [MAIN, ...args], {
    cwd: iso.home,
    env: iso.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Run["frames"] = [];
  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (text: string) => {
    buffered += text;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) frames.push(JSON.parse(line));
  });
  return {
    frames,
    output: () =>
      Buffer.concat(
        frames.flatMap((frame) => (frame.b === undefined ? [] : [Buffer.from(frame.b, "base64")])),
      ).toString("utf8"),
    send: (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`),
    exited: new Promise((done) => child.once("close", (code) => done(code))),
    pid: child.pid as number,
  };
}

async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

const isLinux = process.platform === "linux";

describe.skipIf(!isLinux)("the pty companion", () => {
  it("starts the command at the grid it was given, and says so first", async () => {
    const run = start(["--cols", "77", "--rows", "21", "--command", "stty size"]);
    expect(await run.exited).toBe(0);
    expect(run.frames[0]).toEqual({ t: "size", cols: 77, rows: 21 });
    expect(run.output()).toContain("21 77");
  });

  it("writes keystrokes to the terminal as they are, and ends with the command's exit code", async () => {
    const run = start(["--command", "sh"]);
    run.send({ t: "in", d: "printf 'got %s\\n' typed; exit 3\r" });
    expect(await run.exited).toBe(3);
    expect(run.output()).toContain("got typed");
  });

  it("resizes the terminal, and the command sees the new grid", async () => {
    const run = start(["--cols", "80", "--rows", "24", "--command", "sh"]);
    await until(() => run.frames.length > 0, "the first size");
    run.send({ t: "resize", cols: 130, rows: 33 });
    await until(
      () => run.frames.some((frame) => frame.t === "size" && frame.cols === 130),
      "the resize",
    );
    run.send({ t: "in", d: "stty size; exit\r" });
    await run.exited;
    expect(run.output()).toContain("33 130");
  });

  it("runs a command of several steps as it was written", async () => {
    const run = start(["--command", "cd / && pwd; echo second"]);
    expect(await run.exited).toBe(0);
    expect(run.output()).toMatch(/\/\r?\n.*second/s);
  });

  it("holds a resize sent before the terminal is up, and applies it after", async () => {
    // Sent at once, before the `stty` that sets the starting grid has run inside the terminal.
    const run = start(["--cols", "80", "--rows", "24", "--command", "sh"]);
    run.send({ t: "resize", cols: 130, rows: 33 });
    await until(
      () => run.frames.some((frame) => frame.t === "size" && frame.cols === 130),
      "the resize",
    );
    expect(run.frames.filter((frame) => frame.t === "size")).toEqual([
      { t: "size", cols: 80, rows: 24 },
      { t: "size", cols: 130, rows: 33 },
    ]);
    run.send({ t: "in", d: "stty size; exit\r" });
    await run.exited;
    expect(run.output()).toContain("33 130");
  });

  it("reports a terminal killed by a signal as 128 plus its number", async () => {
    const run = start(["--command", "sleep 30"]);
    await until(() => run.frames.some((frame) => frame.t === "size"), "the terminal");
    // `script` itself, which is the companion's one child: a signal that reaches the command inside
    // is turned into an exit code by `script`, so it is `script` that has to be killed here.
    const script = Number(readFileSync(`/proc/${run.pid}/task/${run.pid}/children`, "utf8").trim());
    process.kill(script, "SIGKILL");
    expect(await run.exited).toBe(137);
  });

  it("keeps the bytes that are not UTF-8, which only base64 can carry", async () => {
    const run = start(["--command", "printf '\\377ok'"]);
    await run.exited;
    const bytes = Buffer.concat(
      run.frames.flatMap((frame) =>
        frame.b === undefined ? [] : [Buffer.from(frame.b, "base64")],
      ),
    );
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0x6f, 0x6b]);
  });
});

describe("the companion's arguments", () => {
  it("reads the grid and the command, and clamps a grid out of bounds", () => {
    expect(parseArgs(["--cols", "120", "--rows", "30", "--command", "htop"])).toEqual({
      grid: { cols: 120, rows: 30 },
      command: "htop",
    });
    expect(parseArgs([]).grid).toEqual({ cols: 100, rows: 40 });
    expect(clampGrid(5, 9999)).toEqual({ cols: 20, rows: 300 });
    expect(() => parseArgs(["--colour", "1"])).toThrow(/unknown flag/);
  });

  it("sets the grid before the command, and falls back to a login shell", () => {
    expect(scriptLine({ grid: { cols: 90, rows: 20 }, command: "htop" }, "/bin/zsh")).toBe(
      "stty cols 90 rows 20 2>/dev/null; htop",
    );
    expect(scriptLine({ grid: { cols: 90, rows: 20 } }, "/bin/it's")).toBe(
      "stty cols 90 rows 20 2>/dev/null; exec '/bin/it'\\''s' -l",
    );
  });
});
