// The daemon's operations: the twelve in §3.2 and nothing else.
//
// It keeps no state worth losing. Relays are separate processes that write their descriptors
// before they serve, so `relay.list` is a directory read plus a dial, and a hostd restart hands
// every live session to the next hostd (ADR 0020). A session whose relay has ended is served from
// its raw log, which is what lets the hub translate a tail it missed while it was down (ADR 0021).

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import {
  type ContentHash,
  type HostdParams,
  type HostdResult,
  type Inventory,
  isSessionId,
  PROTOCOL_VERSION,
  type RelayInfo,
  type SessionId,
} from "@stigmergy-dev/protocol";
import { badParams, fromSystemError, HostdFailure } from "../failure.ts";
import { relayPathsIn } from "../paths.ts";
import { RelayClient } from "../relay/client.ts";
import { isAlive, listDescriptors, readDescriptor, removeDescriptor } from "../relay/descriptor.ts";
import { RawLog } from "../relay/log.ts";
import {
  Companions,
  fsList,
  fsRead,
  fsWatch,
  inventory,
  isArgv,
  isBoolean,
  isEnv,
  isOffset,
  type OpContext,
  optional,
  Roots,
  record,
  runExec,
  string,
} from "./ops.ts";

/** How long a spawn waits for its relay to write a descriptor before calling it a failure. */
const SPAWN_TIMEOUT_MS = 10_000;

export interface HostdOptions {
  hostdHash: ContentHash;
  protocolVersion?: number;
  /** Advertised, never enforced: `fs.*` and `exec` take any absolute path (ADR 0021). */
  roots: string[];
  /** The environment `exec`, probes and relays start from. */
  env?: Record<string, string>;
  relaysDir: string;
  companionsDir: string;
  /** This bundle, so a relay runs the same code the daemon does. */
  selfPath: string;
  spawnTimeoutMs?: number;
}

export class Hostd {
  readonly #options: HostdOptions;
  readonly #roots: Roots;
  readonly #companions: Companions;
  readonly #protocolVersion: number;
  readonly #relays = new Map<SessionId, RelayClient>();

  private constructor(options: HostdOptions) {
    this.#options = options;
    this.#protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
    this.#roots = new Roots(options.roots);
    this.#companions = new Companions(options.companionsDir);
  }

  static create(options: HostdOptions): Hostd {
    return new Hostd(options);
  }

  get protocolVersion(): number {
    return this.#protocolVersion;
  }

  /** How many relay processes this hostd holds a socket to. */
  get attached(): number {
    return this.#relays.size;
  }

  /**
   * Live relays this hostd spawned, whether or not this process is holding them: a daemon must
   * not exit from under one, and an older hostd drains once none of its own relays remain.
   */
  get liveRelays(): number {
    return listDescriptors(this.#options.relaysDir).filter(
      (descriptor) => descriptor.hostdHash === this.#options.hostdHash && isAlive(descriptor.pid),
    ).length;
  }

  call(op: string, raw: unknown, ctx: OpContext): Promise<unknown> {
    const params = record(raw);
    switch (op) {
      case "relay.spawn":
        return this.#spawn(params);
      case "relay.list":
        return this.#list();
      case "relay.stop":
        return this.#withRelay(params, (relay) => relay.stop().then((stopped) => ({ stopped })));
      case "relay.delete":
        return this.#delete(params);
      case "relay.input": {
        // Every field goes on to the relay: a dropped `more` would hand the agent each part of a
        // long prompt as a line of its own.
        const encoding = optional(
          params,
          "encoding",
          (v): v is "base64" => v === "base64",
          '"base64"',
        );
        const isFlag = (v: unknown): v is boolean => typeof v === "boolean";
        const more = optional(params, "more", isFlag, "a boolean") === true;
        const unlogged = optional(params, "unlogged", isFlag, "a boolean") === true;
        return this.#withRelay(params, (relay) =>
          relay
            .input(string(params, "frame"), encoding, more, unlogged)
            .then((offset) => ({ offset })),
        );
      }
      case "relay.read":
        return this.#read(params, ctx);
      case "fs.read":
        return fsRead(this.#roots, params);
      case "fs.list":
        return fsList(this.#roots, params);
      case "fs.watch":
        return fsWatch(this.#roots, params, ctx);
      case "exec":
        return runExec(params, ctx, { env: this.#env(), cwd: process.cwd() });
      case "inventory":
        return inventory(params, ctx, {
          env: this.#env(),
          roots: this.#roots,
          hostdHash: this.#options.hostdHash,
        }) as Promise<Inventory>;
      case "companion.install":
        return this.#companions.install(params);
      default:
        return Promise.reject(new HostdFailure("unknown-op", `hostd has no ${op}`));
    }
  }

  /** Drop every relay socket. The relays themselves are untouched: that is the point of them. */
  close(): void {
    for (const relay of this.#relays.values()) relay.close();
    this.#relays.clear();
  }

  #env(): Record<string, string> {
    return { ...process.env, ...this.#options.env } as Record<string, string>;
  }

  // Relays -----------------------------------------------------------------------------------

  async #spawn(params: Record<string, unknown>): Promise<RelayInfo> {
    const sessionId = params.sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    const argv = optional(params, "argv", isArgv, "a list of strings");
    if (!argv) throw badParams("argv must be a list of strings");
    const cwd = string(params, "cwd");
    const env = optional(params, "env", isEnv, "a map of strings") ?? {};

    const paths = relayPathsIn(this.#options.relaysDir, sessionId);
    const existing = readDescriptor(paths.descriptor, paths.dir);
    if (existing ? isAlive(existing.pid) : this.#relays.has(sessionId)) {
      throw new HostdFailure("failed", `${sessionId} already has a relay`);
    }

    const companion = params.companion;
    let agentArgv = argv;
    if (companion !== undefined) {
      const spec = record(companion);
      const bundle = this.#companions.path(spec.name, spec.hash);
      if (!existsSync(bundle)) {
        throw new HostdFailure("not-found", `${String(spec.name)} is not installed on this host`);
      }
      agentArgv = [process.execPath, bundle, ...argv];
    }
    if (agentArgv.length === 0) throw badParams("argv must name a command");

    // The relay creates these too; a spawn that fails must still leave its own log behind.
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    const log = openSync(paths.log, "a", 0o600);
    const child = spawn(
      process.execPath,
      [
        this.#options.selfPath,
        "--relay",
        "--id",
        sessionId,
        "--hostd",
        this.#options.hostdHash,
        "--protocol",
        String(this.#protocolVersion),
        "--cwd",
        cwd,
        // Named outright, not derived from the environment: a `relay.spawn` env that overrides
        // HOME must not move the descriptor away from where this daemon will look for it.
        "--dir",
        this.#options.relaysDir,
        "--",
        ...agentArgv,
      ],
      {
        cwd,
        env: { ...this.#env(), ...env },
        // Its own session: replacing hostd or the hub must not touch a running agent.
        detached: true,
        stdio: ["ignore", log, log],
      },
    );
    closeSync(log);
    child.unref();
    // A spawn that fails (a cwd that has been deleted, a Node that cannot start) emits `error`, and
    // an unhandled one takes the whole daemon with it: record it and answer the request instead.
    let spawnError: Error | undefined;
    child.once("error", (error) => {
      spawnError = error;
    });

    const deadline = Date.now() + (this.#options.spawnTimeoutMs ?? SPAWN_TIMEOUT_MS);
    while (!readDescriptor(paths.descriptor, paths.dir)) {
      if (spawnError) {
        const failed = fromSystemError(spawnError, `spawn ${sessionId}`);
        rmSync(paths.descriptor, { force: true });
        throw failed;
      }
      if (child.exitCode !== null || Date.now() > deadline) {
        rmSync(paths.descriptor, { force: true });
        throw new HostdFailure(
          "failed",
          `the relay for ${sessionId} did not start (see ${paths.log})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const relay = await RelayClient.connect(paths.socket);
    this.#relays.set(sessionId, relay);
    return relay.info();
  }

  /** Delete a session's files once its relay is gone. Missing files are already deleted. */
  async #delete(params: Record<string, unknown>): Promise<{ deleted: boolean }> {
    const sessionId = params.sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    const paths = relayPathsIn(this.#options.relaysDir, sessionId);
    const existing = readDescriptor(paths.descriptor, paths.dir);
    const cached = this.#relays.get(sessionId);
    if (
      (existing !== undefined && isAlive(existing.pid)) ||
      (cached !== undefined && !cached.closed)
    ) {
      throw new HostdFailure("failed", `${sessionId} still has a relay; stop it before deleting`);
    }
    cached?.close();
    this.#relays.delete(sessionId);
    let deleted = false;
    for (const path of [paths.rawLog, paths.log, paths.descriptor, paths.socket]) {
      if (!existsSync(path)) continue;
      rmSync(path, { force: true });
      deleted = true;
    }
    return { deleted };
  }

  /** Every live relay: descriptors on disk, dialled. A stale descriptor is removed as it is found. */
  async #list(): Promise<RelayInfo[]> {
    const infos: RelayInfo[] = [];
    for (const descriptor of listDescriptors(this.#options.relaysDir)) {
      const paths = relayPathsIn(this.#options.relaysDir, descriptor.sessionId);
      if (!isAlive(descriptor.pid)) {
        this.#forget(descriptor.sessionId);
        continue;
      }
      try {
        infos.push(await (await this.#client(descriptor.sessionId)).info());
      } catch {
        // The socket is gone but the pid was reused: treat it as stale rather than fail the list.
        this.#forget(descriptor.sessionId, () => rmSync(paths.socket, { force: true }));
      }
    }
    return infos;
  }

  async #relay(sessionId: SessionId): Promise<RelayClient> {
    return this.#client(sessionId);
  }

  async #client(sessionId: SessionId): Promise<RelayClient> {
    const cached = this.#relays.get(sessionId);
    if (cached && !cached.closed) return cached;
    // A relay that has ended leaves a closed client behind: drop it and let the descriptor decide
    // whether the session is finished (no descriptor) or a new relay has taken the id.
    if (cached) this.#relays.delete(sessionId);
    const paths = relayPathsIn(this.#options.relaysDir, sessionId);
    const descriptor = readDescriptor(paths.descriptor, paths.dir);
    if (!descriptor || !isAlive(descriptor.pid)) {
      this.#forget(sessionId);
      throw new HostdFailure("not-found", `${sessionId} has no relay on this host`);
    }
    try {
      const relay = await RelayClient.connect(paths.socket);
      this.#relays.set(sessionId, relay);
      return relay;
    } catch (error) {
      this.#forget(sessionId, () => rmSync(paths.socket, { force: true }));
      throw new HostdFailure(
        "not-found",
        `${sessionId} has no reachable relay: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #forget(sessionId: SessionId, after?: () => void): void {
    this.#relays.get(sessionId)?.close();
    this.#relays.delete(sessionId);
    removeDescriptor(relayPathsIn(this.#options.relaysDir, sessionId).descriptor);
    after?.();
  }

  async #withRelay(
    params: Record<string, unknown>,
    run: (relay: RelayClient) => Promise<unknown>,
  ): Promise<unknown> {
    const sessionId = params.sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    return run(await this.#relay(sessionId));
  }

  /**
   * Records from `after`. A live relay follows; a finished one is served from its log, so a hub
   * that was down when the agent ended can still translate the tail it missed.
   */
  async #read(params: Record<string, unknown>, ctx: OpContext): Promise<HostdResult<"relay.read">> {
    const sessionId = params.sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    const after = optional(params, "after", isOffset, "a byte offset");
    if (after === undefined) throw badParams("after must be a byte offset");
    const follow = optional(params, "follow", isBoolean, "a boolean") ?? false;
    const paths = relayPathsIn(this.#options.relaysDir, sessionId);

    try {
      const relay = await this.#client(sessionId);
      return { next: await relay.read(after, follow, ctx.signal, ctx.stream) };
    } catch (error) {
      if (!(error instanceof HostdFailure) || error.code !== "not-found") throw error;
    }

    let log: RawLog;
    try {
      log = RawLog.open(paths.rawLog);
    } catch {
      throw new HostdFailure("not-found", `${sessionId} has no relay and no log on this host`);
    }
    try {
      // A finished log does not follow: its end is the answer.
      return { next: log.serve(after, ctx.stream) };
    } finally {
      log.close();
    }
  }
}

export type { HostdParams };
