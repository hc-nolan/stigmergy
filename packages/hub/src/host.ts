// Choosing hostd (ADR 0019, ADR 0026).
//
// A descriptor already on disk is tried first: if the previous hub left hostd running, the new hub
// adopts it and nothing is started twice. When the descriptor is stale — its process gone, or a port
// that accepts a connection and never answers the handshake — or there is none, the hub spawns
// `packages/hostd/src/main.ts --hostd` as a detached child under this process's Node. hostd binds
// loopback on a free port and writes its descriptor only after it is listening, so this polls for
// the descriptor and then dials it.
//
// Every dial carries a deadline: a hostd that is gone refuses the connection at once, but a dead
// port held by another process accepts it and says nothing, and a hub that waited on that would
// never finish starting. Choosing hostd is the caller's job, not the server's: `createHubServer`
// receives the connection this module returns.

import { spawn } from "node:child_process";
import {
  HostdClient,
  hostdDescriptorPath,
  type PendingRequest,
  readHostdDescriptor,
} from "@stigmergy-dev/hostd";
import type {
  ContentHash,
  HostdOp,
  HostdParams,
  HostdResult,
  HostdStreamItem,
  RelayInfo,
  SessionId,
} from "@stigmergy-dev/protocol";
import { SshTunnel } from "./tunnel.ts";

/** How long one dial may take: the TCP connect and the hello reply, together. */
const DIAL_TIMEOUT_MS = 2_000;
/** How long to wait for a spawned hostd to write its descriptor and accept the dial. */
const CONNECT_TIMEOUT_MS = 10_000;
const CONNECT_POLL_MS = 50;

export interface ConnectHostdOptions {
  /** The content hash of the hostd entry this hub ships, which names its descriptor. */
  hostdHash: string;
  /** The workspace hostd entry to spawn when no live descriptor answers. */
  hostdEntry: string;
  /** The environment for the descriptor path and the spawned child. Default: this process's. */
  env?: NodeJS.ProcessEnv;
}

/** Adopt a live hostd if one answers, else spawn the workspace hostd and dial it. */
export async function connectHostd(options: ConnectHostdOptions): Promise<HostdClient> {
  const env = options.env ?? process.env;
  const descriptorPath = hostdDescriptorPath(options.hostdHash, env);

  const existing = readHostdDescriptor(descriptorPath);
  if (existing !== undefined) {
    try {
      return await HostdClient.connect(existing.url, existing.token, {
        timeoutMs: DIAL_TIMEOUT_MS,
      });
    } catch {
      // The descriptor named a hostd that no longer answers — or one whose port is now held by a
      // process that takes the connection and never handshakes. Fall through and start a fresh
      // one; the child overwrites the descriptor at the same path when it is listening.
    }
  }

  let stderr = "";
  let lastError: unknown;
  const child = spawn(
    process.execPath,
    [options.hostdEntry, "--hostd", "--hash", options.hostdHash],
    { detached: true, stdio: ["ignore", "ignore", "pipe"], env },
  );
  // hostd outlives the hub that started it: relays belong to sessions, not to the hub process.
  child.unref();
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  // An OS-level failure to even start the child (EMFILE, a bad argv) lands here, not in the poll.
  child.once("error", (error) => {
    lastError = error;
  });

  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const descriptor = readHostdDescriptor(descriptorPath);
    if (descriptor !== undefined) {
      try {
        // One short deadline per attempt, never past the spawn's own: the descriptor read here may
        // still be the stale one, and a dial that spent the whole spawn deadline on it would never
        // reach the descriptor the child writes over it.
        return await HostdClient.connect(descriptor.url, descriptor.token, {
          timeoutMs: Math.min(DIAL_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
        });
      } catch (error) {
        // Listening is written before the descriptor; a dial can still race the socket's accept.
        lastError = error;
      }
    }
    await sleep(CONNECT_POLL_MS);
  }
  const detail = stderr.trim();
  throw new Error(
    `hostd did not come up: ${describe(lastError ?? "no descriptor appeared")}${
      detail === "" ? "" : `\n${detail}`
    }`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface HostLinkOptions {
  /** Dial one hostd connection; called at start and again after every connection closes. */
  dial: () => Promise<HostdClient>;
  /** Lines about a connection closing and reconnecting. */
  log?: (line: string) => void;
  /** Backoff before a redial, doubling up to `retryMaxMs`. */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** Extra teardown for `close()`, such as stopping an ssh tunnel. */
  dispose?: () => Promise<void> | void;
}

type ReconnectListener = () => void | Promise<void>;

type HostLinkResponse<Op extends HostdOp> = PendingRequest<Op>;

/**
 * A hostd connection that survives its socket. Requests go to the current connection; when that
 * connection ends the link dials again with backoff, and listeners hear once the new one is up.
 * There is no queue of offline requests: callers see a failed request until a connection is back.
 */
export class HostLink {
  readonly #options: HostLinkOptions;
  readonly #listeners = new Set<ReconnectListener>();
  #client: HostdClient | undefined;
  #protocolVersion: number | undefined;
  #hostdHash: ContentHash | undefined;
  #closed = false;
  #disposing: Promise<void> | undefined;

  private constructor(options: HostLinkOptions) {
    this.#options = options;
  }

  /** Dial once and return a link that will reconnect on its own if that connection closes. */
  static async connect(options: HostLinkOptions): Promise<HostLink> {
    const link = new HostLink(options);
    const client = await options.dial();
    link.#adopt(client);
    void link.#supervise(client);
    return link;
  }

  /** The protocol version of the current connection, or the last one that answered. */
  get protocolVersion(): number | undefined {
    return this.#client?.protocolVersion ?? this.#protocolVersion;
  }

  /** The content hash of the hostd bundle this link talks to. */
  get hostdHash(): ContentHash | undefined {
    return this.#client?.hostdHash ?? this.#hostdHash;
  }

  /** True while a connection is up and welcomed. */
  get connected(): boolean {
    return this.#client !== undefined;
  }

  request<Op extends HostdOp>(op: Op, params: HostdParams<Op>): HostLinkResponse<Op> {
    const client = this.#client;
    if (client === undefined) {
      return failedRequest<Op>(new Error(`the host is not connected: ${op}`));
    }
    try {
      return client.request(op, params);
    } catch (error) {
      return failedRequest<Op>(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Be told when a connection has been dialled again after a drop. Unsubscribe with the return. */
  onReconnect(listener: ReconnectListener): () => void {
    if (this.#closed) return () => {};
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Close the current connection, stop reconnecting and run any teardown the caller supplied. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    this.#client?.close();
    this.#client = undefined;
    this.#disposing ??= Promise.resolve(this.#options.dispose?.()).then(() => undefined);
    await this.#disposing;
  }

  #adopt(client: HostdClient): void {
    this.#client = client;
    this.#protocolVersion = client.protocolVersion ?? this.#protocolVersion;
    this.#hostdHash = client.hostdHash ?? this.#hostdHash;
  }

  #log(line: string): void {
    this.#options.log?.(line);
  }

  async #supervise(initial: HostdClient): Promise<void> {
    const initialDelay = this.#options.retryInitialMs ?? 250;
    const maxDelay = this.#options.retryMaxMs ?? 5_000;
    let client = initial;
    let delay = initialDelay;
    for (;;) {
      await client.closed;
      if (this.#closed) return;
      this.#client = undefined;
      this.#log("hostd connection closed; reconnecting");
      let next: HostdClient | undefined;
      while (next === undefined && !this.#closed) {
        await sleepUnref(delay);
        if (this.#closed) return;
        try {
          next = await this.#options.dial();
        } catch (error) {
          this.#log(`hostd reconnect failed: ${describe(error)}`);
          delay = Math.min(delay * 2, maxDelay);
        }
      }
      if (next === undefined) return;
      if (this.#closed) {
        next.close();
        return;
      }
      client = next;
      this.#adopt(client);
      delay = initialDelay;
      this.#log("hostd reconnected");
      for (const listener of [...this.#listeners]) {
        try {
          const outcome = listener();
          if (outcome !== undefined) {
            void Promise.resolve(outcome).catch((error) =>
              this.#log(`host reconnect listener failed: ${describe(error)}`),
            );
          }
        } catch (error) {
          this.#log(`host reconnect listener failed: ${describe(error)}`);
        }
      }
    }
  }
}

export interface SshHostOptions {
  /** Anything ssh takes as a destination: a ~/.ssh/config alias, or user@host. */
  ssh: string;
  /** The hostd loopback port on that machine. */
  port: number;
  /** The hostd token from its descriptor. */
  token: string;
  /** A reverse forward exposing a local hub port at a loopback port on the host (the hub's MCP). */
  remoteForward?: { localPort: number; remotePort: number };
  /** Environment for the ssh child. Default: this process's. */
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** How long one hostd dial may take after the tunnel is up (default 2s). */
  dialTimeoutMs?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
}

/** A reconnecting hostd link to a host reached over an ssh tunnel. Closing it closes the tunnel. */
export async function connectSshHost(options: SshHostOptions): Promise<HostLink> {
  const log = options.log ?? (() => {});
  const tunnel = new SshTunnel({
    ssh: options.ssh,
    remotePort: options.port,
    log,
    ...(options.remoteForward === undefined ? {} : { remoteForward: options.remoteForward }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  try {
    return await HostLink.connect({
      dial: async () => {
        const localPort = await tunnel.ensure();
        return await HostdClient.connect(`tcp://127.0.0.1:${localPort}`, options.token, {
          timeoutMs: options.dialTimeoutMs ?? 2_000,
        });
      },
      log,
      retryInitialMs: options.retryInitialMs ?? 200,
      retryMaxMs: options.retryMaxMs ?? 5_000,
      dispose: () => tunnel.stop(),
    });
  } catch (error) {
    await tunnel.stop();
    throw error;
  }
}

/** A hostd connection the router can keep or retire, with what it is. */
export interface RoutableHost {
  readonly protocolVersion: number | undefined;
  readonly hostdHash: ContentHash | undefined;
  request<Op extends HostdOp>(op: Op, params: HostdParams<Op>): HostLinkResponse<Op>;
  close(): Promise<void> | void;
  onReconnect?(listener: () => void | Promise<void>): () => void;
}

export interface HostRouterOptions {
  current: RoutableHost;
  older?: readonly RoutableHost[];
  log?: (line: string) => void;
}

interface LinkState {
  host: RoutableHost;
  current: boolean;
  sessions: Set<SessionId>;
  unsubscribe: (() => void) | undefined;
}

/**
 * The hub's links to the hostds of one machine. New sessions go to the current hostd; a session
 * spawned by an older hostd keeps being read, written and stopped through that hostd until it ends.
 * When its last session ends, an older link is closed so the daemon it points at can drain.
 */
export class HostRouter {
  readonly #states = new Set<LinkState>();
  readonly #owner = new Map<SessionId, LinkState>();
  readonly #sessionProtocols = new Map<SessionId, number>();
  readonly #listeners = new Set<() => void | Promise<void>>();
  readonly #log: (line: string) => void;
  #current: LinkState;
  #closing = false;

  constructor(options: HostRouterOptions) {
    this.#log = options.log ?? (() => {});
    this.#current = this.#add(options.current, true);
    for (const host of options.older ?? []) this.#add(host, false);
  }

  /** The current hostd's hash. */
  get hostdHash(): ContentHash | undefined {
    return this.#current.host.hostdHash;
  }

  /** The current hostd's protocol version. */
  get protocolVersion(): number | undefined {
    return this.#current.host.protocolVersion;
  }

  /** The protocol version the session's own hostd speaks, or the current one's when unknown. */
  protocolVersionFor(sessionId: SessionId): number | undefined {
    return (
      this.#sessionProtocols.get(sessionId) ??
      (this.#owner.get(sessionId) ?? this.#current).host.protocolVersion
    );
  }

  /** Make a newly connected hostd current for new sessions, keeping older ones for their sessions. */
  setCurrent(host: RoutableHost): void {
    const previous = this.#current;
    const next = this.#add(host, true);
    previous.current = false;
    this.#current = next;
    this.#retireIfUnused(previous);
  }

  /** Told when any link has dialled again after a drop. Unsubscribe with the return. */
  onReconnect(listener: () => void | Promise<void>): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Map live relays to the hostd link that owns them, using each hostd's own `relay.list`. The
   * hostd hash in a relay descriptor says which hostd spawned the relay; a finished log falls back
   * to the current link, which still serves it.
   */
  async bindSessions(): Promise<void> {
    for (const state of [...this.#states]) {
      let relays: RelayInfo[];
      try {
        relays = await this.#listRelays(state);
      } catch (error) {
        this.#log(
          `could not list relays through hostd ${state.host.hostdHash ?? "unknown"}: ${describe(error)}`,
        );
        continue;
      }
      for (const relay of relays) {
        this.#sessionProtocols.set(relay.sessionId, relay.protocolVersion);
        if (state.host.hostdHash !== undefined && relay.hostdHash !== state.host.hostdHash)
          continue;
        if (this.#owner.has(relay.sessionId)) continue;
        this.#owner.set(relay.sessionId, state);
        state.sessions.add(relay.sessionId);
      }
    }
    for (const state of [...this.#states]) this.#retireIfUnused(state);
  }

  /** A session has exited or been stopped: its link has no reason to serve it again. */
  sessionEnded(sessionId: SessionId): void {
    this.#sessionProtocols.delete(sessionId);
    const state = this.#owner.get(sessionId);
    if (state === undefined) return;
    this.#owner.delete(sessionId);
    state.sessions.delete(sessionId);
    this.#retireIfUnused(state);
  }

  request<Op extends HostdOp>(op: Op, params: HostdParams<Op>): HostLinkResponse<Op> {
    const sessionId = sessionIdOf(params);
    const state =
      op === "relay.spawn"
        ? this.#current
        : ((sessionId === undefined ? undefined : this.#owner.get(sessionId)) ?? this.#current);
    const pending = state.host.request(op, params);
    if (op !== "relay.spawn" || sessionId === undefined) return pending;
    const result = pending.result.then(
      (info) => {
        this.#owner.set(sessionId, state);
        state.sessions.add(sessionId);
        this.#sessionProtocols.set(sessionId, (info as RelayInfo).protocolVersion);
        return info;
      },
      (error: unknown) => {
        throw error;
      },
    );
    return { ...pending, result } as HostLinkResponse<Op>;
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    this.#listeners.clear();
    const states = [...this.#states];
    this.#states.clear();
    this.#owner.clear();
    this.#sessionProtocols.clear();
    await Promise.all(
      states.map(async (state) => {
        state.unsubscribe?.();
        state.unsubscribe = undefined;
        try {
          await state.host.close();
        } catch (error) {
          this.#log(`could not close hostd link: ${describe(error)}`);
        }
      }),
    );
  }

  #add(host: RoutableHost, current: boolean): LinkState {
    const state: LinkState = { host, current, sessions: new Set(), unsubscribe: undefined };
    this.#states.add(state);
    if (host.onReconnect !== undefined) {
      state.unsubscribe = host.onReconnect(() => {
        for (const listener of [...this.#listeners]) {
          try {
            const outcome = listener();
            if (outcome !== undefined) {
              void Promise.resolve(outcome).catch((error) =>
                this.#log(`host reconnect listener failed: ${describe(error)}`),
              );
            }
          } catch (error) {
            this.#log(`host reconnect listener failed: ${describe(error)}`);
          }
        }
      });
    }
    return state;
  }

  #retireIfUnused(state: LinkState): void {
    if (state.current || state.sessions.size > 0 || !this.#states.has(state)) return;
    this.#states.delete(state);
    state.unsubscribe?.();
    state.unsubscribe = undefined;
    void Promise.resolve(state.host.close()).catch((error) =>
      this.#log(`could not retire old hostd link: ${describe(error)}`),
    );
  }

  async #listRelays(state: LinkState): Promise<RelayInfo[]> {
    return await state.host.request("relay.list", {}).result;
  }
}

function sessionIdOf(params: unknown): SessionId | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const value = (params as { sessionId?: unknown }).sessionId;
  return typeof value === "string" ? (value as SessionId) : undefined;
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/** A request that failed before reaching a hostd: empty stream and a rejected result. */
function failedRequest<Op extends HostdOp>(error: Error): HostLinkResponse<Op> {
  const result = Promise.reject<HostdResult<Op>>(error);
  result.catch(() => {});
  const items: AsyncIterable<HostdStreamItem<Op>> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ value: undefined, done: true as const }),
    }),
  };
  return { id: 0, items, result, cancel: () => {} };
}
