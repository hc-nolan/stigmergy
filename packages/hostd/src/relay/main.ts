// The relay process: everything a session owns on the host, and nothing that needs the hub.
//
//   node hostd-<hash>.mjs --relay --id <sessionId> --hostd <hash> [--cwd <dir>] [--dir <relays>]
//                            -- <agent argv…>
//
// hostd starts it detached, with the agent's environment. It lives as long as the agent does:
// replacing hostd or the hub cannot touch it, which is the whole reason it exists (ADR 0020).

import {
  type ContentHash,
  isSessionId,
  PROTOCOL_VERSION,
  type SessionId,
} from "@stigmergy-dev/protocol";
import { type RelayPaths, relayPaths, relayPathsIn } from "../paths.ts";
import { AgentRelay } from "./agent.ts";
import { removeDescriptor, writeDescriptor } from "./descriptor.ts";
import { RawLog } from "./log.ts";
import { RelayServer } from "./server.ts";

/** Twelve hours of silence with nobody attached: the relay is the leftovers of a dead driver. */
export const DEFAULT_REAP_MS = 12 * 60 * 60 * 1000;

/** The most often the reap looks, however short the window: a wake a minute costs nothing. */
const MAX_TICK_MS = 60_000;

export interface RelayMainOptions {
  sessionId: SessionId;
  argv: string[];
  cwd?: string;
  /** The directory the caller keeps relays in. Absent: derived from the environment. */
  dir?: string;
  hostdHash: ContentHash;
  protocolVersion?: number;
  env?: NodeJS.ProcessEnv;
  reapMs?: number;
  stopGraceMs?: number;
  /** Where the relay's own lines go. Default: stderr, which hostd redirects to the session log. */
  log?: (line: string) => void;
}

/**
 * Run a session's relay until its agent ends, then clean up. Resolves with the agent's exit code,
 * or null when a signal ended it.
 */
export async function runRelay(options: RelayMainOptions): Promise<number | null> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stderr.write(`${stamp()} ${line}\n`));
  const protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
  const paths = options.dir
    ? relayPathsIn(options.dir, options.sessionId)
    : relayPaths(options.sessionId, env);
  const reapMs = options.reapMs ?? envMs(env, "STIGMERGY_RELAY_REAP_MS", DEFAULT_REAP_MS);

  const raw = RawLog.create(paths.rawLog);
  // AgentRelay.spawn closes the log it was given if the agent cannot start; closing it again here
  // would replace the real reason with EBADF.
  const agent: AgentRelay = await AgentRelay.spawn({
    sessionId: options.sessionId,
    argv: options.argv,
    cwd: options.cwd ?? process.cwd(),
    log: raw,
    protocolVersion,
    hostdHash: options.hostdHash,
    ...(options.stopGraceMs === undefined ? {} : { stopGraceMs: options.stopGraceMs }),
  });
  log(`agent started (pid ${agent.info().agentPid ?? "?"}) in ${options.cwd ?? process.cwd()}`);

  // A relay nobody ever attached to has no turn to protect: it is the leftovers of a hostd that
  // died before it could connect.
  let everConnected = false;
  const server = await RelayServer.listen({
    socketPath: paths.socket,
    protocolVersion,
    hostdHash: options.hostdHash,
    agent,
    onClients: (count) => {
      if (count > 0) everConnected = true;
    },
  }).catch((error: unknown) => {
    void agent.stop();
    throw error;
  });
  // The socket is listening: only now may a descriptor name it.
  writeDescriptor(paths.descriptor, {
    sessionId: options.sessionId,
    pid: process.pid,
    ...(agent.info().agentPid === undefined ? {} : { agentPid: agent.info().agentPid }),
    socket: paths.socket,
    protocolVersion,
    hostdHash: options.hostdHash,
    startedAt: Date.now(),
  });
  log(`listening on ${paths.socket}`);

  const cleanup = async (): Promise<void> => {
    await server.close();
    removeDescriptor(paths.descriptor);
    raw.close();
  };

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      // The relay holds the agent's pipes: exiting here would end a turn nobody cancelled.
      if (everConnected && !agent.ended) {
        log(`ignoring ${signal}: an agent is running`);
        return;
      }
      log(`${signal}: stopping the agent`);
      void agent.stop();
    });
  }

  const tick = Math.max(10, Math.min(MAX_TICK_MS, Math.floor(reapMs / 4)));
  const reap = setInterval(() => {
    if (agent.ended || server.clients > 0) return;
    if (Date.now() - agent.lastActivityAt < reapMs) return;
    log(`no client and no output for ${Math.round(reapMs / 1000)}s; reaping`);
    void agent.stop();
  }, tick);
  reap.unref();

  const exit = await agent.exited;
  clearInterval(reap);
  // The last dispatch (a `stop` answer, the final records) was queued by the same exit: one turn
  // of the loop lets it be written before the sockets are ended.
  await new Promise((resolve) => setImmediate(resolve));
  await cleanup();
  log(`agent exited (${exit.code ?? exit.signal ?? "unknown"})`);
  return exit.code;
}

/** A `--relay` command line, or the reason it is not one. */
export function parseRelayArgs(argv: readonly string[]): RelayMainOptions {
  const separator = argv.indexOf("--");
  if (separator < 0) throw new Error("--relay needs `--` and the agent's argv after it");
  const flags = new Map<string, string>();
  for (let index = 0; index < separator; index += 1) {
    const flag = argv[index];
    if (flag === undefined || !flag.startsWith("--")) {
      throw new Error(`not a flag: ${String(flag)}`);
    }
    const value = argv[index + 1];
    if (value === undefined || index + 1 >= separator) throw new Error(`${flag} needs a value`);
    flags.set(flag.slice(2), value);
    index += 1;
  }
  const id = flags.get("id");
  if (!isSessionId(id)) throw new Error(`--id is not a session id: ${JSON.stringify(id)}`);
  const hostdHash = flags.get("hostd");
  if (hostdHash === undefined || !/^sha384-[0-9a-f]{96}$/.test(hostdHash)) {
    throw new Error("--hostd is not a content hash");
  }
  const agentArgv = argv.slice(separator + 1);
  if (agentArgv.length === 0) throw new Error("the agent's argv is empty");
  const cwd = flags.get("cwd");
  const dir = flags.get("dir");
  const protocol = flags.get("protocol");
  return {
    sessionId: id,
    argv: agentArgv,
    hostdHash: hostdHash as ContentHash,
    ...(cwd === undefined ? {} : { cwd }),
    ...(dir === undefined ? {} : { dir }),
    ...(protocol === undefined ? {} : { protocolVersion: Number(protocol) }),
  };
}

/** Where a session's files are, for anything that needs to look at a log without a relay. */
export function pathsFor(sessionId: SessionId, env: NodeJS.ProcessEnv = process.env): RelayPaths {
  return relayPaths(sessionId, env);
}

function envMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function stamp(): string {
  return new Date().toISOString();
}
