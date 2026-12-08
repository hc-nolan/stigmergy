// What the hub and hostd move between them: JSON text, one message per line, checked against
// MAX_FRAME_BYTES by its sender. It is deliberately transport-free — the real hop is a loopback
// socket (ADR 0021) and a test's fake host is an in-memory pair — so both sides' behaviour is the
// same code either way.

import type { Socket } from "node:net";
import {
  type Hello,
  type HelloReply,
  type HostdToHub,
  type HubToHostd,
  MAX_FRAME_BYTES,
} from "@stigmergy-dev/protocol";

/** What the hub holds. */
export interface HubConnection {
  /** Throws a RangeError for a message over `MAX_FRAME_BYTES`: the sender owns the limit. */
  send(message: Hello | HubToHostd): void;
  /**
   * Everything hostd sent, in order, from the moment the connection exists, so nothing is lost
   * between connecting and starting to read. Ends when the connection closes. One reader.
   */
  readonly messages: AsyncIterable<HelloReply | HostdToHub>;
  close(): void;
  readonly closed: boolean;
}

/** JSON text of a message, or a RangeError if it is over `MAX_FRAME_BYTES`. */
export function encodeMessage(message: unknown): string {
  const text = JSON.stringify(message);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_FRAME_BYTES) {
    throw new RangeError(`message of ${bytes} bytes is over MAX_FRAME_BYTES (${MAX_FRAME_BYTES})`);
  }
  return text;
}

/** An unbounded queue read by one async iterator. */
export class Queue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  #waiter: ((result: IteratorResult<T>) => void) | undefined;
  #ended = false;

  push(item: T): void {
    if (this.#ended) return;
    const waiter = this.#waiter;
    if (waiter) {
      this.#waiter = undefined;
      waiter({ value: item, done: false });
    } else this.#items.push(item);
  }

  end(): void {
    this.#ended = true;
    const waiter = this.#waiter;
    this.#waiter = undefined;
    waiter?.({ value: undefined, done: true });
  }

  get ended(): boolean {
    return this.#ended;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.#waiter = resolve;
        });
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** hostd's side of a connection: what it is told, and how it answers. */
export interface HostdSide {
  receive(text: string): void;
  closed(): void;
}

/** One end of a socket as a connection: newline-delimited JSON, bounded on the way out. */
export function wireConnection(socket: Socket): HubConnection {
  const inbox = new Queue<HelloReply | HostdToHub>();
  let closed = false;
  let pending = Buffer.alloc(0);
  const close = (): void => {
    if (closed) return;
    closed = true;
    inbox.end();
    socket.destroy();
  };
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    pending = Buffer.concat([pending, chunk]);
    // A peer that never sends a newline must not grow this without bound.
    if (pending.length > MAX_FRAME_BYTES) {
      close();
      return;
    }
    for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
      const line = pending.subarray(0, newline).toString("utf8");
      pending = pending.subarray(newline + 1);
      try {
        inbox.push(JSON.parse(line) as HelloReply | HostdToHub);
      } catch {
        close();
        return;
      }
    }
  });
  socket.on("close", close);
  socket.on("error", close);
  return {
    send(message) {
      if (closed) throw new Error("connection closed");
      socket.write(`${encodeMessage(message)}\n`);
    },
    messages: inbox,
    close,
    get closed() {
      return closed;
    },
  };
}
