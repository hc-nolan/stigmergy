// A connection between a hub and the fake hostd with no transport under it. Every message
// crosses as JSON text, as it would over any real transport, and is checked against
// MAX_FRAME_BYTES on the way. A transport chosen later wraps this: it moves the same text.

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

/**
 * A connected pair. `hostd` is built with a `send` that delivers to the hub; the hub's sends go
 * to `hostd.receive`. Delivery is asynchronous both ways, as it is on a real wire.
 */
export function connectPair(
  hostd: (send: (message: unknown) => void, close: () => void) => HostdSide,
): HubConnection {
  const inbox = new Queue<HelloReply | HostdToHub>();
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    inbox.end();
    setImmediate(() => side.closed());
  };
  const side = hostd((message) => {
    if (closed) return;
    // A fake that breaks the limit is a bug in the fake: fail the test loudly, not quietly.
    const text = encodeMessage(message);
    setImmediate(() => {
      if (!closed) inbox.push(JSON.parse(text) as HelloReply | HostdToHub);
    });
  }, close);
  return {
    send(message) {
      if (closed) throw new Error("connection closed");
      const text = encodeMessage(message);
      setImmediate(() => {
        if (!closed) side.receive(text);
      });
    },
    messages: inbox,
    close,
    get closed() {
      return closed;
    },
  };
}
