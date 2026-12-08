// The hub's end of a hostd connection: handshake with the token, then one `request` per operation
// with its stream items and its single result, cancellable by id. It adds nothing to the protocol.

import { connect } from "node:net";
import {
  type HelloReply,
  type HostdError,
  type HostdOp,
  type HostdParams,
  type HostdResult,
  type HostdStreamItem,
  type HostdToHub,
  supportedProtocolVersions,
} from "@stigmergy-dev/protocol";
import { type HubConnection, Queue, wireConnection } from "./connection.ts";

/** A request hostd answered with an error. */
export class HostdCallError extends Error {
  readonly code: HostdError["code"];

  constructor(error: HostdError) {
    super(`${error.code}: ${error.message}`);
    this.code = error.code;
  }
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
    void this.#pump(settle);
  }

  /** hostd's answer to the hello. */
  get reply(): Promise<HelloReply> {
    return this.#reply;
  }

  /** The version hostd agreed to speak, once it has welcomed us. */
  get protocolVersion(): number | undefined {
    return this.#welcome?.protocolVersion;
  }

  /** Dial `host:port` (hostd's `url`), authenticate, and fail unless hostd welcomed us. */
  static async connect(
    url: string,
    token: string,
    versions: number[] = supportedProtocolVersions(),
  ): Promise<HostdClient> {
    const { hostname, port } = new URL(url.includes("://") ? url : `tcp://${url}`);
    const socket = connect({ host: hostname, port: Number(port) });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.off("error", () => {});
    return HostdClient.open(wireConnection(socket), versions, token);
  }

  /** Connect over a connection that already exists, and fail unless hostd welcomed us. */
  static async open(
    connection: HubConnection,
    versions?: number[],
    token?: string,
  ): Promise<HostdClient> {
    const client = new HostdClient(connection, versions, token);
    const reply = await client.reply;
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
