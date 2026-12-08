// A relay's descriptor: what it is, where its socket is, and which protocol it speaks.
//
// Written after the socket is listening and removed when the relay exits, so a descriptor that
// exists is always a relay hostd can reach. That ordering is what makes adoption safe: hostd never
// has to guess whether a listed relay is still starting, and it never sees a live descriptor with
// a dead socket.
//
// It is untrusted input — JSON in a user-writable directory — so every field is validated and the
// socket must resolve inside the relay directory. A hostile file must not be able to point hostd
// at an arbitrary socket.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  type ContentHash,
  isContentHash,
  isSessionId,
  type RelayInfo,
  type SessionId,
} from "@stigmergy-dev/protocol";
import { isInside, isRelayName, relayName } from "../paths.ts";

export interface RelayDescriptor {
  sessionId: SessionId;
  /** The relay process. */
  pid: number;
  /** The agent it holds, while it lives. Absent once the agent has ended. */
  agentPid?: number;
  /** Absolute, and inside the relay directory. */
  socket: string;
  /** The version of the hostd that started it, which it speaks for as long as it lives. */
  protocolVersion: number;
  hostdHash: ContentHash;
  startedAt: number;
}

/** Write it atomically: a reader never sees half a descriptor. */
export function writeDescriptor(path: string, descriptor: RelayDescriptor): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(descriptor)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export function removeDescriptor(path: string): void {
  rmSync(path, { force: true });
}

/** The descriptor at `path`, or undefined when it is missing, malformed or points outside `dir`. */
export function readDescriptor(path: string, dir: string): RelayDescriptor | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
  return parseDescriptor(value, path, dir);
}

function parseDescriptor(value: unknown, path: string, dir: string): RelayDescriptor | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const { sessionId, pid, agentPid, socket, protocolVersion, hostdHash, startedAt } = candidate;
  if (!isSessionId(sessionId)) return undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
  if (agentPid !== undefined && (typeof agentPid !== "number" || !Number.isInteger(agentPid))) {
    return undefined;
  }
  if (typeof socket !== "string" || !isInside(dir, socket)) return undefined;
  if (typeof protocolVersion !== "number" || !Number.isInteger(protocolVersion)) return undefined;
  if (!isContentHash(hostdHash)) return undefined;
  if (typeof startedAt !== "number") return undefined;
  // A descriptor's file name has to be the one its session id produces, or two sessions could
  // be made to share a log.
  const name = basename(path).replace(/\.json$/, "");
  if (!isRelayName(name) || name !== relayName(sessionId)) return undefined;
  return {
    sessionId,
    pid,
    ...(agentPid === undefined ? {} : { agentPid }),
    socket,
    protocolVersion,
    hostdHash,
    startedAt,
  };
}

/** Every valid descriptor in the relay directory. */
export function listDescriptors(dir: string): RelayDescriptor[] {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const descriptors: RelayDescriptor[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const descriptor = readDescriptor(`${dir}/${file}`, dir);
    if (descriptor) descriptors.push(descriptor);
  }
  return descriptors;
}

/** Whether `pid` names a live process. Signals are 0 so nothing is delivered. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What the hub sees of a relay: hostd adds the live facts, the descriptor the identity. */
export function relayInfo(
  descriptor: RelayDescriptor,
  facts: Pick<RelayInfo, "pid" | "agentPid" | "rawBytes" | "exit">,
): RelayInfo {
  return {
    sessionId: descriptor.sessionId,
    protocolVersion: descriptor.protocolVersion,
    hostdHash: descriptor.hostdHash,
    startedAt: descriptor.startedAt,
    pid: facts.pid,
    ...(facts.agentPid !== undefined ? { agentPid: facts.agentPid } : {}),
    rawBytes: facts.rawBytes,
    ...(facts.exit ? { exit: facts.exit } : {}),
  };
}
