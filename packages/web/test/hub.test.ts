// The client's connection, without a hub: a fake socket and a fake token endpoint. What matters
// here is what a caller sees when the connection goes away mid-request — a refusal it can act on,
// never a promise that never settles.

import type { SessionId, StoredEvent } from "@stigmergy-dev/protocol";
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
  /** When set, replies to every message the way the hub would. */
  responder:
    | ((message: Record<string, unknown>) => Record<string, unknown> | undefined)
    | undefined;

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
    if (this.responder !== undefined) {
      const reply = this.responder(JSON.parse(data) as Record<string, unknown>);
      if (reply !== undefined) queueMicrotask(() => this.answer(reply));
    }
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

  it("hands a device notification frame to the page's handler", async () => {
    const { client, socket } = await connected();
    const seen: unknown[] = [];
    client.onNotify = (payload) => seen.push(payload);
    socket.answer({
      type: "notify",
      id: SESSION,
      title: "my-project",
      body: "waiting for you",
      tag: `session:${SESSION}`,
    });
    expect(seen).toEqual([
      {
        type: "notify",
        id: SESSION,
        title: "my-project",
        body: "waiting for you",
        tag: `session:${SESSION}`,
      },
    ]);
    expect(client.problem).toBeUndefined();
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

describe("signing in", () => {
  it("says hello with no token when the hub answers that the cookie is enough", async () => {
    Object.assign(globalThis, { fetch: async () => new Response(null, { status: 204 }) });
    const { socket } = await connected();
    expect(JSON.parse(socket.sent[0] ?? "{}")).toEqual({ type: "hello", token: "" });
  });

  it("goes to sign in, and back to this page, when the hub asks for it", async () => {
    const assigned: string[] = [];
    Object.assign(globalThis, {
      fetch: async () => new Response("https://hub.example.org/auth/login\n", { status: 401 }),
      location: {
        protocol: "https:",
        host: "hub.test",
        pathname: "/sessions/a",
        search: "?tab=1",
        assign: (url: string) => assigned.push(url),
      },
    });
    const client = new HubClient();
    await client.connect();
    expect(assigned).toEqual([
      `https://hub.example.org/auth/login?next=${encodeURIComponent("/sessions/a?tab=1")}`,
    ]);
    expect(FakeSocket.made).toEqual([]);
  });
});

describe("what a session's agent offers", () => {
  it("keeps the options frame it is sent, per session", async () => {
    const { client, socket } = await connected();
    expect(client.options(SESSION)).toEqual({ models: [], thinkingLevels: [], commands: [] });

    socket.answer({
      type: "options",
      sessionId: SESSION,
      models: [{ value: "fake/other-model", label: "Other" }],
      thinkingLevels: ["off", "low"],
      commands: [{ name: "review", description: "Review the diff" }],
    });
    expect(client.options(SESSION)).toEqual({
      models: [{ value: "fake/other-model", label: "Other" }],
      thinkingLevels: ["off", "low"],
      commands: [{ name: "review", description: "Review the diff" }],
    });
    // A session this client has heard nothing about has no lists, and its pickers say so.
    expect(client.options("box:22222222-2222-4222-8222-222222222222" as SessionId)).toEqual({
      models: [],
      thinkingLevels: [],
      commands: [],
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

const OTHER = "box:22222222-2222-4222-8222-222222222222" as SessionId;
const THIRD = "box:33333333-3333-4333-8333-333333333333" as SessionId;
const FOURTH = "box:44444444-4444-4444-8444-444444444444" as SessionId;
const FIFTH = "box:55555555-5555-4555-8555-555555555555" as SessionId;

function notice(seq: number, message: string): StoredEvent {
  return { seq, ts: seq * 1000, type: "notice", level: "info", message };
}

/** A hub that answers every request at once, with tail pages from `events`. */
function tabHub(socket: FakeSocket, events: Record<string, StoredEvent[]> = {}): void {
  socket.responder = (message) => {
    const id = message.id as number;
    switch (message.type) {
      case "events": {
        const sessionId = (message.query as { sessionId: SessionId }).sessionId;
        const held = events[sessionId] ?? [];
        return {
          type: "page",
          id,
          page: {
            sessionId,
            events: held,
            tail: held.at(-1)?.seq ?? 0,
            older: false,
            newer: false,
          },
        };
      }
      case "follow":
      case "unfollow":
      case "command":
        return { type: "ok", id };
      default:
        return undefined;
    }
  };
}

/** The messages of one type this client has sent, oldest first. */
function sent(socket: FakeSocket, type: string): Record<string, unknown>[] {
  return socket.sent
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((message) => message.type === type);
}

describe("tabs", () => {
  it("keeps a tab per opened session and follows from the newest seq it holds", async () => {
    const { client, socket } = await connected();
    tabHub(socket, { [SESSION]: [notice(1, "one"), notice(2, "two")] });
    await client.open(SESSION);
    expect(client.tabs).toEqual([SESSION]);
    expect(sent(socket, "follow").at(-1)).toMatchObject({ sessionId: SESSION, after: 2 });
    // A live event while the tab is in front moves the cursor it will follow from later.
    socket.answer({ type: "event", sessionId: SESSION, event: notice(5, "five") });

    await client.open(OTHER);
    expect(client.tabs).toEqual([SESSION, OTHER]);
    expect(sent(socket, "unfollow").map((message) => message.sessionId)).toContain(SESSION);

    const pages = sent(socket, "events").length;
    const follows = sent(socket, "follow").length;
    await client.open(SESSION);

    // Returning to the tab does not re-read its history, and the follow resumes after the last
    // event we already had.
    expect(client.tabs).toEqual([SESSION, OTHER]);
    expect(sent(socket, "events").length).toBe(pages);
    expect(sent(socket, "follow").length).toBe(follows + 1);
    expect(sent(socket, "follow").at(-1)).toMatchObject({ sessionId: SESSION, after: 5 });
  });

  it("does not re-read a session whose newest page was empty", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    await client.open(SESSION);
    await client.open(OTHER);
    const pages = sent(socket, "events").length;
    await client.open(SESSION);
    expect(sent(socket, "events").length).toBe(pages);
  });

  it("leaves no follow behind when a slower page arrives after another tab opened", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    const answer = socket.responder;
    let release: (() => void) | undefined;
    socket.responder = (message) => {
      if (
        message.type === "events" &&
        (message.query as { sessionId: SessionId }).sessionId === SESSION &&
        release === undefined
      ) {
        const id = message.id as number;
        release = () =>
          socket.answer({
            type: "page",
            id,
            page: { sessionId: SESSION, events: [], tail: 0, older: false, newer: false },
          });
        return undefined;
      }
      return answer?.(message);
    };

    const opening = client.open(SESSION);
    await client.open(OTHER);
    release?.();
    await opening;

    expect(client.opened).toBe(OTHER);
    expect(client.tabs).toEqual([SESSION, OTHER]);
    expect(sent(socket, "follow").filter((message) => message.sessionId === SESSION)).toHaveLength(
      0,
    );
  });

  it("does not read a tab's page twice when a switch returns before it arrives", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    const answer = socket.responder;
    let release: (() => void) | undefined;
    socket.responder = (message) => {
      if (
        message.type === "events" &&
        (message.query as { sessionId: SessionId }).sessionId === SESSION &&
        release === undefined
      ) {
        const id = message.id as number;
        release = () =>
          socket.answer({
            type: "page",
            id,
            page: {
              sessionId: SESSION,
              events: [notice(1, "one"), notice(2, "two")],
              tail: 2,
              older: false,
              newer: false,
            },
          });
        return undefined;
      }
      return answer?.(message);
    };

    const first = client.open(SESSION);
    await client.open(OTHER);
    const back = client.open(SESSION);
    release?.();
    await Promise.all([first, back]);

    expect(
      sent(socket, "events").filter(
        (message) => (message.query as { sessionId: SessionId }).sessionId === SESSION,
      ),
    ).toHaveLength(1);
    expect(client.transcript(SESSION).events).toHaveLength(2);
    expect(sent(socket, "follow").filter((message) => message.sessionId === SESSION)).toHaveLength(
      1,
    );
    expect(client.opened).toBe(SESSION);
  });

  it("tells the hub whether the opened session is visible and focused", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    await client.open(SESSION);
    const visibility = sent(socket, "command").find(
      (message) => (message.command as { type?: string }).type === "visibility",
    );
    expect(visibility).toMatchObject({
      sessionId: SESSION,
      command: {
        type: "visibility",
        visible: document.visibilityState === "visible",
        focused: document.hasFocus(),
      },
    });
  });

  it("keeps every tab that is opened", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    for (const id of [SESSION, OTHER, THIRD, FOURTH, FIFTH]) await client.open(id);
    expect(client.tabs).toEqual([SESSION, OTHER, THIRD, FOURTH, FIFTH]);
    expect(client.opened).toBe(FIFTH);
  });

  it("closing the tab in front stops following it and falls back to the newest tab left", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    await client.open(SESSION);
    await client.open(OTHER);
    await client.open(THIRD);
    await client.closeTab(THIRD);
    expect(client.tabs).toEqual([SESSION, OTHER]);
    expect(client.opened).toBe(OTHER);
    expect(sent(socket, "unfollow").filter((message) => message.sessionId === THIRD)).toHaveLength(
      1,
    );
    // Closing a tab that is not in front leaves the one in front alone.
    await client.closeTab(SESSION);
    expect(client.tabs).toEqual([OTHER]);
    expect(client.opened).toBe(OTHER);
    // The last tab closed leaves nothing on screen.
    await client.closeTab(OTHER);
    expect(client.tabs).toEqual([]);
    expect(client.opened).toBeUndefined();
  });

  it("drops a deleted session's card, tab, transcript and queue", async () => {
    const { client, socket } = await connected();
    const row = (id: SessionId): void =>
      socket.answer({
        type: "session",
        session: {
          id,
          host: "box",
          harness: "pi",
          capabilities: [],
          cwd: "/work",
          title: id.slice(-4),
          createdAt: 1,
          status: "idle",
          busy: false,
        },
      });
    row(SESSION);
    row(OTHER);
    tabHub(socket, { [SESSION]: [notice(1, "one")] });
    await client.open(SESSION);
    await client.open(OTHER);
    socket.answer({
      type: "queue",
      sessionId: SESSION,
      items: [{ id: "q1", text: "waiting", createdAt: 1 }],
    });
    expect(client.sessions.map((session) => session.id)).toEqual([SESSION, OTHER]);
    expect(client.transcript(SESSION).events).toHaveLength(1);
    expect(client.queue(SESSION)).toHaveLength(1);

    socket.answer({ type: "removed", sessionId: SESSION });
    expect(client.sessions.map((session) => session.id)).toEqual([OTHER]);
    expect(client.tabs).toEqual([OTHER]);
    expect(client.opened).toBe(OTHER);
    expect(client.transcript(SESSION).events).toEqual([]);
    expect(client.queue(SESSION)).toEqual([]);

    socket.answer({ type: "removed", sessionId: OTHER });
    expect(client.sessions).toEqual([]);
    expect(client.tabs).toEqual([]);
    expect(client.opened).toBeUndefined();
  });

  it("reads a terminal session from its first event and follows from its newest", async () => {
    const { client, socket } = await connected();
    socket.answer({
      type: "session",
      session: {
        id: SESSION,
        host: "box",
        harness: "pty",
        capabilities: ["terminal", "abort"],
        cwd: "/work",
        title: "work",
        createdAt: 1,
        status: "running",
        busy: false,
      },
    });
    const events: StoredEvent[] = [
      { seq: 1, ts: 1000, type: "terminal-size", cols: 80, rows: 24 },
      { seq: 2, ts: 2000, type: "terminal", data: "one" },
      { seq: 3, ts: 3000, type: "terminal", data: "two" },
      { seq: 4, ts: 4000, type: "terminal", data: "three" },
    ];
    socket.responder = (message) => {
      const id = message.id as number;
      if (message.type === "events") {
        const after = (message.query as { after?: number }).after ?? 0;
        const page = events.filter((held) => held.seq > after).slice(0, 2);
        return {
          type: "page",
          id,
          page: {
            sessionId: SESSION,
            events: page,
            tail: 4,
            older: false,
            newer: (page.at(-1)?.seq ?? after) < 4,
          },
        };
      }
      if (message.type === "follow" || message.type === "unfollow" || message.type === "command") {
        return { type: "ok", id };
      }
      return undefined;
    };

    await client.open(SESSION);
    expect(client.transcript(SESSION).events.map((held) => held.seq)).toEqual([1, 2, 3, 4]);
    expect(
      sent(socket, "events").map((message) => (message.query as { after?: number }).after),
    ).toEqual([0, 2]);
    expect(sent(socket, "follow").at(-1)).toMatchObject({ sessionId: SESSION, after: 4 });
  });

  it("re-reads from the first event even while a live frame arrives mid-replay", async () => {
    const { client, socket } = await connected();
    const events: StoredEvent[] = [
      { seq: 1, ts: 1000, type: "terminal", data: "one" },
      { seq: 2, ts: 2000, type: "terminal", data: "two" },
      { seq: 3, ts: 3000, type: "terminal", data: "three" },
    ];
    // Hold the replay's first page so a live frame can be delivered while the re-read is in flight.
    let replay: (() => void) | undefined;
    socket.responder = (message) => {
      const id = message.id as number;
      if (message.type === "events") {
        const query = message.query as { after?: number; limit?: number };
        if (query.after === undefined) {
          return {
            type: "page",
            id,
            page: {
              sessionId: SESSION,
              events: [events[2]],
              tail: 3,
              older: true,
              newer: false,
            },
          };
        }
        if (replay === undefined) {
          replay = () => {
            socket.answer({
              type: "page",
              id,
              page: {
                sessionId: SESSION,
                events,
                tail: 3,
                older: false,
                newer: false,
              },
            });
          };
          return undefined;
        }
        const page = events.filter((held) => held.seq > (query.after ?? 0));
        return {
          type: "page",
          id,
          page: {
            sessionId: SESSION,
            events: page,
            tail: 3,
            older: false,
            newer: false,
          },
        };
      }
      if (message.type === "follow" || message.type === "unfollow" || message.type === "command") {
        return { type: "ok", id };
      }
      return undefined;
    };

    await client.open(SESSION);
    expect(client.transcript(SESSION).events.map((held) => held.seq)).toEqual([3]);
    socket.answer({
      type: "session",
      session: {
        id: SESSION,
        host: "box",
        harness: "pty",
        capabilities: ["terminal", "abort"],
        cwd: "/work",
        title: "work",
        createdAt: 1,
        status: "running",
        busy: false,
      },
    });

    for (let attempt = 0; attempt < 100 && replay === undefined; attempt += 1) {
      await new Promise((done) => setTimeout(done, 1));
    }
    expect(replay).toBeDefined();
    // An event frame still in flight from the old follow must not advance the replay cursor.
    socket.answer({ type: "event", sessionId: SESSION, event: events[1] });
    replay?.();

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (client.transcript(SESSION).events.length === 3) break;
      await new Promise((done) => setTimeout(done, 1));
    }
    expect(client.transcript(SESSION).events.map((held) => held.seq)).toEqual([1, 2, 3]);
    expect(sent(socket, "follow").at(-1)).toMatchObject({ sessionId: SESSION, after: 3 });
  });

  it("re-reads a tail-opened terminal whose row arrived while another tab was in front", async () => {
    const { client, socket } = await connected();
    const events: StoredEvent[] = [
      { seq: 1, ts: 1000, type: "terminal-size", cols: 80, rows: 24 },
      { seq: 2, ts: 2000, type: "terminal", data: "one" },
      { seq: 3, ts: 3000, type: "terminal", data: "two" },
    ];
    socket.responder = (message) => {
      const id = message.id as number;
      if (message.type === "events") {
        const query = message.query as { sessionId: SessionId; after?: number };
        if (query.sessionId !== SESSION) {
          return {
            type: "page",
            id,
            page: { sessionId: OTHER, events: [], tail: 0, older: false, newer: false },
          };
        }
        if (query.after === undefined) {
          return {
            type: "page",
            id,
            page: { sessionId: SESSION, events: [events[2]], tail: 3, older: true, newer: false },
          };
        }
        return {
          type: "page",
          id,
          page: {
            sessionId: SESSION,
            events: events.filter((held) => held.seq > (query.after ?? 0)),
            tail: 3,
            older: false,
            newer: false,
          },
        };
      }
      if (message.type === "follow" || message.type === "unfollow" || message.type === "command") {
        return { type: "ok", id };
      }
      return undefined;
    };

    // Opened before its row: the client falls back to the tail page, then switches tabs.
    await client.open(SESSION);
    expect(client.transcript(SESSION).events.map((held) => held.seq)).toEqual([3]);
    await client.open(OTHER);
    // The row arrives while other tabs are in front, so no re-read starts yet.
    socket.answer({
      type: "session",
      session: {
        id: SESSION,
        host: "box",
        harness: "pty",
        capabilities: ["terminal", "abort"],
        cwd: "/work",
        title: "work",
        createdAt: 1,
        status: "running",
        busy: false,
      },
    });
    await new Promise((done) => setTimeout(done, 5));
    expect(client.transcript(SESSION).events.map((held) => held.seq)).toEqual([3]);

    // Coming back reads the whole transcript from the first event instead.
    await client.open(SESSION);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (client.transcript(SESSION).events.length === 3) break;
      await new Promise((done) => setTimeout(done, 1));
    }
    expect(client.transcript(SESSION).events.map((held) => held.seq)).toEqual([1, 2, 3]);
    expect(sent(socket, "follow").at(-1)).toMatchObject({ sessionId: SESSION, after: 3 });
  });

  it("parking keeps the tab and its state while showing the list", async () => {
    const { client, socket } = await connected();
    tabHub(socket);
    await client.open(SESSION);
    await client.open(OTHER);
    await client.park();
    expect(client.opened).toBeUndefined();
    expect(client.tabs).toEqual([SESSION, OTHER]);
    expect(sent(socket, "unfollow").at(-1)).toMatchObject({ sessionId: OTHER });
    const pages = sent(socket, "events").length;
    await client.open(SESSION);
    expect(sent(socket, "events").length).toBe(pages);
  });
});

describe("starting a session", () => {
  it("sends the model, command and grid the sheet chose, and nothing it left out", async () => {
    const { client, socket } = await connected();
    socket.responder = (message) => ({
      type: "spawned",
      id: message.id as number,
      sessionId: SESSION,
    });

    await client.spawn("pty", "/work", { command: "sh", cols: 90, rows: 20 });
    expect(sent(socket, "spawn").at(-1)).toMatchObject({
      harness: "pty",
      cwd: "/work",
      command: "sh",
      cols: 90,
      rows: 20,
    });
    await client.spawn("pi", "/work");
    const plain = sent(socket, "spawn").at(-1) ?? {};
    expect(plain).not.toHaveProperty("model");
    expect(plain).not.toHaveProperty("command");
    expect(plain).not.toHaveProperty("cols");
    expect(plain).not.toHaveProperty("rows");
  });
});
