// Where host-side state lives, and the four files one session owns.
//
// Relays are runtime state (`XDG_STATE_HOME`), not shareable data: they belong to this machine and
// to this user, and losing them costs nothing but a stopped session. The directory's mode does the
// authenticating for the socket inside it, since hostd and its relays are the same user.

import { join, resolve, sep } from "node:path";
import { parseSessionId, type SessionId } from "@stigmergy-dev/protocol";

/** `$XDG_STATE_HOME/stigmergy`, or `~/.local/state/stigmergy` when it is unset. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "stigmergy");
  return join(env.HOME ?? ".", ".local", "state", "stigmergy");
}

export function relayDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "relay");
}

/** `$XDG_DATA_HOME/stigmergy`, or `~/.local/share/stigmergy`: artifacts rather than runtime state. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "stigmergy");
  return join(env.HOME ?? ".", ".local", "share", "stigmergy");
}

/** Companion bundles, by name and content hash: immutable once written. */
export function companionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), "companions");
}

/**
 * A running hostd's descriptor. Named by its content hash, so two versions on one machine (an
 * upgrade in progress) do not collide, and a hub can tell them apart before dialling (ADR 0019).
 */
export function hostdDescriptorPath(
  hostdHash: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(stateDir(env), `hostd-${hostdHash}.json`);
}

/** A name that may not be a path, whatever a descriptor claims. */
const RELAY_NAME = /^[0-9a-f]{16,32}$/;

/**
 * The file name for a session: the leading hex of its uuid, never `<host>:<uuid>`.
 *
 * A unix socket path has to fit in `sun_path` (108 bytes on Linux, 104 on macOS), and a host name
 * plus a uuid already spends half of it before a test's own HOME is counted. Sixteen hex digits is
 * 64 bits: two sessions on one host would have to collide for the second to find the first's files,
 * and it would fail loudly rather than read the wrong log, because a relay never opens an existing
 * log.
 */
export function relayName(sessionId: SessionId): string {
  const parsed = parseSessionId(sessionId);
  if (!parsed) throw new TypeError(`not a session id: ${JSON.stringify(sessionId)}`);
  return parsed.uuid.replaceAll("-", "").slice(0, 16);
}

export function isRelayName(value: string): boolean {
  return RELAY_NAME.test(value);
}

export interface RelayPaths {
  dir: string;
  name: string;
  socket: string;
  descriptor: string;
  rawLog: string;
  log: string;
}

/** The four files of a session, in the relay directory for `env`. */
export function relayPaths(sessionId: SessionId, env: NodeJS.ProcessEnv = process.env): RelayPaths {
  return relayPathsIn(relayDir(env), sessionId);
}

/**
 * The four files of a session in a directory named outright. hostd passes its own directory to the
 * relay it starts, so a `relay.spawn` whose env overrides HOME cannot move the descriptor somewhere
 * hostd never looks.
 */
export function relayPathsIn(dir: string, sessionId: SessionId): RelayPaths {
  const name = relayName(sessionId);
  return {
    dir,
    name,
    socket: join(dir, `${name}.sock`),
    descriptor: join(dir, `${name}.json`),
    rawLog: join(dir, `${name}.raw.jsonl`),
    log: join(dir, `${name}.log`),
  };
}

/**
 * A path from a descriptor, checked against the relay directory: a descriptor is JSON in a
 * user-writable place, so a hostile one must not be able to point hostd at a socket elsewhere.
 */
export function isInside(dir: string, path: string): boolean {
  const root = resolve(dir);
  const target = resolve(path);
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}
