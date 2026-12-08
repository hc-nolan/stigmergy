/**
 * A session id is `<host>:<uuid>`, minted by the hub when it spawns the session. It is stable
 * across hub and host restarts, and it is the only key anything durable uses. A harness's own
 * session id is an attribute (`agentSessionId`), and hosts mint no ids at all.
 */
export type SessionId = `${string}:${string}`;

/** A host's name as the hub knows it. No `:`, so a session id splits at its first colon. */
const HOST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isHostName(value: unknown): value is string {
  return typeof value === "string" && HOST_NAME.test(value);
}

export function mintSessionId(host: string, uuid: string = crypto.randomUUID()): SessionId {
  if (!isHostName(host)) throw new TypeError(`not a host name: ${JSON.stringify(host)}`);
  if (!UUID.test(uuid)) throw new TypeError(`not a lowercase v4 uuid: ${JSON.stringify(uuid)}`);
  return `${host}:${uuid}`;
}

export function parseSessionId(value: unknown): { host: string; uuid: string } | undefined {
  if (typeof value !== "string") return undefined;
  const colon = value.indexOf(":");
  if (colon < 0) return undefined;
  const host = value.slice(0, colon);
  const uuid = value.slice(colon + 1);
  return isHostName(host) && UUID.test(uuid) ? { host, uuid } : undefined;
}

export function isSessionId(value: unknown): value is SessionId {
  return parseSessionId(value) !== undefined;
}
