import { MAX_FRAME_BYTES, PROTOCOL_VERSION } from "@stigmergy-dev/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeMessage,
  FAKE_HOSTD_HASH,
  FakeHost,
  type FakeHostOptions,
  HostdTestClient,
  type Isolation,
  isolate,
} from "../src/index.ts";

let iso: Isolation;
let host: FakeHost;

afterEach(async () => {
  await host?.close();
  await iso?.cleanup();
});

function fresh(options: Partial<FakeHostOptions> = {}): FakeHost {
  iso = isolate();
  host = FakeHost.forIsolation(iso, options);
  return host;
}

describe("the fake hostd's handshake", () => {
  it("welcomes a hub with the newest version both speak, and its hash", async () => {
    fresh({ versions: [1, 2] });
    const client = new HostdTestClient(host.connect(), [3, 2, 1]);
    expect(await client.reply).toEqual({
      type: "welcome",
      protocolVersion: 2,
      hostdHash: FAKE_HOSTD_HASH,
    });
  });

  it("refuses a hub it shares no version with, and closes", async () => {
    fresh({ versions: [1] });
    const connection = host.connect();
    const client = new HostdTestClient(connection, [3, 2]);
    expect(await client.reply).toMatchObject({
      type: "refused",
      error: { code: "unsupported-version" },
    });
    await expect.poll(() => connection.closed).toBe(true);
  });

  it("refuses a first message that is not hello", async () => {
    fresh();
    const connection = host.connect();
    connection.send({ type: "cancel", id: 1 });
    const iterator = connection.messages[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({
      type: "refused",
      error: { code: "bad-params" },
    });
  });

  it("keeps what hostd sent before the hub started reading", async () => {
    fresh();
    const connection = host.connect();
    connection.send({ type: "hello", versions: [PROTOCOL_VERSION] });
    connection.send({ type: "request", id: 1, op: "relay.list", params: {} });
    // Nobody reads for a while: the replies must wait, not be dropped.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const seen: unknown[] = [];
    for await (const message of connection.messages) {
      seen.push(message);
      if (seen.length === 2) break;
    }
    expect(seen).toEqual([
      { type: "welcome", protocolVersion: PROTOCOL_VERSION, hostdHash: FAKE_HOSTD_HASH },
      { type: "result", id: 1, result: [] },
    ]);
  });
});

describe("the fake hostd's requests", () => {
  it("answers each request with exactly one result or error", async () => {
    fresh();
    const client = await HostdTestClient.open(host.connect());
    expect(await client.call("relay.list", {})).toEqual([]);
    await expect(client.call("relay.stop", { sessionId: "desk:nope" as never })).rejects.toThrow(
      "bad-params",
    );
    await expect(
      client.call("relay.stop", { sessionId: "desk:0b9e7c1a-3f2d-4c5e-8a7b-1c2d3e4f5a6b" }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("refuses an unknown op and a reused id", async () => {
    fresh();
    const connection = host.connect();
    const client = await HostdTestClient.open(connection);
    await expect(client.call("relay.history" as never, {} as never)).rejects.toMatchObject({
      code: "unknown-op",
    });
    // Two requests with one id: the second is refused while the first runs.
    const watching = client.request("fs.watch", { path: iso.home });
    connection.send({ type: "request", id: watching.id, op: "relay.list", params: {} });
    // The refusal carries the reused id, so it lands on the request that owns it.
    await expect(watching.result).rejects.toMatchObject({ code: "bad-params" });
    watching.cancel();
  });

  it("refuses to send a message over MAX_FRAME_BYTES", () => {
    expect(() => encodeMessage({ data: "x".repeat(MAX_FRAME_BYTES) })).toThrow(RangeError);
    fresh();
    const connection = host.connect();
    expect(() =>
      connection.send({
        type: "request",
        id: 1,
        op: "relay.input",
        params: { sessionId: "a:b" as never, frame: "x".repeat(MAX_FRAME_BYTES) },
      }),
    ).toThrow(RangeError);
  });

  it("ends a streaming request when it is cancelled, then sends its result", async () => {
    fresh();
    const client = await HostdTestClient.open(host.connect());
    const watching = client.request("fs.watch", { path: iso.home });
    await new Promise((resolve) => setTimeout(resolve, 20));
    watching.cancel();
    expect(await watching.result).toBeNull();
  });
});
