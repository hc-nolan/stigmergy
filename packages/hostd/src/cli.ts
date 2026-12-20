// The hostd bundle's entry points: one file, dispatched by its first flag.
//
//   --relay …                                   a session's relay (ADR 0020)
//   --hostd --hash <sha384-…> [--root <path>]…  the daemon (this file, ADR 0021)
//   --version                                   the protocol it speaks and its own content hash
//
// The daemon binds loopback on a free port, writes its descriptor after it listens, and exits when
// it has no hub and no live relay to serve (ADR 0019): relays outlive it, so an upgrade never ends
// a session.

import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ContentHash,
  contentHash,
  isContentHash,
  PROTOCOL_VERSION,
} from "@stigmergy-dev/protocol";
import {
  type HostdDescriptor,
  readHostdDescriptor,
  removeHostdDescriptor,
  writeHostdDescriptor,
} from "./hostd/descriptor.ts";
import { Hostd } from "./hostd/hostd.ts";
import { HostdServer } from "./hostd/server.ts";
import { companionsDir, hostdDescriptorPath, relayDir } from "./paths.ts";
import { parseRelayArgs, runRelay } from "./relay/main.ts";

export interface CliOptions {
  /** A test peer can speak an older protocol version without compiling another bundle. */
  protocolVersion?: number;
}

export async function runCli(argv: string[], options: CliOptions = {}): Promise<void> {
  switch (argv[0]) {
    case "--relay":
      await relay(argv.slice(1));
      break;
    case "--version":
      await version(options.protocolVersion ?? PROTOCOL_VERSION);
      break;
    case "--hostd":
    case undefined:
      await hostd(argv[0] === "--hostd" ? argv.slice(1) : [], options.protocolVersion);
      break;
    default:
      process.stderr.write(`hostd: unknown flag ${argv[0]}\n`);
      process.exit(2);
  }
}

async function relay(args: string[]): Promise<void> {
  try {
    process.exitCode = (await runRelay(parseRelayArgs(args))) ?? 0;
  } catch (error) {
    fail(`relay: ${message(error)}`);
  }
}

async function version(protocolVersion: number): Promise<void> {
  // Its own content hash is its version (ADR 0011), so a hub can ask the file it shipped.
  const self = readFileSync(process.argv[1] ?? "");
  process.stdout.write(
    `${JSON.stringify({ hostdHash: await contentHash(self), protocolVersion })}\n`,
  );
}

interface HostdArgs {
  hostdHash: ContentHash;
  roots: string[];
  port?: number;
  token?: string;
  idleMs?: number;
}

function parseHostdArgs(args: string[]): HostdArgs {
  const roots: string[] = [];
  let hostdHash: ContentHash | undefined;
  let port: number | undefined;
  let token: string | undefined;
  let idleMs: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    switch (flag) {
      case "--root":
        if (!value) throw new Error("--root needs a path");
        roots.push(value);
        index += 1;
        break;
      case "--hash":
        if (!isContentHash(value)) throw new Error("--hash must be a content hash");
        hostdHash = value;
        index += 1;
        break;
      case "--port":
        if (!value || !Number.isInteger(Number(value))) throw new Error("--port needs a number");
        port = Number(value);
        index += 1;
        break;
      case "--token":
        if (!value || value.length < 16) throw new Error("--token needs a secret");
        token = value;
        index += 1;
        break;
      case "--idle-ms":
        if (!value || !Number.isInteger(Number(value))) throw new Error("--idle-ms needs a number");
        idleMs = Number(value);
        index += 1;
        break;
      default:
        throw new Error(`not a flag: ${String(flag)}`);
    }
  }
  if (!hostdHash) throw new Error("--hash is required: it is this bundle's identity");
  return {
    hostdHash,
    roots: roots.length > 0 ? roots : [process.env.HOME ?? process.cwd()],
    ...(port === undefined ? {} : { port }),
    ...(token === undefined ? {} : { token }),
    ...(idleMs === undefined ? {} : { idleMs }),
  };
}

async function hostd(args: string[], protocolVersion?: number): Promise<void> {
  const options = parseHostdArgs(args);
  const token = options.token ?? randomBytes(32).toString("hex");
  const selfPath = process.argv[1] ?? "";
  const descriptorPath = hostdDescriptorPath(options.hostdHash);

  const daemon = Hostd.create({
    hostdHash: options.hostdHash,
    ...(protocolVersion === undefined ? {} : { protocolVersion }),
    roots: options.roots,
    relaysDir: relayDir(),
    companionsDir: companionsDir(),
    selfPath,
  });
  const server = await HostdServer.listen({
    operations: (op, params, ctx) => daemon.call(op, params, ctx),
    protocolVersion: daemon.protocolVersion,
    hostdHash: options.hostdHash,
    token,
    ...(options.port === undefined ? {} : { port: options.port }),
  });
  // Only now may the descriptor name the port it is on.
  const descriptor: HostdDescriptor = {
    pid: process.pid,
    url: server.url,
    token,
    hostdHash: options.hostdHash,
    protocolVersion: daemon.protocolVersion,
    startedAt: nextStartedAt(descriptorPath),
  };
  writeHostdDescriptor(descriptorPath, descriptor);
  process.stderr.write(`hostd ${options.hostdHash} listening on ${server.url}\n`);

  let closing = false;
  const shutdown = async (why: string): Promise<void> => {
    if (closing) return;
    closing = true;
    clearInterval(idle);
    process.stderr.write(`hostd stopping (${why})\n`);
    daemon.close();
    removeHostdDescriptor(descriptorPath);
    await server.close();
    process.exit(0);
  };

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void shutdown(signal));
  }

  // A daemon nobody is driving and no relay needs is a leftover: relays belong to sessions, and a
  // session with no relay left is the hub's problem, not a reason to keep a process. An older
  // hostd stays while its relays live and exits once the last one ends, rather than lingering with
  // the newer daemon alongside it.
  const idleMs = options.idleMs ?? idleFromEnv() ?? 10 * 60 * 1000;
  const tick = Math.max(50, Math.min(500, Math.floor(idleMs / 4)));
  const statePath = dirname(descriptorPath);
  const startedAt = descriptor.startedAt;
  let lastActivity = Date.now();
  let draining = false;
  const idle = setInterval(() => {
    if (!draining && hasNewerHostd(statePath, options.hostdHash, startedAt)) {
      draining = true;
      process.stderr.write(`hostd ${options.hostdHash} draining: a newer hostd is running\n`);
    }
    if (draining) {
      if (daemon.liveRelays === 0) void shutdown("drained");
      return;
    }
    if (server.connections > 0 || daemon.liveRelays > 0) {
      lastActivity = Date.now();
      return;
    }
    if (Date.now() - lastActivity >= idleMs) void shutdown("idle");
  }, tick);
  idle.unref();
}

/** A start time later than every live hostd already in the state directory. */
function nextStartedAt(descriptorPath: string): number {
  const now = Date.now();
  let latest = now;
  let entries: string[];
  try {
    entries = readdirSync(dirname(descriptorPath));
  } catch {
    return now;
  }
  for (const entry of entries) {
    if (!entry.startsWith("hostd-") || !entry.endsWith(".json")) continue;
    const other = readHostdDescriptor(`${dirname(descriptorPath)}/${entry}`);
    if (other === undefined || !isAlive(other.pid)) continue;
    latest = Math.max(latest, other.startedAt + 1);
  }
  return latest;
}

/** Whether another live hostd, started after this one, is in the same state directory. */
function hasNewerHostd(dir: string, ownHash: ContentHash, ownStartedAt: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.startsWith("hostd-") || !entry.endsWith(".json")) continue;
    const other = readHostdDescriptor(`${dir}/${entry}`);
    if (other === undefined || other.pid === process.pid || other.hostdHash === ownHash) continue;
    if (other.startedAt <= ownStartedAt) continue;
    if (isAlive(other.pid)) return true;
  }
  return false;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function idleFromEnv(): number | undefined {
  const value = Number(process.env.STIGMERGY_HOSTD_IDLE_MS);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(text: string): void {
  process.stderr.write(`${text}\n`);
  process.exit(1);
}
