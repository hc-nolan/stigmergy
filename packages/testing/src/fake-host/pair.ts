// An in-memory connection pair, so a test can drive the hub's real client against the fake hostd
// without a socket. The messages and their limits are the real ones: only the wire is absent.

import { encodeMessage, type HostdSide, type HubConnection, Queue } from "@stigmergy-dev/hostd";
import type { HelloReply, HostdToHub } from "@stigmergy-dev/protocol";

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
