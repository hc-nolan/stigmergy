// hostd's end of the relay socket. Nothing else dials a relay: the hub reaches it through hostd,
// so this is the only code that speaks the socket protocol's client side.
//
// A request's identity, its stream items and its single result are matched by id here, which keeps
// hostd's operations free of message plumbing: `read` yields records in log order and resolves with
// the offset to resume from, and a refusal throws `HostdFailure` with the code the relay chose.

import { connect, type Socket } from "node:net";
import {
  type HostdError,
  MAX_FRAME_BYTES,
  type RawChunk,
  type RelayCancel,
  type RelayHelloReply,
  type RelayInfo,
  type RelayOp,
  type RelayParams,
  type RelayRequest,
  type RelayResult,
  type RelayToHostd,
  supportedProtocolVersions,
} from "@stigmergy-dev/protocol";
import { HostdFailure } from "../failure.ts";

interface Pending {
  onStream: ((item: unknown) => void) | undefined;
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
}

export class RelayClient {
  readonly #socket: Socket;
  readonly #pending = new Map<number, Pending>();
  #protocolVersion: number;
  #nextId = 1;
  #closed = false;

  private constructor(socket: Socket) {
    this.#socket = socket;
    this.#protocolVersion = 0;
  }

  /**
   * Handshake, then the socket is usable. Rejects when the relay shares no version with this one;
   * the versions offered are this build's N and N-1, so a relay spawned by the hostd being replaced
   * is still readable.
   */
  static async connect(
    socketPath: string,
    versions: number[] = supportedProtocolVersions(),
  ): Promise<RelayClient> {
    const socket = connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const client = new RelayClient(socket);
    client.#listen();
    try {
      const welcome = await client.#hello(versions);
      client.#protocolVersion = welcome;
    } catch (error) {
      client.close();
      throw error;
    }
    return client;
  }

  /** The version the relay agreed to speak. */
  get protocolVersion(): number {
    return this.#protocolVersion;
  }

  /** Whether the socket is gone: a relay that ended, or one that was closed here. */
  get closed(): boolean {
    return this.#closed;
  }

  async info(): Promise<RelayInfo> {
    return this.#request("info", {});
  }

  /** Log one frame, or one part of it, before it reaches the agent. Returns the record's offset. */
  async input(
    frame: string,
    encoding?: "base64",
    more?: boolean,
    unlogged?: boolean,
  ): Promise<number> {
    if (this.#protocolVersion < 2 && (more === true || unlogged === true)) {
      throw new HostdFailure(
        "unsupported-version",
        `the relay speaks protocol ${this.#protocolVersion} and cannot take ${unlogged ? "an unlogged" : "a split"} frame`,
      );
    }
    const { offset } = await this.#request("input", {
      frame,
      ...(encoding ? { encoding } : {}),
      ...(more ? { more: true } : {}),
      ...(unlogged ? { unlogged: true } : {}),
    });
    return offset;
  }

  async stop(): Promise<boolean> {
    const { stopped } = await this.#request("stop", {});
    return stopped;
  }

  /**
   * Serve every record from `after`, following until `signal` aborts when `follow`. Resolves with
   * the offset to resume from, exactly as the relay reported it.
   */
  async read(
    after: number,
    follow: boolean,
    signal: AbortSignal,
    serve: (chunk: RawChunk) => void,
  ): Promise<number> {
    const id = this.#nextId++;
    const result = this.#expect(id, (item) => serve(item as RawChunk));
    this.#write({ type: "request", id, op: "read", params: { after, follow } } as RelayRequest);
    const cancel = (): void => this.#write({ type: "cancel", id } satisfies RelayCancel);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    try {
      const { next } = (await result) as { next: number };
      return next;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.destroy();
    this.#rejectAll("the client closed");
  }

  #request<Op extends RelayOp>(
    op: Op,
    params: RelayParams<Op>,
    onStream?: (item: unknown) => void,
  ): Promise<RelayResult<Op>> {
    const id = this.#nextId++;
    const result = this.#expect<RelayResult<Op>>(id, onStream);
    this.#write({ type: "request", id, op, params } as RelayRequest);
    return result;
  }

  #expect<T>(id: number, onStream?: (item: unknown) => void): Promise<T> {
    if (this.#closed) return Promise.reject(new HostdFailure("failed", "the client closed"));
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {
        onStream,
        resolve: resolve as (result: unknown) => void,
        reject,
      });
    });
  }

  async #hello(versions: number[]): Promise<number> {
    const answer = (await new Promise<unknown>((resolve, reject) => {
      this.#pending.set(0, { onStream: undefined, resolve, reject });
      this.#write({ type: "hello", versions });
    })) as { type?: unknown; protocolVersion?: unknown; error?: HostdError };
    if (answer?.type === "welcome" && typeof answer.protocolVersion === "number") {
      return answer.protocolVersion;
    }
    if (answer?.type === "refused") {
      throw new HostdFailure(
        answer.error?.code ?? "unsupported-version",
        answer.error?.message ?? "the relay refused this client",
      );
    }
    throw new HostdFailure("failed", "the relay did not answer hello");
  }

  #listen(): void {
    let pending = Buffer.alloc(0);
    this.#socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > MAX_FRAME_BYTES) {
        this.close();
        return;
      }
      for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
        const line = pending.subarray(0, newline).toString("utf8");
        pending = pending.subarray(newline + 1);
        let message: RelayToHostd;
        try {
          message = JSON.parse(line) as RelayToHostd;
        } catch {
          this.close();
          return;
        }
        this.#receive(message);
      }
    });
    this.#socket.on("close", () => {
      this.#closed = true;
      this.#rejectAll("the relay closed");
    });
    this.#socket.on("error", () => {
      this.#closed = true;
      this.#rejectAll("the relay closed");
    });
  }

  #receive(message: RelayToHostd | RelayHelloReply): void {
    // The handshake is the one exchange with no id: it is the first message, and there is one.
    if (message.type === "welcome" || message.type === "refused") {
      const first = this.#pending.get(0);
      if (!first) return;
      this.#pending.delete(0);
      first.resolve(message);
      return;
    }
    const id = (message as { id?: unknown }).id;
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    if (message.type === "stream") {
      pending.onStream?.(message.item);
      return;
    }
    this.#pending.delete(id);
    if (message.type === "error") {
      pending.reject(new HostdFailure(message.error.code, message.error.message));
      return;
    }
    pending.resolve(message.result);
  }

  #rejectAll(reason: string): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.reject(new HostdFailure("failed", reason));
    }
  }

  #write(message: unknown): void {
    if (this.#socket.destroyed || !this.#socket.writable) return;
    this.#socket.write(`${JSON.stringify(message)}\n`);
  }
}
