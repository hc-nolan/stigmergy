// The relay's socket protocol: hostd's private way into a session's relay.
//
// It is not a second versioned protocol. ADR 0009 makes one number cover hostd's operations and
// the relays it spawned, and the relay speaks the version of the hostd that started it, so a relay
// adopted after a hostd upgrade is read with the same N / N-1 rule as a hostd. The envelope is the
// hostd protocol's envelope exactly — `hello`, then `request` / `cancel` answered by `stream`
// items and one `result` or `error` — because there is no reason for a reader to learn two.

import type { Hello, HelloReply, HostdError, RawChunk, RelayInfo } from "./hostd.ts";

/**
 * Every operation the relay serves. The hub never speaks these: it reaches a relay only through
 * hostd's `relay.*`, so this file is host-side.
 */
export interface RelayOps {
  /** The relay as the raw log currently stands, for hostd's `relay.list`. */
  info: { params: Record<string, never>; result: RelayInfo };
  /** Records from `after`, following new ones until cancelled when `follow`. */
  read: {
    params: { after: number; follow?: boolean };
    stream: RawChunk;
    result: { next: number };
  };
  /**
   * One frame, or one part of a frame, for the agent. Logged as an `in` record before it is
   * written: operator input that reached the agent and not the log would be lost to a reindex.
   */
  input: {
    params: { frame: string; encoding?: "base64"; more?: true };
    result: { offset: number };
  };
  /** Stop the agent. False when it had already ended. */
  stop: { params: Record<string, never>; result: { stopped: boolean } };
}

export type RelayOp = keyof RelayOps;

export const RELAY_OPS = ["info", "read", "input", "stop"] as const satisfies readonly RelayOp[];

export function isRelayOp(value: unknown): value is RelayOp {
  return typeof value === "string" && (RELAY_OPS as readonly string[]).includes(value);
}

export type RelayParams<Op extends RelayOp> = RelayOps[Op]["params"];
export type RelayResult<Op extends RelayOp> = RelayOps[Op]["result"];
export type RelayStreamItem<Op extends RelayOp> = RelayOps[Op] extends { stream: infer Item }
  ? Item
  : never;

export type RelayRequest = {
  [Op in RelayOp]: { type: "request"; id: number; op: Op; params: RelayParams<Op> };
}[RelayOp];

export type RelayCancel = { type: "cancel"; id: number };

/** What hostd sends after the hello. */
export type HostdToRelay = RelayRequest | RelayCancel;

/** What the relay sends about request `id`: stream items, then exactly one result or error. */
export type RelayToHostd =
  | { type: "stream"; id: number; item: unknown }
  | { type: "result"; id: number; result: unknown }
  | { type: "error"; id: number; error: HostdError };

export type RelayHello = Hello;
export type RelayHelloReply = HelloReply;
