// The relay's socket: one local, same-user channel that hostd speaks.
//
// It carries the hostd protocol's envelope (hello, then request / cancel answered by stream items
// and one result or error) and nothing else. The socket's mode is the authentication: 0700 on the
// directory, 0600 on the socket, no port and no token, because this hop is never tunnelled.

import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  type ContentHash,
  type HostdError,
  MAX_FRAME_BYTES,
  negotiateProtocolVersion,
  type RawChunk,
  supportedProtocolVersions,
} from "@stigmergy-dev/protocol";
import { badParams, HostdFailure } from "../failure.ts";
import type { AgentRelay } from "./agent.ts";

export interface RelayServerOptions {
  socketPath: string;
  protocolVersion: number;
  hostdHash: ContentHash;
  agent: AgentRelay;
  /** Called when the number of attached peers changes: the idle reap and SIGTERM both need it. */
  onClients?: (count: number) => void;
}

/** One request in flight: `read` follows until it is cancelled or the connection closes. */
interface InFlight {
  abort: AbortController;
}

export class RelayServer {
  readonly socketPath: string;
  readonly #options: RelayServerOptions;
  readonly #server: Server;
  readonly #connections = new Set<Socket>();
  readonly #inflight = new Map<Socket, Map<number, InFlight>>();
  #closed = false;

  private constructor(server: Server, options: RelayServerOptions) {
    this.#server = server;
    this.#options = options;
    this.socketPath = options.socketPath;
  }

  /** Listen before anyone can find it: the descriptor that names this socket comes after. */
  static async listen(options: RelayServerOptions): Promise<RelayServer> {
    rmSync(options.socketPath, { force: true });
    const server = createServer();
    const relay = new RelayServer(server, options);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // Only this user may talk to the agent through it.
    chmodSync(options.socketPath, 0o600);
    server.on("connection", (socket) => relay.#accept(socket));
    return relay;
  }

  /** How many peers are attached: what the idle reap waits for. */
  get clients(): number {
    return this.#connections.size;
  }

  /**
   * Stop listening and let the peers that are already connected finish reading what was written:
   * a `stop` answer, or the records of the last turn. Destroying them instead would truncate the
   * reply that told the other end why the session ended.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const request of this.#inflight.values()) {
      for (const inflight of request.values()) inflight.abort.abort();
    }
    // A cancelled read answers with where it stopped, so give those answers a turn to be written
    // before the sockets are ended.
    await new Promise((resolve) => setImmediate(resolve));
    const ended = [...this.#connections].map(
      (socket) =>
        new Promise<void>((resolve) => {
          socket.once("close", () => resolve());
          socket.end();
        }),
    );
    await Promise.race([Promise.all(ended), new Promise((resolve) => setTimeout(resolve, 200))]);
    for (const socket of this.#connections) socket.destroy();
    this.#connections.clear();
    this.#inflight.clear();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    rmSync(this.socketPath, { force: true });
  }

  #accept(socket: Socket): void {
    this.#connections.add(socket);
    this.#inflight.set(socket, new Map());
    this.#options.onClients?.(this.#connections.size);
    let pending = Buffer.alloc(0);
    let greeted = false;
    const send = (message: unknown): void => {
      if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`);
    };
    const fail = (id: number, error: HostdError): void => send({ type: "error", id, error });
    const done = (): void => {
      for (const request of this.#inflight.get(socket)?.values() ?? []) request.abort.abort();
      this.#inflight.delete(socket);
      this.#connections.delete(socket);
      this.#options.onClients?.(this.#connections.size);
    };
    socket.on("close", done);
    socket.on("error", done);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
        const line = pending.subarray(0, newline).toString("utf8");
        pending = pending.subarray(newline + 1);
        let message: unknown;
        try {
          message = JSON.parse(line) as unknown;
        } catch {
          fail(0, { code: "bad-params", message: "not JSON" });
          socket.destroy();
          return;
        }
        if (!greeted) {
          greeted = this.#greet(socket, send, message);
          if (!greeted) return;
          continue;
        }
        void this.#handle(socket, send, fail, message);
      }
    });
  }

  /** The first message: every version the peer speaks. False when the socket must close. */
  #greet(socket: Socket, send: (message: unknown) => void, message: unknown): boolean {
    const hello = message as { type?: unknown; versions?: unknown } | undefined;
    if (hello?.type !== "hello" || !Array.isArray(hello.versions)) {
      send({ type: "refused", error: { code: "bad-params", message: "expected hello" } });
      socket.end();
      return false;
    }
    const versions = hello.versions.filter((value): value is number => typeof value === "number");
    const agreed = negotiateProtocolVersion(versions, this.#options.protocolVersion);
    if (agreed === undefined) {
      send({
        type: "refused",
        error: {
          code: "unsupported-version",
          message: `none of ${versions.join(", ")} with ${supportedProtocolVersions(
            this.#options.protocolVersion,
          ).join(", ")}`,
        },
      });
      socket.end();
      return false;
    }
    send({
      type: "welcome",
      protocolVersion: agreed,
      hostdHash: this.#options.hostdHash,
    });
    return true;
  }

  async #handle(
    socket: Socket,
    send: (message: unknown) => void,
    fail: (id: number, error: HostdError) => void,
    message: unknown,
  ): Promise<void> {
    const request = message as { type?: unknown; id?: unknown; op?: unknown; params?: unknown };
    if (typeof request.id !== "number" || !Number.isInteger(request.id)) {
      fail(0, { code: "bad-params", message: "a request needs an integer id" });
      return;
    }
    const id = request.id;
    const requests = this.#inflight.get(socket);
    if (!requests) return;
    if (request.type === "cancel") {
      requests.get(id)?.abort.abort();
      return;
    }
    if (request.type !== "request") {
      fail(id, { code: "bad-params", message: "expected request or cancel" });
      return;
    }
    if (requests.has(id)) {
      fail(id, { code: "bad-params", message: `id ${id} is already in flight` });
      return;
    }
    const params = (request.params ?? {}) as Record<string, unknown>;
    const inflight: InFlight = { abort: new AbortController() };
    requests.set(id, inflight);
    try {
      const result = await this.#dispatch(request.op, params, inflight, (item) =>
        send({ type: "stream", id, item }),
      );
      send({ type: "result", id, result });
    } catch (error) {
      const failure =
        error instanceof HostdFailure
          ? error
          : new HostdFailure("failed", error instanceof Error ? error.message : String(error));
      fail(id, { code: failure.code, message: failure.message });
    } finally {
      requests.delete(id);
    }
  }

  async #dispatch(
    op: unknown,
    params: Record<string, unknown>,
    inflight: InFlight,
    stream: (item: RawChunk) => void,
  ): Promise<unknown> {
    const agent = this.#options.agent;
    switch (op) {
      case "info":
        return agent.info();
      case "input": {
        const frame = params.frame;
        if (typeof frame !== "string") throw badParams("frame is a string");
        const encoding = params.encoding;
        if (encoding !== undefined && encoding !== "base64") throw badParams("unknown encoding");
        return {
          offset: agent.input(frame, encoding, params.more === true, params.unlogged === true),
        };
      }
      case "stop":
        return { stopped: await agent.stop() };
      case "read": {
        const after = params.after;
        if (typeof after !== "number" || !Number.isInteger(after) || after < 0) {
          throw badParams("after is a non-negative integer byte offset");
        }
        const next = await agent.read(after, params.follow === true, inflight.abort.signal, stream);
        return { next };
      }
      default:
        throw new HostdFailure("unknown-op", `the relay has no ${String(op)}`);
    }
  }
}
