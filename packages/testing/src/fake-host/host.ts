// The fake hostd. It speaks the hostd protocol exactly as @stigmergy-dev/protocol types it, with
// no transport: `connect()` returns the hub's end of an in-process connection. The machine side
// (relays, raw logs, companions) belongs to the FakeHost and outlives any one connection, so a
// test can drop the hub's connection and connect again, as a restarted hub would.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HostdSide, HubConnection } from "@stigmergy-dev/hostd";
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
} from "@stigmergy-dev/hostd";
import {
  type ContentHash,
  type HelloReply,
  type HostdErrorCode,
  type HostdOp,
  type HostdToHub,
  isHostdOp,
  isSessionId,
  PROTOCOL_VERSION,
  type SessionId,
} from "@stigmergy-dev/protocol";
import type { Isolation } from "../isolation.ts";
import { badParams, HostdFailure } from "./failure.ts";
import { connectPair } from "./pair.ts";
import { FakeRelay } from "./relay.ts";

/** The hash a fake hostd reports unless told otherwise: obviously not a real bundle's. */
export const FAKE_HOSTD_HASH: ContentHash = `sha384-${"0".repeat(96)}`;

export interface FakeHostOptions {
  /** Where raw logs and companions live. Required: a fake never picks a directory itself. */
  stateDir: string;
  /** The directories `fs.*` may touch. Default: none. */
  roots?: string[];
  /** The environment every spawned process starts from. Default: this process's. */
  env?: Record<string, string>;
  /** The directory `exec` runs in when the hub names none. Default: `env.HOME`. */
  cwd?: string;
  /** The protocol versions this hostd speaks. Default: just `PROTOCOL_VERSION`. */
  versions?: number[];
  hostdHash?: ContentHash;
  /** How long `relay.stop` waits after SIGTERM before SIGKILL. Default: 2 s. */
  stopGraceMs?: number;
}

export class FakeHost {
  readonly stateDir: string;
  readonly roots: Roots;
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly versions: number[];
  readonly hostdHash: ContentHash;
  readonly companions: Companions;
  /** Where `companion.install` stores them, so a test can say what a host is holding. */
  readonly companionsDir: string;
  readonly #relays = new Map<SessionId, FakeRelay>();
  readonly #connections = new Set<HubConnection>();
  readonly #stopGraceMs: number | undefined;
  #closed = false;

  constructor(options: FakeHostOptions) {
    this.stateDir = options.stateDir;
    this.roots = new Roots(options.roots ?? []);
    this.env =
      options.env ??
      Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      );
    this.cwd = options.cwd ?? this.env.HOME ?? process.cwd();
    this.versions = options.versions ?? [PROTOCOL_VERSION];
    this.hostdHash = options.hostdHash ?? FAKE_HOSTD_HASH;
    this.companions = new Companions(join(this.stateDir, "companions"));
    this.companionsDir = join(this.stateDir, "companions");
    this.#stopGraceMs = options.stopGraceMs;
  }

  /** A host for an isolated test: its state under the isolation, its home as the one root. */
  static forIsolation(iso: Isolation, options: Partial<FakeHostOptions> = {}): FakeHost {
    return new FakeHost({
      stateDir: join(iso.stateDir, "stigmergy-hostd"),
      roots: [iso.home],
      env: iso.env,
      cwd: iso.home,
      ...options,
    });
  }

  /** The hub's end of a new connection. The hub's first message must be `hello`. */
  connect(): HubConnection {
    if (this.#closed) throw new Error("this fake host is closed");
    const connection = connectPair((send, close) => new Session(this, send, close));
    this.#connections.add(connection);
    return connection;
  }

  /** A relay this host has run, for a test to look at. */
  relay(sessionId: SessionId): FakeRelay | undefined {
    return this.#relays.get(sessionId);
  }

  get relays(): FakeRelay[] {
    return [...this.#relays.values()];
  }

  logPath(sessionId: SessionId): string {
    return join(this.stateDir, "relays", `${sessionId}.raw.jsonl`);
  }

  /** Drop every connection and kill every agent. Raw logs stay on disk. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const connection of this.#connections) connection.close();
    await Promise.all(this.relays.map((relay) => relay.kill()));
  }

  // Operations --------------------------------------------------------------------------------

  async run(op: HostdOp, raw: unknown, ctx: OpContext): Promise<unknown> {
    switch (op) {
      case "relay.spawn":
        return (await this.#spawn(raw, ctx)).info();
      case "relay.list":
        record(raw);
        return this.relays
          .filter((relay) => relay.info().exit === undefined)
          .map((relay) => relay.info());
      case "relay.stop":
        return { stopped: await this.#relay(raw).stop() };
      case "relay.delete":
        return this.#delete(raw);
      case "relay.input": {
        const params = record(raw);
        const frame = params.frame;
        if (typeof frame !== "string") throw badParams("frame must be a string");
        const encoding = optional(
          params,
          "encoding",
          (v): v is "base64" => v === "base64",
          '"base64"',
        );
        const more = optional(params, "more", (v): v is true => v === true, "true");
        const unlogged = optional(params, "unlogged", (v): v is true => v === true, "true");
        return {
          offset: this.#relay(params).input(frame, encoding, more === true, unlogged === true),
        };
      }
      case "relay.read": {
        const params = record(raw);
        const after = optional(params, "after", isOffset, "a byte offset");
        if (after === undefined) throw badParams("after must be a byte offset");
        const follow = optional(params, "follow", isBoolean, "a boolean") ?? false;
        const next = await this.#relay(params).read(after, follow, ctx.signal, ctx.stream);
        return { next };
      }
      case "fs.read":
        return fsRead(this.roots, raw);
      case "fs.list":
        return fsList(this.roots, raw);
      case "fs.watch":
        return fsWatch(this.roots, raw, ctx);
      case "exec":
        return runExec(raw, ctx, { env: this.env, cwd: this.cwd });
      case "inventory":
        return inventory(raw, ctx, this);
      case "companion.install":
        return this.companions.install(raw);
    }
  }

  #relay(raw: unknown): FakeRelay {
    const sessionId = record(raw).sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    const relay = this.#relays.get(sessionId);
    if (!relay) throw new HostdFailure("not-found", `no relay for ${sessionId}`);
    return relay;
  }

  #delete(raw: unknown): { deleted: boolean } {
    const sessionId = record(raw).sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    const relay = this.#relays.get(sessionId);
    if (relay && relay.info().exit === undefined) {
      throw new HostdFailure("failed", `${sessionId} still has a relay; stop it before deleting`);
    }
    const logPath = this.logPath(sessionId);
    let deleted = false;
    if (relay) {
      deleted = relay.remove();
      this.#relays.delete(sessionId);
    } else if (existsSync(logPath)) {
      rmSync(logPath, { force: true });
      deleted = true;
    }
    return { deleted };
  }

  async #spawn(raw: unknown, ctx: OpContext): Promise<FakeRelay> {
    const params = record(raw);
    const sessionId = params.sessionId;
    if (!isSessionId(sessionId)) throw badParams("sessionId must be a session id");
    const argv = optional(params, "argv", isArgv, "a list of strings");
    if (!argv) throw badParams("argv must be a list of strings");
    const cwd = string(params, "cwd");
    const env = optional(params, "env", isEnv, "a map of strings") ?? {};
    const companion = optional(
      params,
      "companion",
      (v): v is { name: string; hash: ContentHash } => typeof v === "object" && v !== null,
      "a companion",
    );
    let command = argv;
    if (companion) {
      const { name, hash } = companion as Record<string, unknown>;
      const path = this.companions.path(name, hash);
      if (!existsSync(path)) {
        throw new HostdFailure(
          "not-found",
          `companion ${String(name)} ${String(hash)} is not installed`,
        );
      }
      // The companion runs under this hostd's node; argv is its arguments.
      command = [process.execPath, path, ...argv];
    } else if (argv.length === 0) throw badParams("argv must name a command");

    const logPath = this.logPath(sessionId);
    if (this.#relays.has(sessionId) || existsSync(logPath)) {
      throw badParams(`${sessionId} already has a relay`);
    }
    const relay = await FakeRelay.spawn({
      sessionId,
      logPath,
      command,
      cwd,
      env: { ...this.env, ...env },
      protocolVersion: ctx.protocolVersion,
      hostdHash: this.hostdHash,
      ...(this.#stopGraceMs === undefined ? {} : { stopGraceMs: this.#stopGraceMs }),
    });
    this.#relays.set(sessionId, relay);
    return relay;
  }
}

/** hostd's side of one connection: the handshake, then requests until the connection closes. */
class Session implements HostdSide {
  readonly #host: FakeHost;
  readonly #send: (message: HelloReply | HostdToHub) => void;
  readonly #close: () => void;
  #version: number | undefined;
  readonly #inflight = new Map<number, AbortController>();

  constructor(host: FakeHost, send: (message: unknown) => void, close: () => void) {
    this.#host = host;
    this.#close = close;
    this.#send = (message) => {
      try {
        send(message);
      } catch (error) {
        // Over MAX_FRAME_BYTES: the fake broke the protocol. Fail the test run, don't hide it.
        setImmediate(() => {
          throw error;
        });
      }
    };
  }

  receive(text: string): void {
    let message: Record<string, unknown>;
    try {
      message = record(JSON.parse(text));
    } catch {
      this.#close();
      return;
    }
    if (this.#version === undefined) {
      this.#hello(message);
      return;
    }
    if (message.type === "request") this.#request(message);
    else if (message.type === "cancel" && typeof message.id === "number") {
      this.#inflight.get(message.id)?.abort();
    }
  }

  closed(): void {
    // Requests end with their connection; relays don't.
    for (const controller of this.#inflight.values()) controller.abort();
    this.#inflight.clear();
  }

  #hello(message: Record<string, unknown>): void {
    const versions = message.versions;
    if (message.type !== "hello" || !Array.isArray(versions) || !versions.every(Number.isInteger)) {
      this.#refuse("bad-params", "the first message must be hello");
      return;
    }
    // The newest version both sides speak.
    const version = [...this.#host.versions]
      .sort((a, b) => b - a)
      .find((candidate) => (versions as number[]).includes(candidate));
    if (version === undefined) {
      this.#refuse(
        "unsupported-version",
        `this hostd speaks ${this.#host.versions.join(", ")}; the hub speaks ${versions.join(", ")}`,
      );
      return;
    }
    this.#version = version;
    this.#send({ type: "welcome", protocolVersion: version, hostdHash: this.#host.hostdHash });
  }

  #refuse(code: HostdErrorCode, message: string): void {
    this.#send({ type: "refused", error: { code, message } });
    // Sent first, then closed, so the hub reads why.
    setImmediate(() => setImmediate(this.#close));
  }

  #request(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
    const fail = (code: HostdErrorCode, text: string): void =>
      this.#send({ type: "error", id, error: { code, message: text } });
    if (this.#inflight.has(id)) {
      fail("bad-params", `request ${id} is still running`);
      return;
    }
    const op = message.op;
    if (!isHostdOp(op)) {
      fail("unknown-op", `no operation ${JSON.stringify(op)}`);
      return;
    }
    const controller = new AbortController();
    this.#inflight.set(id, controller);
    const ctx: OpContext = {
      signal: controller.signal,
      protocolVersion: this.#version ?? PROTOCOL_VERSION,
      stream: (item) => {
        if (this.#inflight.get(id) === controller) this.#send({ type: "stream", id, item });
      },
    };
    this.#host
      .run(op, message.params, ctx)
      .then(
        (result) => {
          if (this.#inflight.get(id) === controller) this.#send({ type: "result", id, result });
        },
        (error: unknown) => {
          if (this.#inflight.get(id) !== controller) return;
          const failure =
            error instanceof HostdFailure
              ? error
              : new HostdFailure("failed", error instanceof Error ? error.message : String(error));
          fail(failure.code, failure.message);
        },
      )
      .finally(() => {
        if (this.#inflight.get(id) === controller) this.#inflight.delete(id);
      });
  }
}
