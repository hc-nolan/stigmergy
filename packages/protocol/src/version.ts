/**
 * The hostd protocol version. The hub reaches a relay only through hostd, so this one number
 * covers hostd's operations and the relays it spawned. A relay speaks the version of the hostd
 * that spawned it for as long as it lives.
 *
 * Bump it for any change a peer one version back could misread. The hub supports this version
 * and the one before it (N and N-1), so a running session never has to restart because the hub
 * was upgraded.
 *
 * 2: `relay.input` takes `unlogged`. A version 1 relay would log the bytes of such a frame.
 * 3: `relay.delete` removes a session's raw log on the host. A version 2 hostd has no such op.
 */
export const PROTOCOL_VERSION = 3;

/** The versions a peer at `current` speaks, newest first: N, and N-1 when there is one. */
export function supportedProtocolVersions(current: number = PROTOCOL_VERSION): number[] {
  return current > 1 ? [current, current - 1] : [current];
}

export function isSupportedProtocolVersion(
  value: unknown,
  current: number = PROTOCOL_VERSION,
): boolean {
  return typeof value === "number" && supportedProtocolVersions(current).includes(value);
}

/**
 * The version two peers talk: the newest one both support. `undefined` means there is none,
 * and the connection must be refused rather than guessed at.
 */
export function negotiateProtocolVersion(
  peer: readonly number[],
  current: number = PROTOCOL_VERSION,
): number | undefined {
  return supportedProtocolVersions(current).find((version) => peer.includes(version));
}
