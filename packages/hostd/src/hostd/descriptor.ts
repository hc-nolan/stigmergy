// A running hostd's descriptor: where it listens, the token it wants, and which bundle it is.
//
// Written after listen, removed on exit, mode 0600 — the token in it is a shell credential, so the
// file's mode is part of the access control rather than a formality (ADR 0021). It is also read
// back, which is how a hub started later adopts a hostd the previous hub left running.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type ContentHash, type HelloReply, isContentHash } from "@stigmergy-dev/protocol";

export interface HostdDescriptor {
  pid: number;
  /** `tcp://host:port` the hub dials (or tunnels to). */
  url: string;
  /** The token the handshake must carry. */
  token: string;
  hostdHash: ContentHash;
  protocolVersion: number;
  startedAt: number;
}

export function writeHostdDescriptor(path: string, descriptor: HostdDescriptor): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(descriptor)}\n`, { encoding: "utf8", mode: 0o600 });
  // Atomic: a reader never sees half a descriptor.
  renameSync(temporary, path);
}

export function removeHostdDescriptor(path: string): void {
  rmSync(path, { force: true });
}

/** The descriptor at `path`, or undefined when it is missing, malformed or not this hostd's shape. */
export function readHostdDescriptor(path: string): HostdDescriptor | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
  return parseHostdDescriptor(value);
}

/** A descriptor parsed from JSON, or undefined when it is not this hostd's shape. */
export function parseHostdDescriptor(value: unknown): HostdDescriptor | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const { pid, url, token, hostdHash, protocolVersion, startedAt } = candidate;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
  if (typeof url !== "string" || !/^tcp:\/\/[^/:]+:\d+$/.test(url)) return undefined;
  if (typeof token !== "string" || token.length < 16) return undefined;
  if (!isContentHash(hostdHash)) return undefined;
  if (typeof protocolVersion !== "number" || !Number.isInteger(protocolVersion)) {
    return undefined;
  }
  if (typeof startedAt !== "number") return undefined;
  return { pid, url, token, hostdHash, protocolVersion, startedAt };
}

/** A welcome reply, or the refusal it was: what a dialling hub should do next. */
export function isWelcomed(reply: HelloReply): boolean {
  return reply.type === "welcome";
}
