// The hub's end of a hostd connection: handshake with the token, then one `request` per operation
// with its stream items and its single result, cancellable by id. It adds nothing to the protocol.

import { connect } from "node:net";
import {
  type ContentHash,
  type HelloReply,
  type HostdError,
  type HostdOp,
  type HostdParams,
  type HostdResult,
  type HostdStreamItem,
  type HostdToHub,
  supportedProtocolVersions,
} from "@stigmergy-dev/protocol";
import { HostdFailure } from "../failure.ts";
import { type HubConnection, Queue, wireConnection } from "./connection.ts";

/** A request hostd answered with an error. */
export class HostdCallError extends Error {
  readonly code: HostdError["code"];

  constructor(error: HostdError) {
    super(`${error.code}: ${error.message}`);
    this.code = error.code;
  }
}

/** How a dial is made: what it offers, what it presents, and how long it may take. */
export interface DialOptions {
  /** The protocol versions to offer. Default: every version this build speaks. */
  versions?: number[];
  /** The token the `hello` presents; hostd is a shell with a socket, so this is the whole of it. */
  token?: string;
  /**
   * One deadline for the whole dial — the TCP connect and the hello reply together. Absent, the
   * dial waits as long as the peer does, which only a connection that already exists can afford.
   */
  timeoutMs?: number;
}

export interface PendingRequest<Op extends HostdOp> {
  id: number;
  /** The items streamed before the result, ending when the request does. */
  items: AsyncIterable<HostdStreamItem<Op>>;
  /** The result, or a HostdCallError. */
  result: Promise<HostdResult<Op>>;
  cancel(): void;
}

export class HostdClient {
  readonly connection: HubConnection;
  readonly #requests = new Map<
    number,
    { items: Queue<unknown>; resolve(value: unknown): void; reject(error: Error): void }
  >();
  #ids = 0;
  #reply: Promise<HelloReply>;
  #closed: Promise<void>;
  #settleClosed: () => void = () => {};
  #welcome: Extract<HelloReply, { type: "welcome" }> | undefined;

  constructor(
    connection: HubConnection,
    versions: number[] = supportedProtocolVersions(),
    token?: string,
  ) {
    this.connection = connection;
    connection.send({ type: "hello", versions, ...(token === undefined ? {} : { token }) });
    let settle!: (reply: HelloReply) => void;
    this.#reply = new Promise((resolve) => {
      settle = resolve;
    });
    this.#closed = new Promise((resolve) => {
      this.#settleClosed = resolve;
    });
    void this.#pump(settle);
  }

  /** hostd's answer to the hello. */
  get reply(): Promise<HelloReply> {
    return this.#reply;
  }

  /** Resolves when the connection has ended, whatever ended it: either side closing or a `close()`. */
  get closed(): Promise<void> {
    return this.#closed;
  }

  /** The version hostd agreed to speak, once it has welcomed us. */
  get protocolVersion(): number | undefined {
    return this.#welcome?.protocolVersion;
  }

  /** The content hash of the bundle hostd welcomed us as. */
  get hostdHash(): ContentHash | undefined {
    return this.#welcome?.hostdHash;
  }

  /**
   * Dial `host:port` (hostd's `url`), authenticate, and fail unless hostd welcomed us. A dial
   * carries one deadline over both halves: a peer that accepts the connection and then never
   * answers the hello must fail the dial, not hold the caller forever.
   */
  static async connect(
    url: string,
    token: string,
    options: DialOptions = {},
  ): Promise<HostdClient> {
    const { hostname, port } = new URL(url.includes("://") ? url : `tcp://${url}`);
    const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
    const socket = connect({ host: hostname, port: Number(port) });
    await bounded(
      new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      }),
      left(deadline),
      (ms) => `${url} did not accept a connection within ${ms} ms`,
      () => socket.destroy(),
    );
    socket.off("error", () => {});
    // What the connect did not spend is what the handshake has: one deadline over both halves.
    const remaining = left(deadline);
    return HostdClient.open(wireConnection(socket), {
      ...(options.versions === undefined ? {} : { versions: options.versions }),
      token,
      ...(remaining === undefined ? {} : { timeoutMs: remaining }),
    });
  }

  /** Connect over a connection that already exists, and fail unless hostd welcomed us. */
  static async open(connection: HubConnection, options: DialOptions = {}): Promise<HostdClient> {
    const client = new HostdClient(connection, options.versions, options.token);
    const reply = await bounded(
      client.reply,
      options.timeoutMs,
      (ms) => `hostd did not complete the handshake within ${ms} ms`,
      () => connection.close(),
    );
    if (reply.type !== "welcome") throw new HostdCallError(reply.error);
    client.#welcome = reply;
    return client;
  }

  request<Op extends HostdOp>(op: Op, params: HostdParams<Op>): PendingRequest<Op> {
    this.#ids += 1;
    const id = this.#ids;
    const items = new Queue<unknown>();
    const result = new Promise<unknown>((resolve, reject) => {
      this.#requests.set(id, { items, resolve, reject });
    });
    // A caller that only reads items must not see an unhandled rejection.
    result.catch(() => {});
    this.connection.send({ type: "request", id, op, params } as never);
    return {
      id,
      items: items as AsyncIterable<HostdStreamItem<Op>>,
      result: result as Promise<HostdResult<Op>>,
      cancel: () => this.connection.send({ type: "cancel", id }),
    };
  }

  /** A request's result, ignoring anything it streams. */
  call<Op extends HostdOp>(op: Op, params: HostdParams<Op>): Promise<HostdResult<Op>> {
    return this.request(op, params).result;
  }

  /** A request's streamed items and its result, for one that ends on its own. */
  async collect<Op extends HostdOp>(
    op: Op,
    params: HostdParams<Op>,
  ): Promise<{ items: HostdStreamItem<Op>[]; result: HostdResult<Op> }> {
    const pending = this.request(op, params);
    const items: HostdStreamItem<Op>[] = [];
    for await (const item of pending.items) items.push(item);
    return { items, result: await pending.result };
  }

  close(): void {
    this.connection.close();
  }

  async #pump(hello: (reply: HelloReply) => void): Promise<void> {
    let welcomed = false;
    try {
      for await (const message of this.connection.messages) {
        if (!welcomed) {
          welcomed = true;
          hello(message as HelloReply);
          continue;
        }
        this.#route(message as HostdToHub);
      }
      const closed = new Error("connection closed");
      for (const request of this.#requests.values()) {
        request.items.end();
        request.reject(closed);
      }
      this.#requests.clear();
      if (!welcomed) hello({ type: "refused", error: { code: "failed", message: closed.message } });
    } finally {
      this.#settleClosed();
    }
  }

  #route(message: HostdToHub): void {
    const request = this.#requests.get(message.id);
    if (!request) return;
    if (message.type === "stream") {
      request.items.push(message.item);
      return;
    }
    this.#requests.delete(message.id);
    request.items.end();
    if (message.type === "result") request.resolve(message.result);
    else request.reject(new HostdCallError(message.error));
  }
}

/** What is left of a deadline, or `undefined` when there is none. */
function left(deadline: number | undefined): number | undefined {
  return deadline === undefined ? undefined : Math.max(0, deadline - Date.now());
}

/**
 * `promise`, or a `failed` refusal when `timeoutMs` passes first. The timer is always cleared, so
 * a dial that succeeded leaves no handle behind, and `onTimeout` runs before the refusal for
 * whatever the attempt still has to let go of.
 */
function bounded<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  what: (ms: number) => string,
  onTimeout: () => void,
): Promise<T> {
  if (timeoutMs === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new HostdFailure("failed", what(timeoutMs)));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
