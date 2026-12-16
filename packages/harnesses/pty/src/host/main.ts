// The pty companion: it runs one command in a terminal and speaks JSON lines to the relay.
//
// The relay frames by lines, so the terminal's bytes cannot pass through it as they are. This
// process owns the terminal instead: util-linux `script` gives the command a pty with no native
// module, the output goes up as base64 so the raw log keeps every byte, and keystrokes and resizes
// come down as JSON lines.
//
//   in:  {"t":"in","d":"<text for the terminal>"}  {"t":"resize","cols":N,"rows":N}
//   out: {"t":"out","b":"<base64>"}                 {"t":"size","cols":N,"rows":N}
//
// It imports nothing but Node, so it runs from its source as readily as from the bundle.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { constants } from "node:os";

/** How long output gathers before it goes up as one frame. */
const FLUSH_MS = 16;
/** The most bytes one frame carries: its base64 and JSON stay inside one raw-log record. */
export const MAX_OUT_BYTES = 48 * 1024;
export const MIN_COLS = 20;
export const MAX_COLS = 500;
export const MIN_ROWS = 4;
export const MAX_ROWS = 300;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 40;
/** How long the terminal may take to reach its starting grid before it is reported anyway. */
const START_WAIT_MS = 3000;

export interface Grid {
  cols: number;
  rows: number;
}

/** A grid inside the bounds a terminal can sensibly be drawn at. */
export function clampGrid(cols: number, rows: number): Grid {
  return {
    cols: Math.min(MAX_COLS, Math.max(MIN_COLS, Math.round(cols))),
    rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.round(rows))),
  };
}

export interface CompanionArgs {
  grid: Grid;
  /** A shell command line. Absent: the user's login shell. */
  command?: string;
}

/** `--cols N --rows N [--command <line>]`. */
export function parseArgs(argv: readonly string[]): CompanionArgs {
  let cols = DEFAULT_COLS;
  let rows = DEFAULT_ROWS;
  let command: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    index += 1;
    if (flag === "--cols") cols = Number(value);
    else if (flag === "--rows") rows = Number(value);
    else if (flag === "--command") command = value;
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) throw new Error("the grid is not numbers");
  return { grid: clampGrid(cols, rows), ...(command === undefined ? {} : { command }) };
}

/**
 * The line `script` runs: set the grid on the terminal first, so the command's first draw is at the
 * right size, then run the command. `stty` acts on its own standard input, which is the pty. A given
 * command runs as it was written, so `cd web && pnpm dev` is two steps; the default shell replaces
 * the one `script` started.
 */
export function scriptLine(args: CompanionArgs, shell: string): string {
  const grid = `stty cols ${args.grid.cols} rows ${args.grid.rows} 2>/dev/null`;
  return args.command === undefined
    ? `${grid}; exec ${quote(shell)} -l`
    : `${grid}; ${args.command}`;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The pty device of the command `script` started, found through /proc from `script`'s pid. */
export function ptyDevice(rootPid: number): string | undefined {
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0 && seen.size < 32) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const fd of ["0", "1", "2"]) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (target.startsWith("/dev/pts/")) return target;
      } catch {
        // The process or the descriptor is already gone.
      }
    }
    try {
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
      if (children.length > 0) queue.push(...children.split(/\s+/).map(Number));
    } catch {
      // No children file: the process has ended.
    }
  }
  return undefined;
}

export function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const shell = process.env.SHELL || "/bin/sh";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    COLUMNS: String(args.grid.cols),
    LINES: String(args.grid.rows),
  };
  // -q no banner, -e the command's exit status, -f flush at once, -c the command line.
  const child = spawn("script", ["-qefc", scriptLine(args, shell), "/dev/null"], {
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  let grid = args.grid;

  const send = (frame: object): void => {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  };

  // The starting grid is set by `stty` inside the terminal, after `script` is up. Until the pty
  // reports it, the terminal is not ready: the first `size` waits for it, output waits behind it so
  // a reader always knows the grid first, and a resize that arrives meanwhile is held, because
  // applying it first would be undone by that `stty`.
  let ready = false;
  let held: Grid | undefined;
  const becomeReady = (): void => {
    if (ready) return;
    ready = true;
    send({ t: "size", ...args.grid });
    flush();
  };

  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let timer: NodeJS.Timeout | undefined;
  const flush = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (pendingBytes === 0 || !ready) return;
    const all = Buffer.concat(pending);
    pending = [];
    pendingBytes = 0;
    for (let start = 0; start < all.length; start += MAX_OUT_BYTES) {
      send({ t: "out", b: all.subarray(start, start + MAX_OUT_BYTES).toString("base64") });
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (pendingBytes >= MAX_OUT_BYTES && ready) flush();
    else timer ??= setTimeout(flush, FLUSH_MS);
  });
  child.stdin?.on("error", () => {});

  child.once("spawn", () =>
    awaitGrid(child, args.grid, Date.now() + START_WAIT_MS, () => {
      becomeReady();
      if (held !== undefined) {
        grid = held;
        held = undefined;
        resize(child, grid, 3, () => send({ t: "size", ...grid }));
      }
    }),
  );
  child.once("error", (error) => {
    process.stderr.write(`could not start script: ${error.message}\n`);
    process.exit(127);
  });
  child.once("close", (code, signal) => {
    // A command that ended before its grid was confirmed still drew at that grid.
    becomeReady();
    flush();
    // A signal is reported the way a shell reports it: 128 plus its number.
    const exitCode = code ?? (signal === null ? 1 : 128 + (constants.signals[signal] ?? 0));
    // The relay keeps our stdin open, so the session ends here, once stdout has drained.
    process.stdout.end(() => process.exit(exitCode));
  });

  let buffered = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (text: string) => {
    buffered += text;
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      onLine(line);
      newline = buffered.indexOf("\n");
    }
  });
  // The relay closing our stdin is the session ending; the terminal goes with it.
  process.stdin.on("end", () => child.kill("SIGHUP"));
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => child.kill(signal));
  }

  function onLine(line: string): void {
    let frame: { t?: unknown; d?: unknown; cols?: unknown; rows?: unknown };
    try {
      frame = JSON.parse(line);
    } catch {
      process.stderr.write("a frame that is not JSON was dropped\n");
      return;
    }
    if (frame.t === "in" && typeof frame.d === "string") {
      child.stdin?.write(frame.d);
    } else if (
      frame.t === "resize" &&
      typeof frame.cols === "number" &&
      typeof frame.rows === "number"
    ) {
      const next = clampGrid(frame.cols, frame.rows);
      if (!ready) {
        held = next;
        return;
      }
      grid = next;
      resize(child, grid, 3, () => send({ t: "size", ...grid }));
    } else {
      process.stderr.write("a frame this companion does not know was dropped\n");
    }
  }
}

/**
 * Call `ready` once the pty reports `grid`, or at `deadline`, whichever is first. A command can end
 * before then, and then nothing is called.
 */
function awaitGrid(child: ChildProcess, grid: Grid, deadline: number, ready: () => void): void {
  const again = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (Date.now() > deadline) {
      process.stderr.write("the terminal did not report its starting size in time\n");
      ready();
      return;
    }
    setTimeout(() => awaitGrid(child, grid, deadline, ready), 20);
  };
  const device = child.pid === undefined ? undefined : ptyDevice(child.pid);
  if (device === undefined) {
    again();
    return;
  }
  execFile("stty", ["-F", device, "size"], (error, stdout) => {
    if (!error && String(stdout).trim() === `${grid.rows} ${grid.cols}`) ready();
    else again();
  });
}

/** Set the grid on the pty with `stty -F`; the kernel then tells the command with SIGWINCH. */
function resize(child: ChildProcess, grid: Grid, tries: number, done: () => void): void {
  const device = child.pid === undefined ? undefined : ptyDevice(child.pid);
  if (device === undefined) {
    // The pty can be missing for a moment while `script` starts.
    if (tries > 1) setTimeout(() => resize(child, grid, tries - 1, done), 50);
    else process.stderr.write("could not resize the terminal: its pty was not found\n");
    return;
  }
  execFile(
    "stty",
    ["-F", device, "cols", String(grid.cols), "rows", String(grid.rows)],
    (error) => {
      if (error) process.stderr.write(`could not resize the terminal: ${error.message}\n`);
      else done();
    },
  );
}

if (import.meta.main) main();
