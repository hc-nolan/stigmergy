// The companion's entry point: argv in, the SDK's query under a relay, JSON lines out (ADR 0032).
//
// This is the file hostd runs — `process.execPath <bundle> <argv the harness asked for>` — so it may
// assume nothing about the hub: no socket, no state, no clock of its own. The SDK is imported here
// and nowhere else, because it is a host tool: a machine without it can still run a hub, and a
// session that tries gets one frame saying what is missing rather than a process that dies quietly.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeHost, type QueryFactory, type QueryHandle } from "./host.ts";

type Json = Record<string, unknown>;

export interface HostArgs {
  cwd: string;
  mode?: string;
  model?: string;
  mcpConfig?: string;
  resume?: string;
  fork?: boolean;
  appendSystemPrompt?: string[];
}

/** `--cwd <dir> [--mode <m>] [--model <id>] [--mcp-config <path>] [--resume <id> [--fork]]` */
export function parseHostArgs(argv: readonly string[]): HostArgs {
  const parsed: HostArgs = { cwd: process.cwd() };
  const append: string[] = [];
  // A flag with no value, or an empty one, is a flag the hub meant to send and did not: an absent
  // field is the CLI's own default, and an empty string is a value it would reject.
  const set = (key: "mode" | "model" | "mcpConfig" | "resume", raw: string | undefined): void => {
    const text = emptyTo(raw);
    if (text !== undefined) parsed[key] = text;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--cwd") parsed.cwd = emptyTo(argv[++index]) ?? process.cwd();
    else if (arg === "--mode") set("mode", argv[++index]);
    else if (arg === "--model") set("model", argv[++index]);
    else if (arg === "--mcp-config") set("mcpConfig", argv[++index]);
    else if (arg === "--resume") set("resume", argv[++index]);
    else if (arg === "--fork") parsed.fork = true;
    else if (arg === "--append-system-prompt") {
      const text = emptyTo(argv[++index]);
      if (text !== undefined) append.push(text);
    }
  }
  if (append.length > 0) parsed.appendSystemPrompt = append;
  return parsed;
}

/** A flag's value, or nothing: an empty string is a flag the hub meant to send and did not. */
function emptyTo(raw: string | undefined): string | undefined {
  return raw === undefined || raw.length === 0 ? undefined : raw;
}

/** The SDK's own package name, so a host that lacks it is told exactly what to install. */
export const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

async function loadQuery(): Promise<QueryFactory> {
  // Through a variable because the SDK is a host tool, not a dependency of this repository: it is
  // resolved at run time on the machine that owns the session, so nothing here may typecheck it and
  // the bundle has to be told to leave the specifier alone.
  const specifier = SDK_PACKAGE;
  const sdk = (await import(specifier)) as {
    query: (options: { prompt: unknown; options: Json }) => QueryHandle;
  };
  return (options, prompt) => sdk.query({ prompt, options }) as unknown as QueryHandle;
}

/**
 * Exit once everything written so far has left the process. The relay gives this companion a pipe,
 * and a pipe's write is asynchronous: `process.exit` would abandon the frames this whole design leans
 * on — the `host_error` that says the SDK is missing, the `host_exit` that ends the transcript — so
 * the exit waits for the writes to drain, exactly as the fake companion and hostd itself do.
 */
function exitAfterFlush(code: number): void {
  process.stdout.write("", () => {
    process.stderr.write("", () => process.exit(code));
  });
}

async function main(): Promise<void> {
  const args = parseHostArgs(process.argv.slice(2));
  const write = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const fail = (message: string): void => {
    write(JSON.stringify({ type: "host_error", message }));
  };

  let query: QueryFactory;
  try {
    query = await loadQuery();
  } catch (error) {
    fail(
      `${SDK_PACKAGE} is not installed for this host: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    exitAfterFlush(1);
    return;
  }

  const host = new ClaudeHost({
    ...args,
    env: process.env,
    out: write,
    query,
    // The relay's child must die with its agent: an ended query has no work left, and a companion
    // that outlived it would keep a dead session adoptable for ever. Called after the last frames
    // have been handed over, so this is the one exit that needs no further waiting.
    onDone: () => exitAfterFlush(0),
  });

  process.stdin.setEncoding("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line.length === 0) continue;
      try {
        host.onFrame(JSON.parse(line) as Json);
      } catch {
        // a frame we cannot read is the hub's bug, and not a reason to end a session
      }
    }
  });
  // The relay closes stdin, or signals, only when it is stopping us. Both wait for the query to
  // finish and for its last frames to reach the pipe: a stop that raced them would drop the
  // `agent_settled` and `host_exit` that tell every reader why the session ended.
  const stop = (): void => {
    void host.shutdown().then(async () => {
      await host.settled();
      exitAfterFlush(0);
    });
  };
  process.stdin.on("end", stop);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, stop);

  try {
    await host.start();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    exitAfterFlush(1);
  }
}

// Only as this file's own entry: a test imports the class from `host.ts`, and `main()` here would
// spawn a real query.
const entry = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (entry.length > 0 && entry === resolve(fileURLToPath(import.meta.url))) void main();
