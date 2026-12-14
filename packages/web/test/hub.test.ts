// The client's connection, without a hub: a fake socket and a fake token endpoint. What matters
// here is what a caller sees when the connection goes away mid-request — a refusal it can act on,
// never a promise that never settles.

import type { SessionId } from "@stigmergy-dev/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { HubClient } from "../src/lib/hub.svelte.ts";

type Listener = (event: unknown) => void;

/** The smallest WebSocket the client uses: send, the three listeners, and a way to fire them. */
class FakeSocket {
  static readonly made: FakeSocket[] = [];
  /** The constants the client reads off the constructor. */
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly #listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeSocket.made.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const held = this.#listeners.get(type) ?? [];
    held.push(listener);
    this.#listeners.set(type, held);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  fire(type: string, event: unknown = {}): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }

  /** The hub accepted the socket. */
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.fire("open");
  }

  /** The hub went away. */
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.fire("close");
  }

  /** Answer the newest request with a frame the client is waiting for. */
  answer(frame: Record<string, unknown>): void {
    this.fire("message", { data: JSON.stringify(frame) });
  }
}

const SESSION = "box:11111111-1111-4111-8111-111111111111" as SessionId;

/** The socket the client just made. `connect` reads the token first, so it appears a tick later. */
async function nextSocket(): Promise<FakeSocket> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const socket = FakeSocket.made.at(-1);
    if (socket !== undefined) return socket;
    await new Promise((done) => setTimeout(done, 1));
  }
  throw new Error("the client opened no socket");
}

/** A connected client, over a socket the test drives. */
async function connected(): Promise<{ client: HubClient; socket: FakeSocket }> {
  const client = new HubClient();
  const opening = client.connect();
  const socket = await nextSocket();
  socket.open();
  await opening;
  expect(client.connection).toBe("open");
  return { client, socket };
}

beforeEach(() => {
  FakeSocket.made.length = 0;
  Object.assign(globalThis, {
    WebSocket: FakeSocket,
    location: { protocol: "http:", host: "hub.test" },
    fetch: async () => new Response("a-token\n", { status: 200 }),
  });
});

describe("a request in flight when the hub goes away", () => {
  it("comes back as a refusal, so a composer stops sending", async () => {
    const { client, socket } = await connected();

    // Sent, not answered: the hub owns the reply.
    const sending = client.command(SESSION, { type: "prompt", text: "hello" });
    expect(socket.sent.filter((line) => line.includes('"command"'))).toHaveLength(1);

    socket.close();
    await expect(sending).resolves.toBe(false);
    expect(client.connection).toBe("closed");
    // The caller can say why, in the words the operator sees.
    expect(client.problem).toContain("closed the connection");
  });

  it("leaves nothing waiting, and says so for every later command", async () => {
    const { client, socket } = await connected();
    socket.close();

    await expect(client.command(SESSION, { type: "prompt", text: "again" })).resolves.toBe(false);
    expect(client.problem).toBe("this page is not connected to the hub");
  });

  it("does not confuse a hello refusal — which carries id 0 — with a request", async () => {
    const client = new HubClient();
    const opening = client.connect();
    const socket = await nextSocket();
    // The hub refuses the token and closes; nothing was awaited, and the reason is kept.
    socket.open();
    socket.answer({ type: "error", id: 0, error: { code: "unauthorized", message: "bad token" } });
    await opening;
    expect(client.error).toBe("bad token");
  });
});

describe("what a session's agent offers", () => {
  it("keeps the options frame it is sent, per session", async () => {
    const { client, socket } = await connected();
    expect(client.options(SESSION)).toEqual({ models: [], thinkingLevels: [] });

    socket.answer({
      type: "options",
      sessionId: SESSION,
      models: [{ value: "fake/other-model", label: "Other" }],
      thinkingLevels: ["off", "low"],
    });
    expect(client.options(SESSION)).toEqual({
      models: [{ value: "fake/other-model", label: "Other" }],
      thinkingLevels: ["off", "low"],
    });
    // A session this client has heard nothing about has no lists, which its pickers show honestly.
    expect(client.options("box:22222222-2222-4222-8222-222222222222" as SessionId)).toEqual({
      models: [],
      thinkingLevels: [],
    });
  });

  it("asks the hub for a harness's models, and keeps the answer for the sheet", async () => {
    const { client, socket } = await connected();
    const asking = client.models("pi");
    const sent = JSON.parse(socket.sent.at(-1) ?? "{}") as { type?: string; harness?: string };
    expect(sent).toMatchObject({ type: "models", harness: "pi" });

    socket.answer({
      type: "models",
      id: (JSON.parse(socket.sent.at(-1) ?? "{}") as { id: number }).id,
      items: [{ value: "fake/fake-model", label: "Fake" }],
    });
    await expect(asking).resolves.toEqual([{ value: "fake/fake-model", label: "Fake" }]);
    expect(client.harnessModels("pi")).toEqual([{ value: "fake/fake-model", label: "Fake" }]);
    expect(client.harnessModels("claude")).toEqual([]);
  });
});
