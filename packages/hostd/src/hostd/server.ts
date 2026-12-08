// hostd's socket: the hub's only way into a host.
//
// Loopback only, and the token in the handshake is the whole of the access control — a host that
// runs `exec` is a shell, so there is nothing else to check (ADR 0021). One connection per hub
// carries every request, multiplexed by id, and a streaming request (a `relay.read` follow, an
// `exec`, an `fs.watch`) ends when it is cancelled or its connection closes.

import { timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import {
  type ContentHash,
  type HostdError,
  type HostdOp,
  MAX_FRAME_BYTES,
  negotiateProtocolVersion,
  supportedProtocolVersions,
} from "@stigmergy-dev/protocol";
import { HostdFailure } from "../failure.ts";
import { encodeMessage } from "./connection.ts";
import type { OpContext } from "./ops.ts";

/** What the server asks the daemon to do. The daemon answers or throws a `HostdFailure`. */
export type HostdOperations = (op: HostdOp, params: unknown, ctx: OpContext) => Promise<unknown>;

export interface HostdServerOptions {
  operations: HostdOperations;
  protocolVersion: number;
  hostdHash: ContentHash;
  token: string;
  /** Bind address. Loopback by default; the hub reaches it through `ssh -L` (ADR 0019). */
  host?: string;
  /** 0 picks a free port, which is what a locally spawned hostd wants. */
  port?: number;
}

interface Connection {
  socket: Socket;
  welcomed: boolean;
  inflight: Map<number, AbortController>;
}

export class HostdServer {
  readonly port: number;
  readonly host: string;
  readonly #options: HostdServerOptions;
  readonly #server: Server;
  readonly #connections = new Set<Connection>();
  #closing = false;

  private constructor(server: Server, host: string, port: number, options: HostdServerOptions) {
    this.#server = server;
    this.host = host;
    this.port = port;
    this.#options = options;
  }

  static async listen(options: HostdServerOptions): Promise<HostdServer> {
    const server = createServer();
    const host = options.host ?? "127.0.0.1";
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, host, () => {
        server.off("error", reject);
        const address = server.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });
    const listener = new HostdServer(server, host, port, options);
    server.on("connection", (socket) => listener.#accept(socket));
    return listener;
  }

  /** What the descriptor advertises and the hub dials. */
  get url(): string {
    return `tcp://${this.host}:${this.port}`;
  }

  get connections(): number {
    return this.#connections.size;
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    for (const connection of this.#connections) {
      for (const inflight of connection.inflight.values()) inflight.abort();
      connection.socket.end();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const connection of this.#connections) connection.socket.destroy();
    this.#connections.clear();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #accept(socket: Socket): void {
    const connection: Connection = { socket, welcomed: false, inflight: new Map() };
    this.#connections.add(connection);
    let pending = Buffer.alloc(0);

    // Senders own the limit (ADR 0009): a message that does not fit is refused here, because the
    // hub would otherwise drop the connection and every request multiplexed on it.
    const send = (message: unknown): boolean => {
      if (socket.destroyed || !socket.writable) return false;
      try {
        socket.write(`${encodeMessage(message)}\n`);
        return true;
      } catch {
        return false;
      }
    };
    const fail = (id: number, error: HostdError): void => {
      send({ type: "error", id, error: { code: error.code, message: error.message } });
    };

    const done = (): void => {
      for (const inflight of connection.inflight.values()) inflight.abort();
      connection.inflight.clear();
      this.#connections.delete(connection);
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
        if (!connection.welcomed) {
          if (!this.#greet(connection, send, message)) return;
          continue;
        }
        void this.#handle(connection, send, fail, message);
      }
    });
  }

  /** The hello, with the token. False when the connection has to close. */
  #greet(connection: Connection, send: (message: unknown) => void, message: unknown): boolean {
    const hello = message as { type?: unknown; versions?: unknown; token?: unknown } | undefined;
    const refuse = (error: HostdError): false => {
      send({ type: "refused", error });
      connection.socket.end();
      return false;
    };
    if (hello?.type !== "hello" || !Array.isArray(hello.versions)) {
      return refuse({ code: "bad-params", message: "expected hello" });
    }
    const versions = hello.versions.filter((value): value is number => typeof value === "number");
    const agreed = negotiateProtocolVersion(versions, this.#options.protocolVersion);
    if (agreed === undefined) {
      return refuse({
        code: "unsupported-version",
        message: `none of ${versions.join(", ")} with ${supportedProtocolVersions(
          this.#options.protocolVersion,
        ).join(", ")}`,
      });
    }
    if (!this.#authorised(hello.token)) {
      return refuse({ code: "unauthorized", message: "the token is missing or wrong" });
    }
    connection.welcomed = true;
    send({ type: "welcome", protocolVersion: agreed, hostdHash: this.#options.hostdHash });
    return true;
  }

  #authorised(token: unknown): boolean {
    if (typeof token !== "string") return false;
    const expected = Buffer.from(this.#options.token, "utf8");
    const given = Buffer.from(token, "utf8");
    // Compare in constant time, and never let the length decide early.
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async #handle(
    connection: Connection,
    send: (message: unknown) => boolean,
    fail: (id: number, error: HostdError) => void,
    message: unknown,
  ): Promise<void> {
    const request = message as { type?: unknown; id?: unknown; op?: unknown; params?: unknown };
    if (typeof request.id !== "number" || !Number.isInteger(request.id)) {
      fail(0, { code: "bad-params", message: "a request needs an integer id" });
      return;
    }
    const id = request.id;
    if (request.type === "cancel") {
      connection.inflight.get(id)?.abort();
      return;
    }
    if (request.type !== "request") {
      fail(id, { code: "bad-params", message: "expected request or cancel" });
      return;
    }
    if (connection.inflight.has(id)) {
      fail(id, { code: "bad-params", message: `id ${id} is already in flight` });
      return;
    }
    if (typeof request.op !== "string") {
      fail(id, { code: "bad-params", message: "op must be a name" });
      return;
    }
    const abort = new AbortController();
    connection.inflight.set(id, abort);
    try {
      const result = await this.#options.operations(request.op as HostdOp, request.params ?? {}, {
        signal: abort.signal,
        stream: (item) => {
          if (send({ type: "stream", id, item })) return;
          // Too big to send: stop the operation and let the answer say why.
          abort.abort();
        },
        protocolVersion: this.#options.protocolVersion,
      });
      // A sender owns the limit (ADR 0009). An answer that does not fit is an error the caller can
      // read, never a message quietly dropped on a connection it shares with every other request.
      if (!send({ type: "result", id, result: result ?? null })) {
        fail(id, {
          code: "too-large",
          message: "the answer is over MAX_FRAME_BYTES; ask for less of it",
        });
      }
    } catch (error) {
      const failure =
        error instanceof HostdFailure
          ? error
          : new HostdFailure("failed", error instanceof Error ? error.message : String(error));
      fail(id, { code: failure.code, message: failure.message });
    } finally {
      connection.inflight.delete(id);
    }
  }
}
