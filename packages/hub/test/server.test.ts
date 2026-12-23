import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { claudeHarness } from "@stigmergy-dev/harness-claude";
import { PI_CAPABILITIES, piArgv, piHarness } from "@stigmergy-dev/harness-pi";
import { ptyHarness } from "@stigmergy-dev/harness-pty";
import {
  type ClientMessage,
  type Harness,
  type HubFrame,
  MAX_RECORD_BYTES,
  mintSessionId,
  PROTOCOL_VERSION,
  type RawRecord,
  type SessionEvent,
  type SessionId,
  type StoredEvent,
} from "@stigmergy-dev/protocol";
import {
  FakeHost,
  fakeClaudeCompanion,
  HostdClient,
  type Isolation,
  useIsolation,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type RawData, WebSocket } from "ws";
import {
  createHubServer,
  createSession,
  type Database,
  EventLog,
  getSession,
  HarnessRegistry,
  type HubServer,
  inputParts,
  listQueue,
  MAX_PAGE,
  openDatabase,
  PushService,
  type PushServiceOptions,
  type SessionRecord,
} from "../src/index.ts";

// The server's contract (ADR 0010): one WebSocket per client, every request answered once with its
// own id, a follow that catches up from the log before it streams, and a client told the truth
// about what a harness can do. Everything here goes through the real server over a real WebSocket,
// against the fake host and the fake pi, so a protocol that only passes a unit test cannot pass.

type Stored<T extends SessionEvent["type"]> = Extract<StoredEvent, { type: T }>;
type Frame<T extends HubFrame["type"]> = Extract<HubFrame, { type: T }>;

/** The events of one kind, narrowed, so a test reads as one sentence. */
function kinds<T extends SessionEvent["type"]>(events: StoredEvent[], type: T): Stored<T>[] {
  return events.filter((event): event is Stored<T> => event.type === type);
}

interface Fixture {
  iso: Isolation;
  host: FakeHost;
  client: HostdClient;
  db: Database;
  log: EventLog;
  hub: HubServer;
  session: SessionRecord;
}

let fixture: Fixture | undefined;
const wires: Wire[] = [];

afterEach(async () => {
  await fixture?.hub.close();
  for (const wire of wires.splice(0)) wire.terminate();
  fixture?.client.close();
  await fixture?.host.close();
  fixture?.db.close();
  fixture = undefined;
});

interface OpenOptions {
  /** What the hub carries. Default: the real registry, with pi. */
  registry?: HarnessRegistry;
  /** Start the fake pi. Absent: the session has no relay, so it is left `exited` to have no driver. */
  spawn?: boolean;
  /** Write a small web build into the isolation and serve it. */
  web?: boolean;
  /** Minutes of quiet before an idle agent is stopped. Absent: the server's default, which is off. */
  idleCloseMinutes?: number;
  /**
   * Events the log already holds when the server starts, as a restart would find them. Only
   * meaningful with `spawn: false`: a driver truncates to its checkpoint and derives its own events,
   * so a seeded transcript would be re-derived rather than read (ADR 0027).
   */
  seeded?: SessionEvent[];
  /**
   * Hold every raw-log read until this settles, so the driver cannot commit and a test can act in
   * the window before it has caught up. Commands still reach the agent.
   */
  holdReads?: Promise<void>;
  /** The protocol versions the fake hostd speaks. Absent: the current one. */
  hostVersions?: number[];
  /** Wrap the fake hostd connection before the hub sees it, to hold or fail one operation. */
  wrapHost?: (client: HostdClient) => HostdClient;
  /** Push delivery overrides for the hub's push service. */
  push?: Partial<Omit<PushServiceOptions, "db" | "keysFile">>;
}

/**
 * The hostd connection with its `relay.read` held until `gate` settles: each read starts only after
 * that, and everything else goes straight through. Cancelling a read that is still held ends it at
 * once with nothing read, so a test that fails before releasing the gate still shuts the hub down.
 */
function heldReads(client: HostdClient, gate: Promise<void>): HostdClient {
  return new Proxy(client, {
    get(target, key) {
      // Read on the client itself: a getter that touches a private field throws with the proxy
      // as `this`.
      const value = Reflect.get(target, key);
      if (key !== "request" || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (op: string, params: Record<string, unknown>) => {
        if (op !== "relay.read") return value.call(target, op, params);
        type Read = { items: AsyncIterable<unknown>; result: Promise<unknown>; cancel(): void };
        let cancelled = false;
        let stop = (): void => {};
        const stopped = new Promise<undefined>((resolve) => {
          stop = () => resolve(undefined);
        });
        let inner: Read | undefined;
        const started = Promise.race([
          gate.then(() => {
            // Released after a cancel: the read is over, so it is never started.
            if (cancelled) return undefined;
            inner = value.call(target, op, params) as Read;
            return inner;
          }),
          stopped,
        ]);
        return {
          items: (async function* () {
            const read = await started;
            if (read !== undefined) yield* read.items;
          })(),
          // A read cancelled while held never started, so it ends where it was asked to begin.
          result: started.then((read) => read?.result ?? { next: params.after }),
          cancel() {
            cancelled = true;
            stop();
            inner?.cancel();
          },
        };
      };
    },
  });
}

/**
 * A proxy over the fake host's request method. Every other property and method is read through
 * to the real client. `handle` receives the next call as a thunk.
 */
function intercepted(
  client: HostdClient,
  handle: (op: string, params: Record<string, unknown>, next: () => unknown) => unknown,
): HostdClient {
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== "request" || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (op: string, params: Record<string, unknown>) =>
        handle(op, params, () => value.call(target, op, params));
    },
  }) as HostdClient;
}

type Pending = {
  items: AsyncIterable<unknown>;
  result: Promise<unknown>;
  cancel(): void;
};

/** Hold one hostd operation until `gate` settles, then send it to the fake host. */
function heldOp(client: HostdClient, held: string, gate: Promise<void>): HostdClient {
  return intercepted(client, (op, _params, next) => {
    if (op !== held) return next();
    const pending = gate.then(() => next() as Pending);
    return {
      id: 0,
      items: (async function* () {
        const inner = await pending;
        yield* inner.items;
      })(),
      result: pending.then((inner) => inner.result),
      cancel() {
        void pending.then((inner) => inner.cancel());
      },
    };
  });
}

/** Fail `relay.delete` while `shouldFail` is true, leaving the fake host untouched. */
function failingDelete(client: HostdClient, shouldFail: () => boolean): HostdClient {
  return intercepted(client, (op, _params, next) => {
    if (op !== "relay.delete" || !shouldFail()) return next();
    const result = Promise.reject(new Error("the host could not delete the log"));
    result.catch(() => {});
    return { id: 0, items: (async function* () {})(), result, cancel: () => {} };
  });
}

/**
 * pi with a terminal's capability and a keystroke frame, standing in for a terminal harness: what
 * is under test is the hub's handling of `terminal`, not what the agent does with the keys.
 */
const terminalPi: Harness = {
  ...piHarness,
  capabilities: [...PI_CAPABILITIES, "terminal"],
  command: (command, session) =>
    command.type === "input"
      ? [{ frame: { type: "keys", text: command.text }, unlogged: true }]
      : piHarness.command(command, session),
};

/** A hub with one session on the fake host, listening on a free loopback port. */
async function open(options: OpenOptions = {}): Promise<Fixture> {
  const iso = useIsolation();
  const host = FakeHost.forIsolation(iso, {
    stopGraceMs: 200,
    ...(options.hostVersions === undefined ? {} : { versions: options.hostVersions }),
  });
  const client = await HostdClient.open(host.connect());
  const db = openDatabase(join(iso.dir, "hub.db"));
  const log = new EventLog(db);
  const session = createSession(db, {
    host: "box",
    harness: "pi",
    cwd: iso.home,
    // A session with no relay is left `exited`: adoption starts a driver for everything else.
    status: options.spawn === false ? "exited" : "starting",
  });
  if (options.spawn !== false) {
    await client.call("relay.spawn", { sessionId: session.id, argv: piArgv(), cwd: iso.home });
  }
  if (options.seeded !== undefined) {
    log.commit(
      session.id,
      options.seeded.map((event, index) => ({ event, ts: 1_000 + index })),
    );
  }
  const webRoot = options.web === true ? writeWebBuild(iso.dir) : undefined;
  const push = new PushService({
    db,
    keysFile: join(iso.dir, "vapid.json"),
    ...(options.push ?? {}),
  });
  const hub = await createHubServer({
    db,
    log,
    host:
      options.wrapHost === undefined
        ? options.holdReads === undefined
          ? client
          : heldReads(client, options.holdReads)
        : options.wrapHost(
            options.holdReads === undefined ? client : heldReads(client, options.holdReads),
          ),
    registry: options.registry ?? new HarnessRegistry(),
    hostName: "box",
    push,
    ...(webRoot === undefined ? {} : { webRoot }),
    ...(options.idleCloseMinutes === undefined
      ? {}
      : { idleCloseMinutes: options.idleCloseMinutes }),
  });
  fixture = { iso, host, client, db, log, hub, session };
  return fixture;
}

/** A build with one page and one asset, and no page for anything else. */
function writeWebBuild(dir: string): string {
  const root = join(dir, "build");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "200.html"), "<!doctype html><title>the app</title>\n");
  writeFileSync(join(root, "app.js"), "export {};\n");
  return root;
}

/** Every `in` record of the session's raw log: what reached the agent, as the host wrote it down. */
function inputFrames(opened: Fixture): RawRecord[] {
  const path = opened.host.logPath(opened.session.id);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as RawRecord)
    .filter((record) => "dir" in record && record.dir === "in");
}

/** A client on the wire: what came back, and a way to wait for a frame. */
class Wire {
  readonly socket: WebSocket;
  readonly frames: HubFrame[] = [];
  readonly closed: Promise<void>;
  readonly #waiters: (() => void)[] = [];

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data) => {
      this.frames.push(JSON.parse(textOf(data)) as HubFrame);
      for (const wake of this.#waiters.splice(0)) wake();
    });
    this.closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  }

  send(message: ClientMessage | { type: "hello"; token: string }): void {
    this.socket.send(JSON.stringify(message));
  }

  /** Resolve once the frames so far satisfy `done`. */
  async until(done: (frames: HubFrame[]) => boolean): Promise<void> {
    while (!done(this.frames)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  of<T extends HubFrame["type"]>(type: T): Frame<T>[] {
    return this.frames.filter((frame): frame is Frame<T> => frame.type === type);
  }

  /** The events this client saw, in the order they arrived. */
  get events(): StoredEvent[] {
    return this.of("event").map((frame) => frame.event);
  }

  terminate(): void {
    this.socket.terminate();
  }
}

async function connect(hub: HubServer, token: string = hub.token): Promise<Wire> {
  const socket = new WebSocket(hub.wsUrl);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const wire = new Wire(socket);
  wires.push(wire);
  wire.send({ type: "hello", token });
  return wire;
}

/** A connected client that has followed the session from its start, with the `ok` in hand. */
async function following(hub: HubServer, sessionId: SessionId, after = 0): Promise<Wire> {
  const wire = await connect(hub);
  await wire.until((frames) => frames.some((frame) => frame.type === "session"));
  wire.send({ type: "follow", id: 1, sessionId, after });
  await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 1));
  return wire;
}

/** One prompt, answered `ok` once the hub has written the frame to the agent. */
async function prompt(
  wire: Wire,
  sessionId: SessionId,
  id: number,
  text = "Hello world",
): Promise<void> {
  wire.send({ type: "command", id, sessionId, command: { type: "prompt", text } });
  await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === id));
}

/** Wait for one event, as a follower sees it arrive. */
async function untilEvent(wire: Wire, test: (event: StoredEvent) => boolean): Promise<void> {
  await wire.until((frames) => frames.some((frame) => frame.type === "event" && test(frame.event)));
}

/**
 * Wait for the driver to commit something nobody is following: the log is the only place such a
 * test can see the turn, and the driver reads and commits in its own loop.
 */
async function untilLogged(
  opened: Fixture,
  test: (events: StoredEvent[]) => boolean,
): Promise<void> {
  await untilTrue(() =>
    test(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events),
  );
}

/**
 * The last frame the hub wrote to the agent, read back from the raw log it wrote it to. The
 * transcript cannot tell a steer from a follow-up — both put the operator's words in the log and
 * leave the turn running — so a test about which one the agent was given has to read the frame.
 */
function lastInFrame(logPath: string): unknown {
  const lines = readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line !== "");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const record = JSON.parse(lines[index] ?? "{}") as RawRecord;
    if (!("dir" in record) || record.dir !== "in" || record.more === true) continue;
    return JSON.parse(record.data);
  }
  return undefined;
}

/** Wait for something that happens off the wire, in a loop of the hub's own. */
async function untilTrue(test: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (test()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the condition never held");
}

describe("the hub's authentication", () => {
  it("refuses a hello with the wrong token, and closes", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub, "not-the-token");
    await wire.until((frames) => frames.some((frame) => frame.type === "error"));

    expect(wire.of("error")[0]).toMatchObject({
      error: { code: "unauthorized" },
    });
    await wire.closed;
    expect(wire.socket.readyState).toBe(WebSocket.CLOSED);
    // Nothing else came: a refused connection learns nothing about the hub's sessions.
    expect(wire.of("session")).toEqual([]);
  });

  it("hands a local page the token it has to present", async () => {
    const opened = await open({ spawn: false });
    const response = await fetch(`${opened.hub.url}/token`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe(opened.hub.token);
    // A hub with no web build serves no page, so a path that is not the token is a 404.
    expect((await fetch(`${opened.hub.url}/sessions/whatever`)).status).toBe(404);
  });
});

describe("reading the log", () => {
  it("answers an events page for a session with no events", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);

    wire.send({ type: "events", id: 1, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "page"));
    expect(wire.of("page")[0]?.page).toEqual({
      sessionId: opened.session.id,
      events: [],
      tail: 0,
      older: false,
      newer: false,
    });

    // A session this hub does not have is `not-found`, not an empty page: the two read differently.
    wire.send({ type: "events", id: 2, query: { sessionId: mintSessionId("box") } });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));
    expect(wire.of("error")[0]).toMatchObject({ error: { code: "not-found" } });
  });

  it("refuses a cursor that is not a position", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);

    const cursors = [{ after: Number.NaN }, { after: -1 }, { before: 0.5 }];
    for (const [index, cursor] of cursors.entries()) {
      const id = index + 1;
      wire.send({ type: "events", id, query: { sessionId: opened.session.id, ...cursor } });
      await wire.until((frames) =>
        frames.some((frame) => frame.type === "error" && frame.id === id),
      );
    }
    expect(wire.of("error")).toHaveLength(3);
    for (const error of wire.of("error")) expect(error.error.code).toBe("bad-request");
  });
});

describe("following a session", () => {
  it("streams a turn to a follower that was already attached", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);

    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    const seen = wire.events;
    // In `seq` order, each `seq` once: `seq` is a cursor, so a repeated or reordered frame is the
    // one thing a client cannot repair without following again (ADR 0022).
    const seqs = seen.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
    expect(new Set(seqs).size).toBe(seqs.length);

    const messages = kinds(seen, "message");
    const user = messages.find((event) => event.role === "user");
    const assistant = messages.find((event) => event.role === "assistant");
    expect(user).toMatchObject({ role: "user", text: "Hello world" });
    expect(assistant).toMatchObject({ role: "assistant", text: "Hello world" });
    expect(kinds(seen, "status").map((event) => event.status)).toContain("running");
    expect(kinds(seen, "delta").map((event) => event.text)).toEqual(["Hello ", "world"]);
    expect(kinds(seen, "tool")).toContainEqual(
      expect.objectContaining({ id: "t1", name: "bash", status: "running" }),
    );
    expect(kinds(seen, "permission")).toContainEqual(
      expect.objectContaining({ id: "ui1", title: "Allow dangerous command?" }),
    );

    // The order the client saw, which is the order it applies them in: what it wrote, the turn
    // starting, the reply streaming, the tool, and the card the turn waits on.
    const at = (test: (event: StoredEvent) => boolean): number => seen.findIndex(test);
    const order = [
      at((event) => event.type === "message" && event.role === "user"),
      at((event) => event.type === "status"),
      at((event) => event.type === "delta"),
      at((event) => event.type === "message" && event.role === "assistant"),
      at((event) => event.type === "tool"),
      at((event) => event.type === "permission"),
    ];
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(order[0]).toBeGreaterThanOrEqual(0);

    // No second transcript: for every event the log still holds, the client's copy came from the
    // log and is the log's. The deltas are the one thing it does not hold — the message that ended
    // them replaced them in the same transaction (ADR 0024).
    const stored = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;
    const kept = new Set(stored.map((event) => event.seq));
    expect(seen.filter((event) => kept.has(event.seq))).toEqual(stored);
    expect(kinds(seen, "delta").length).toBeGreaterThan(0);
    expect(kinds(stored, "delta")).toEqual([]);
  }, 30_000);

  it("catches a follower up from the log, with no gap and no duplicate", async () => {
    const opened = await open();
    // A first client drives the turn without following it, so the log is the only place the
    // transcript has ever been.
    const first = await connect(opened.hub);
    await prompt(first, opened.session.id, 1);
    await untilLogged(opened, (events) => events.some((event) => event.type === "permission"));

    const second = await following(opened.hub, opened.session.id);
    expect(second.events).toEqual(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
    );
  }, 30_000);

  it("pages the log rather than stopping at the first page", async () => {
    const opened = await open({ spawn: false });
    const count = MAX_PAGE + 50;
    for (let index = 0; index < count; index += 1) {
      opened.log.append(opened.session.id, { type: "notice", level: "info", message: `n${index}` });
    }

    const wire = await following(opened.hub, opened.session.id);
    expect(wire.events.map((event) => event.seq)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    );
    expect(wire.events.at(-1)).toMatchObject({ type: "notice", message: `n${count - 1}` });
  }, 30_000);

  it("stops streaming once the client unfollows, and keeps streaming to the others", async () => {
    const opened = await open();
    const watcher = await following(opened.hub, opened.session.id);
    const leaver = await following(opened.hub, opened.session.id);
    leaver.send({ type: "unfollow", id: 2, sessionId: opened.session.id });
    await leaver.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    await prompt(leaver, opened.session.id, 3);

    await untilEvent(watcher, (event) => event.type === "permission");
    expect(leaver.events).toEqual([]);
    expect(watcher.events.length).toBeGreaterThan(0);
  }, 30_000);
});

describe("taking a command", () => {
  it("answers a card and streams what the agent did with the answer", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );

    expect(kinds(wire.events, "permission-resolved")).toContainEqual(
      expect.objectContaining({ id: "ui1", decision: "Allow" }),
    );
    expect(kinds(wire.events, "status").map((event) => event.status)).toContain("idle");
  }, 30_000);

  it("refuses a command the harness has no capability for, before the agent sees it", async () => {
    // A hub carrying a pi that cannot switch permission mode: the control a client would hide is
    // refused here instead, so nothing reaches the agent even if it is asked for anyway.
    const narrowed = new HarnessRegistry([
      {
        ...piHarness,
        capabilities: PI_CAPABILITIES.filter((capability) => capability !== "permissionModes"),
      },
    ]);
    const opened = await open({ registry: narrowed });
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "mode", mode: "plan" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));

    expect(wire.of("error")[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(inputFrames(opened)).toEqual([]);
  }, 30_000);

  it("refuses a terminal's input for a harness that has no terminal", async () => {
    // A harness that would write the keys, but does not claim a terminal: the hub's gate is the
    // only thing between them and the agent.
    const opened = await open({
      registry: new HarnessRegistry([{ ...terminalPi, capabilities: PI_CAPABILITIES }]),
    });
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "input", text: "ls\n" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));

    // Keystrokes need the `terminal` capability, so the hub refuses them before the harness sees
    // them, and nothing is written to an agent that has no terminal.
    expect(wire.of("error")[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(inputFrames(opened)).toEqual([]);
  }, 30_000);

  it("writes a terminal's keystrokes unlogged: the raw log keeps their length, not their bytes", async () => {
    const opened = await open({ registry: new HarnessRegistry([terminalPi]) });
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "input", text: "hunter2\r" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 1));

    const sent = JSON.stringify({ type: "keys", text: "hunter2\r" });
    await untilTrue(() => inputFrames(opened).length > 0);
    expect(inputFrames(opened)).toEqual([
      { ts: expect.any(Number), dir: "in", data: "", unlogged: true, bytes: sent.length },
    ]);
    expect(readFileSync(opened.host.logPath(opened.session.id), "utf8")).not.toContain("hunter2");
  }, 30_000);

  it("offers a terminal on the previous-protocol hostd that already takes unlogged input", async () => {
    const opened = await open({
      registry: new HarnessRegistry([terminalPi]),
      hostVersions: [PROTOCOL_VERSION - 1],
      spawn: false,
    });
    expect(opened.client.protocolVersion).toBe(PROTOCOL_VERSION - 1);
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "pi", installed: true }),
    );
  }, 30_000);

  it("answers a reused id as a bad request, and drops a message it cannot read", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);

    wire.send({ type: "events", id: 1, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "page" && frame.id === 1));
    wire.send({ type: "events", id: 1, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error")[0]).toMatchObject({ error: { code: "bad-request" } });

    // Nothing arrived that could carry an id, so there is nothing to answer — and the connection
    // is still usable afterwards.
    wire.socket.send("not json");
    wire.send({ type: "events", id: 2, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "page" && frame.id === 2));
    expect(wire.of("error")).toHaveLength(1);
  });
});

describe("the session frames", () => {
  it("snapshots every session on attach, and sends the row again when it changes", async () => {
    const opened = await open();
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "session"));

    expect(wire.of("session")).toHaveLength(1);
    expect(wire.of("session")[0]?.session).toEqual({
      id: opened.session.id,
      host: "box",
      harness: "pi",
      capabilities: [...PI_CAPABILITIES],
      cwd: opened.iso.home,
      title: basename(opened.iso.home),
      createdAt: opened.session.createdAt,
      status: "starting",
      busy: false,
    });

    // A client that follows is told the row as it stands, and then whenever it moves: the status
    // lives on the row rather than in the transcript, so it travels whole (docs/architecture.md
    // § Data model).
    wire.send({ type: "follow", id: 1, sessionId: opened.session.id, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 1));
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.status === "idle"),
    );

    const running = wire.of("session").find((frame) => frame.session.status === "running");
    expect(running?.session.busy).toBe(true);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("idle");
  }, 30_000);

  it("never calls a turn without a thinking block thinking", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    // Turn reasoning off first: a turn with reasoning off is not thinking.
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.thinkingLevels.length > 0),
    );
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "thinking", level: "off" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.thinkingLevel === "off"),
    );
    await prompt(wire, opened.session.id, 3);
    await untilEvent(wire, (event) => event.type === "permission");

    const activities = wire
      .of("session")
      .map((frame) => frame.session.activity)
      .filter((activity) => activity !== undefined);
    expect(activities.some((activity) => activity.kind === "thinking")).toBe(false);
    expect(activities.at(-1)).toEqual({
      kind: "permission",
      label: "needs approval · Allow dangerous command?",
    });

    // Approving brings the command's hint back while it runs, then the settle clears it.
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.status === "idle"),
    );
    const labels = wire
      .of("session")
      .map((frame) => frame.session.activity?.label)
      .filter((label): label is string => label !== undefined);
    expect(labels).toEqual([
      "writing",
      "bash · ls",
      "needs approval · Allow dangerous command?",
      "bash · ls",
    ]);
  }, 30_000);

  it("clears a timed-out card's hint without waiting for another event", async () => {
    const opened = await open({ spawn: false });
    const now = Date.now();
    opened.log.append(opened.session.id, { type: "status", status: "running", since: now }, now);
    opened.log.append(
      opened.session.id,
      { type: "thinking", messageId: "m1", text: "weighing " },
      now + 1,
    );
    opened.log.append(
      opened.session.id,
      {
        type: "permission",
        id: "p1",
        kind: "confirm",
        title: "Run a command",
        timeoutMs: 150,
      },
      now + 2,
    );
    opened.db.prepare("update session set status = 'running' where id = ?").run(opened.session.id);

    const wire = await following(opened.hub, opened.session.id);
    await wire.until((frames) =>
      frames.some(
        (frame) => frame.type === "session" && frame.session.activity?.kind === "permission",
      ),
    );
    await wire.until((frames) =>
      frames.some(
        (frame) => frame.type === "session" && frame.session.activity?.kind === "thinking",
      ),
    );
  }, 30_000);

  it("shows thinking while a turn streams a thinking block, and clears it when the turn ends", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2, "ponder hello");
    await wire.until((frames) =>
      frames.some(
        (frame) => frame.type === "session" && frame.session.activity?.kind === "thinking",
      ),
    );
    await untilEvent(wire, (event) => event.type === "permission");
    expect(wire.of("session").some((frame) => frame.session.activity?.label === "thinking")).toBe(
      true,
    );

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.status === "idle"),
    );
    expect(wire.of("session").at(-1)?.session.activity).toBe(undefined);
  }, 30_000);

  it("sends the session's whole-log usage totals on the session frame", async () => {
    const opened = await open({
      spawn: false,
      seeded: [
        {
          type: "usage",
          input: 2,
          output: 19,
          cacheRead: 18570,
          cacheWrite: 0,
          sessionCostUsd: 0.1459,
        },
        {
          type: "usage",
          input: 4,
          output: 8,
          cacheRead: 100,
          cacheWrite: 20,
          sessionCostUsd: 0.2019,
        },
      ],
    });
    const wire = await following(opened.hub, opened.session.id);
    expect(wire.of("session").at(-1)?.session.usage).toEqual({
      input: 6,
      output: 27,
      cacheRead: 18670,
      cacheWrite: 20,
      costUsd: 0.2019,
    });
  });

  it("sends a new session frame when a usage event lands mid-turn", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2, "usage");
    await untilEvent(wire, (event) => event.type === "usage");
    // No status event or tool call follows: the usage event alone has to move the frame.
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.usage !== undefined),
    );
    expect(wire.of("session").at(-1)?.session.usage).toEqual({
      input: 100,
      output: 20,
      cacheRead: 1000,
      cacheWrite: 50,
      costUsd: 0.01,
    });
  }, 30_000);
});

describe("the drivers", () => {
  it("keeps one whose loop ended, with the reason it ended", async () => {
    const opened = await open({ spawn: false });
    const session = createSession(opened.db, {
      host: "box",
      harness: "pi",
      cwd: opened.iso.home,
      status: "idle",
    });
    // A live relay, so the driver is following rather than finding no relay to read: the
    // connection is what this test then takes away.
    await opened.client.call("relay.spawn", {
      sessionId: session.id,
      argv: piArgv(),
      cwd: opened.iso.home,
    });
    // A second hub over the same database, with a connection this test can take away: the driver
    // it adopts is left where a restart would find it, with the fault on the driver (ADR 0025).
    const other = await createHubServer({
      db: opened.db,
      log: opened.log,
      host: opened.client,
      registry: new HarnessRegistry(),
      hostName: "box",
    });
    expect([...other.drivers.keys()]).toEqual([session.id]);

    opened.client.close();
    await untilTrue(() => other.drivers.get(session.id)?.failure !== undefined);
    expect(other.drivers.get(session.id)?.failure?.message).toContain("closed");
    await other.close();
  }, 30_000);
});

describe("serving the web build", () => {
  it("serves a file, falls back to 200.html for a route, and 404s a missing asset", async () => {
    const opened = await open({ spawn: false, web: true });

    const root = await fetch(`${opened.hub.url}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toContain("text/html");
    const page = await root.text();
    expect(page).toContain("the app");

    // An app route the build did not prerender is the fallback page, whatever its depth.
    const route = await fetch(`${opened.hub.url}/sessions/whatever`);
    expect(route.status).toBe(200);
    expect(route.headers.get("content-type")).toContain("text/html");
    expect(await route.text()).toBe(page);

    const asset = await fetch(`${opened.hub.url}/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");

    // A missing asset stays missing: answering it with a page would hide the typo behind a blank
    // screen (ADR 0008).
    expect((await fetch(`${opened.hub.url}/missing.js`)).status).toBe(404);
  });
});

describe("the operator's queue", () => {
  it("holds a prompt typed during a turn, and sends it when the turn settles", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    // The fake pi blocks on a permission card, so the turn is still in flight.
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "and then this" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    // It is the hub holding it, not the agent: the queue says so, and the transcript does not.
    expect(wire.of("queue").at(-1)?.items).toEqual([
      expect.objectContaining({ text: "and then this" }),
    ]);
    const texts = () =>
      kinds(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events, "message")
        .filter((event) => event.role === "user")
        .map((event) => event.text);
    expect(texts()).toEqual(["Hello world"]);

    // Answering the card settles the turn, and the queue goes down by itself.
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilLogged(opened, () => texts().length === 2);
    expect(texts()[1]).toBe("and then this");
    await wire.until(() => wire.of("queue").at(-1)?.items.length === 0);
  }, 30_000);

  it("sends one now on request, and refuses to send what is no longer waiting", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "go now" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const item = wire.of("queue").at(-1)?.items[0];
    expect(item?.text).toBe("go now");

    // A send-now is the `steer` both harnesses implement, not a prompt: pi refuses a bare prompt
    // while it streams, so the transcript must show the words and no refusal beside them.
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "queueSteer", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 4));
    await untilLogged(opened, (events) =>
      kinds(events, "message").some((event) => event.role === "user" && event.text === "go now"),
    );
    expect(wire.of("queue").at(-1)?.items).toEqual([]);
    // The frame, not the transcript: a follow-up writes the same user message and leaves the turn
    // running, so only the frame the agent was given says which of the two this was.
    expect(lastInFrame(opened.host.logPath(opened.session.id))).toEqual({
      type: "steer",
      message: "go now",
    });

    // The same item, again: it is gone, and the hub says so rather than answering `ok`.
    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "queueRemove", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 5));
    expect(wire.of("error").at(-1)?.error.code).toBe("not-found");

    // Read the transcript only once the turn has ended: a send-now written as a bare prompt is one
    // pi refuses while it streams, and that refusal is a notice in the log, arriving after the
    // words the client drew from its own frame.
    wire.send({
      type: "command",
      id: 6,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilTrue(() => getSession(opened.db, opened.session.id)?.status !== "running");
    const events = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;
    expect(kinds(events, "notice")).toEqual([]);
    expect(
      kinds(events, "message").filter((event) => event.role === "user" && event.text === "go now"),
    ).toHaveLength(1);
  }, 30_000);

  it("keeps a message with an image waiting, since a steer carries only words", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "first" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: {
        type: "prompt",
        text: "look at this",
        images: [{ data: "aGk=", mimeType: "image/png" }],
      },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 4));
    const item = wire.of("queue").at(-1)?.items[1];
    expect(item?.images).toBe(1);

    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "queueSteer", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 5));
    expect(wire.of("error").at(-1)?.error.code).toBe("unsupported");
    // Back where they were, images and all: nothing was sent, nothing was dropped, and the two are
    // in the order they were typed — a refusal is not an excuse to move a message to the head.
    expect(wire.of("queue").at(-1)?.items).toEqual([
      expect.objectContaining({ text: "first" }),
      expect.objectContaining({ text: "look at this", images: 1 }),
    ]);
  }, 30_000);
});

describe("the idle sweep", () => {
  const MINUTES = 15;

  it("is off unless a window was asked for", async () => {
    const opened = await open();
    expect(await opened.hub.sweepIdle(Date.now() + 24 * 60 * 60_000)).toEqual([]);
  }, 20_000);

  it("stops a session that has been quiet, and never one with something to lose", async () => {
    const opened = await open({ idleCloseMinutes: MINUTES });
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    // The card has to be up before it can be answered: the hub refuses an id it has not raised
    // (ADR 0030), so a test that answers early would fail rather than settle anything.
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilLogged(opened, (events) =>
      kinds(events, "status").some((event) => event.status === "idle"),
    );

    const later = Date.now() + (MINUTES + 1) * 60_000;
    // A client is watching, so nothing is stopped under it.
    expect(await opened.hub.sweepIdle(later)).toEqual([]);

    // Nobody is watching now, and the answer is unread: that is what the desk is for, so it stays.
    wire.send({ type: "unfollow", id: 5, sessionId: opened.session.id });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 5));
    opened.db.prepare("update session set unread = 1 where id = ?").run(opened.session.id);
    expect(await opened.hub.sweepIdle(later)).toEqual([]);

    // Read it, and the same sweep stops the agent — leaving the row and the transcript alone.
    opened.db.prepare("update session set unread = 0 where id = ?").run(opened.session.id);
    expect(await opened.hub.sweepIdle(later)).toEqual([opened.session.id]);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("exited");
    const notices = kinds(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
      "notice",
    );
    expect(notices.at(-1)?.message).toContain("nothing to do");
    // The transcript is still there: closing means stopping the process (G1).
    expect(
      kinds(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events, "message")
        .length,
    ).toBeGreaterThan(0);
  }, 30_000);
});

describe("closing a session from the client", () => {
  it("stops the agent and leaves the transcript, queue and open card as they were", async () => {
    // No harness capabilities at all: closing is the hub's own and asks nothing of the harness.
    const opened = await open({
      registry: new HarnessRegistry([{ ...piHarness, capabilities: [] }]),
    });
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "later" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const before = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;
    const relay = opened.host.relay(opened.session.id);
    expect(relay).toBeDefined();
    // A client showing the list without following this session still gets the new row.
    const observer = await connect(opened.hub);
    await observer.until((frames) => frames.some((frame) => frame.type === "session"));

    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "close" },
    });
    // A second close before the first finishes stops nothing twice.
    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "close" },
    });
    await wire.until(
      (frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 4) &&
        frames.some((frame) => frame.type === "ok" && frame.id === 5),
    );
    await relay?.exited;

    expect(getSession(opened.db, opened.session.id)?.status).toBe("exited");
    expect(opened.hub.drivers.has(opened.session.id)).toBe(false);
    const after = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;
    expect(after.slice(0, before.length)).toEqual(before);
    expect(kinds(after.slice(before.length), "notice").map((notice) => notice.message)).toEqual([
      "closed from the client",
      "the session ended with messages still waiting; they are in its queue",
    ]);
    expect(kinds(after, "permission-resolved")).toEqual([]);
    expect(listQueue(opened.db, opened.session.id)).toEqual([
      expect.objectContaining({ text: "later" }),
    ]);
    expect(wire.of("session").at(-1)?.session).toMatchObject({ status: "exited", busy: false });
    await observer.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.status === "exited"),
    );
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" &&
          frame.event.type === "notice" &&
          frame.event.message === "closed from the client",
      ),
    );
  }, 30_000);

  it("leaves the session active when the host cannot stop the relay", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    const before = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;

    // The host link is gone, so relay.stop fails while the agent is still alive.
    opened.client.close();
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "close" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 3));

    expect(wire.of("error").find((frame) => frame.id === 3)?.error.code).toBe("failed");
    expect(getSession(opened.db, opened.session.id)?.status).not.toBe("exited");
    expect(opened.hub.drivers.has(opened.session.id)).toBe(true);
    expect(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events).toEqual(
      before,
    );
  }, 30_000);

  it("leaves an already closed session alone", async () => {
    const opened = await open({ spawn: false });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "close" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    expect(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events).toEqual([]);
  });
});

describe("deleting a session from the client", () => {
  it("stops its agent and removes the row, events, search entries, queue and raw log", async () => {
    // No harness capabilities at all: deleting is the hub's own and asks nothing of the harness.
    const opened = await open({
      registry: new HarnessRegistry([{ ...piHarness, capabilities: [] }]),
    });
    const wire = await following(opened.hub, opened.session.id);
    const observer = await connect(opened.hub);
    await observer.until((frames) => frames.some((frame) => frame.type === "session"));
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "later" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    expect(existsSync(opened.host.logPath(opened.session.id))).toBe(true);

    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await wire.until(
      (frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 4) &&
        frames.some((frame) => frame.type === "removed" && frame.sessionId === opened.session.id),
    );
    await observer.until((frames) =>
      frames.some((frame) => frame.type === "removed" && frame.sessionId === opened.session.id),
    );

    expect(getSession(opened.db, opened.session.id)).toBeUndefined();
    const count = (table: string): number =>
      (
        opened.db
          .prepare(`select count(*) as count from ${table} where session_id = ?`)
          .get(opened.session.id) as { count: number }
      ).count;
    expect(count("event")).toBe(0);
    expect(count("event_fts")).toBe(0);
    expect(count("queue_item")).toBe(0);
    expect(listQueue(opened.db, opened.session.id)).toEqual([]);
    expect(opened.hub.drivers.has(opened.session.id)).toBe(false);
    expect(opened.host.relay(opened.session.id)).toBeUndefined();
    expect(existsSync(opened.host.logPath(opened.session.id))).toBe(false);
  }, 30_000);

  it("deletes an exited session without stopping a relay", async () => {
    const opened = await open({
      spawn: false,
      seeded: [{ type: "notice", level: "info", message: "hello" }],
    });
    const wire = await following(opened.hub, opened.session.id);
    const count = (table: string): number =>
      (
        opened.db
          .prepare(`select count(*) as count from ${table} where session_id = ?`)
          .get(opened.session.id) as { count: number }
      ).count;
    expect(count("event")).toBe(1);
    expect(count("event_fts")).toBe(1);

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await wire.until(
      (frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 2) &&
        frames.some((frame) => frame.type === "removed" && frame.sessionId === opened.session.id),
    );
    expect(getSession(opened.db, opened.session.id)).toBeUndefined();
    expect(count("event")).toBe(0);
    expect(count("event_fts")).toBe(0);
  });

  it("keeps the session when host deletion fails, and allows a retry", async () => {
    let fail = true;
    const opened = await open({
      wrapHost: (client) => failingDelete(client, () => fail),
    });
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "later" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const before = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;

    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 4));
    expect(wire.of("error").find((frame) => frame.id === 4)?.error).toMatchObject({
      code: "failed",
      message: expect.stringContaining("could not delete"),
    });
    expect(wire.of("removed")).toEqual([]);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("exited");
    expect(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events).toEqual(
      expect.arrayContaining(before),
    );
    expect(listQueue(opened.db, opened.session.id)).toHaveLength(1);
    expect(existsSync(opened.host.logPath(opened.session.id))).toBe(true);

    fail = false;
    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await wire.until(
      (frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 5) &&
        frames.some((frame) => frame.type === "removed" && frame.sessionId === opened.session.id),
    );
    expect(getSession(opened.db, opened.session.id)).toBeUndefined();
    expect(listQueue(opened.db, opened.session.id)).toEqual([]);
    expect(existsSync(opened.host.logPath(opened.session.id))).toBe(false);
  }, 30_000);

  it("answers a second delete while one is in flight as failed", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = await open({
      wrapHost: (client) => heldOp(client, "relay.delete", gate),
    });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await opened.host.relay(opened.session.id)?.exited;
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 3));
    expect(wire.of("error").find((frame) => frame.id === 3)?.error).toMatchObject({
      code: "failed",
      message: expect.stringContaining("being deleted"),
    });

    release();
    await wire.until(
      (frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 2) &&
        frames.some((frame) => frame.type === "removed" && frame.sessionId === opened.session.id),
    );
    expect(getSession(opened.db, opened.session.id)).toBeUndefined();
  }, 30_000);

  it("refuses delete while the session is still spawning", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = await open({
      spawn: false,
      wrapHost: (client) => heldOp(client, "relay.spawn", gate),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "session"));
    wire.send({ type: "spawn", id: 1, harness: "pi", cwd: opened.iso.home });

    let spawned: SessionId | undefined;
    await untilTrue(() => {
      const row = opened.db
        .prepare("select id from session where id <> ?")
        .get(opened.session.id) as { id: SessionId } | undefined;
      spawned = row?.id;
      return spawned !== undefined;
    });
    const newId = spawned as SessionId;
    wire.send({
      type: "command",
      id: 2,
      sessionId: newId,
      command: { type: "delete" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));
    expect(wire.of("error").find((frame) => frame.id === 2)?.error).toMatchObject({
      code: "failed",
      message: expect.stringContaining("still starting"),
    });
    expect(getSession(opened.db, newId)).toBeDefined();

    release();
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    expect(getSession(opened.db, newId)).toBeDefined();
  }, 30_000);

  it("refuses to delete when the hostd cannot remove the raw log", async () => {
    const opened = await open({ hostVersions: [2] });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "delete" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));
    expect(wire.of("error").find((frame) => frame.id === 2)?.error.code).toBe("unsupported");
    expect(getSession(opened.db, opened.session.id)).toBeDefined();
    expect(opened.host.relay(opened.session.id)).toBeDefined();
    expect(existsSync(opened.host.logPath(opened.session.id))).toBe(true);
    expect(wire.of("removed")).toEqual([]);
  }, 30_000);
});

describe("answering a card", () => {
  // An answer is a frame written down the relay with no reply of its own: if the id is not a card
  // this session is waiting on, the agent has nothing to settle and the words vanish without a
  // trace. So the hub refuses what it cannot place (ADR 0030).
  const CARD: SessionEvent = {
    type: "permission",
    id: "ui-seeded",
    kind: "confirm",
    title: "Run a command",
  };

  it("refuses an answer for a card nobody raised", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    // The turn is in flight, so an answer written now would reach the agent for real.
    await untilEvent(wire, (event) => event.type === "status" && event.status === "running");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui-invented", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 3));
    const refused = wire.of("error").find((frame) => frame.id === 3);
    expect(refused?.error.code).toBe("not-found");
    expect(refused?.error.message).toContain("ui-invented");
    // Nothing reached the agent: the frame would have been dropped there, silently.
    expect(JSON.stringify(inputFrames(opened))).not.toContain("ui-invented");
  }, 20_000);

  it("recognises a card the log already held when the hub started", async () => {
    // A restart empties the hub's memory while the agent is still blocked on the card it raised
    // before it, so the set of open cards is read back from the log (ADR 0030). `spawn: false` is
    // what a restart looks like here: no driver, so nothing truncates the log to a checkpoint.
    const opened = await open({ spawn: false, seeded: [CARD] });
    const wire = await following(opened.hub, opened.session.id);

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "permission", id: CARD.id, value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => (frame.type === "ok" || frame.type === "error") && frame.id === 2),
    );
    // The card is known, so the refusal is not `not-found`: the hub tried to write it down a relay
    // that this session does not have. That is the difference the log read makes.
    expect(wire.of("error").find((frame) => frame.id === 2)?.error.code).not.toBe("not-found");

    // And one it never raised is still refused, read back or not. For a question this stops at the
    // capability now: pi carries no questionnaire (ADR 0036), so the hub refuses the command before
    // the card set is ever consulted. The set itself is still read back — a claude session's
    // settled question is refused `not-found`, which is the same read (ADR 0030).
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "answer", id: "q-invented", answers: [] },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 3));
    expect(wire.of("error").find((frame) => frame.id === 3)?.error.code).toBe("unsupported");
  });

  it("refuses an answer for the wrong kind of card", async () => {
    // A desk prompt is reported, not answerable, and its id means nothing to a permission. Both are
    // tracked, so the guard has to read the kind and not only the id (ADR 0030).
    const opened = await open({
      spawn: false,
      seeded: [{ type: "desk-prompt", id: "desk1", kind: "confirm" }],
    });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "permission", id: "desk1", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 5));
    expect(wire.of("error").find((frame) => frame.id === 5)?.error.code).toBe("not-found");
  });

  it("lets a card the agent has given up on expire", async () => {
    // A timed-out permission raises no settlement event: the harness simply stops waiting. A card
    // that never expires would approve answers for a dialog nobody is holding, and keep the session
    // out of the idle sweep for as long as the hub runs.
    const expired: SessionEvent = {
      type: "permission",
      id: "ui-timed-out",
      kind: "confirm",
      title: "Run a command",
      timeoutMs: 1_000,
    };
    const minutes = 15;
    const opened = await open({ spawn: false, seeded: [expired], idleCloseMinutes: minutes });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 6,
      sessionId: opened.session.id,
      command: { type: "permission", id: expired.id, value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 6));
    expect(wire.of("error").find((frame) => frame.id === 6)?.error.code).toBe("not-found");

    // And it is not something to lose, so the sweep may stop the agent it left behind — once nobody
    // is watching, which is what the sweep is for.
    wire.send({ type: "unfollow", id: 10, sessionId: opened.session.id });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 10));
    opened.db
      .prepare("update session set status = 'idle', last_activity = ? where id = ?")
      .run(Date.now() - (minutes + 1) * 60_000, opened.session.id);
    expect(await opened.hub.sweepIdle(Date.now())).toEqual([opened.session.id]);
  }, 20_000);

  it("sends an unlogged keystroke and a split prompt to the previous-protocol hostd", async () => {
    const opened = await open({
      registry: new HarnessRegistry([terminalPi]),
      hostVersions: [PROTOCOL_VERSION - 1],
    });
    expect(opened.client.protocolVersion).toBe(PROTOCOL_VERSION - 1);
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "input", text: "hunter2\r" },
    });
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: {
        type: "prompt",
        text: "look",
        images: [{ mimeType: "image/png", data: "iVBORw0KGgo=".repeat(30_000) }],
      },
    });
    await wire.until((frames) =>
      [1, 2].every((id) => frames.some((frame) => frame.type === "ok" && frame.id === id)),
    );

    await untilTrue(() => inputFrames(opened).length > 0);
    const records = inputFrames(opened);
    expect(records.some((record) => "unlogged" in record && record.unlogged)).toBe(true);
    expect(records.some((record) => "more" in record && record.more)).toBe(true);
    expect(readFileSync(opened.host.logPath(opened.session.id), "utf8")).not.toContain("hunter2");
  }, 30_000);

  it("refuses a terminal's command and grid for a harness that is not a terminal", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);
    wire.send({
      type: "spawn",
      id: 1,
      harness: "pi",
      cwd: opened.iso.home,
      command: "htop",
    });
    wire.send({ type: "spawn", id: 2, harness: "pi", cwd: opened.iso.home, cols: 0 });
    await wire.until((frames) =>
      [1, 2].every((id) => frames.some((frame) => frame.type === "error" && frame.id === id)),
    );
    expect(wire.of("error").find((frame) => frame.id === 1)?.error.code).toBe("unsupported");
    expect(wire.of("error").find((frame) => frame.id === 2)?.error.code).toBe("bad-request");
  }, 30_000);

  it("never idle-closes a terminal, and still closes a chat that cannot resume", async () => {
    const minutes = 15;
    // A chat harness with no `resume` starts fresh when it is reopened, so closing it loses nothing
    // the transcript does not have.
    const chat: Harness = {
      ...piHarness,
      name: "chat",
      capabilities: PI_CAPABILITIES.filter((capability) => capability !== "resume"),
    };
    const opened = await open({
      registry: new HarnessRegistry([terminalPi, chat]),
      spawn: false,
      idleCloseMinutes: minutes,
    });
    const other = createSession(opened.db, {
      host: "box",
      harness: "chat",
      cwd: opened.iso.home,
      status: "exited",
    });
    opened.db
      .prepare("update session set status = 'idle', last_activity = ?")
      .run(Date.now() - (minutes + 1) * 60_000);
    expect(await opened.hub.sweepIdle(Date.now())).toEqual([other.id]);
  }, 20_000);

  it("forwards an answer while the driver is still reading the raw log", async () => {
    // Adoption truncates the log to the checkpoint and re-derives from the raw frames (ADR 0027), so
    // a card can sit past that checkpoint and be missing from the log until the driver recovers it.
    // In that window absence is not evidence: the answer goes down rather than being refused, which
    // is the whole point of the read-back.
    //
    // The driver's reads are held until the answer has been taken. Following asks the agent what it
    // offers, and once its reply is committed the hub has caught up and rightly refuses an id it
    // knows was never raised, so without the hold the test races that reply.
    let release = (): void => {};
    const holdReads = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = await open({ holdReads });
    const wire = await following(opened.hub, opened.session.id);

    wire.send({
      type: "command",
      id: 7,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui-written-back", value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => (frame.type === "ok" || frame.type === "error") && frame.id === 7),
    );
    expect(wire.of("error").find((frame) => frame.id === 7)).toBeUndefined();
    release();

    // Once the driver has committed, the hub knows what this session has raised, and an id it never
    // raised is refused.
    await prompt(wire, opened.session.id, 8);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 9,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui-after-catchup", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 9));
    expect(wire.of("error").find((frame) => frame.id === 9)?.error.code).toBe("not-found");
  }, 20_000);

  it("forgets a card once it is settled", async () => {
    const opened = await open({ spawn: false, seeded: [CARD] });
    const wire = await following(opened.hub, opened.session.id);
    const settled: SessionEvent = {
      type: "permission-resolved",
      id: CARD.id,
      decision: "Allow",
    };
    opened.db
      .prepare("insert into event (session_id, seq, ts, kind, payload) values (?, ?, ?, ?, ?)")
      .run(opened.session.id, 99, 1, settled.type, JSON.stringify(settled));

    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "permission", id: CARD.id, value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 4));
    expect(wire.of("error").find((frame) => frame.id === 4)?.error.code).toBe("not-found");
  });
});

describe("the queue's failure paths", () => {
  it("sends one message per settle, and keeps the rest waiting", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    for (const [index, text] of ["first", "second"].entries()) {
      wire.send({
        type: "command",
        id: 10 + index,
        sessionId: opened.session.id,
        command: { type: "prompt", text },
      });
      await wire.until((frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 10 + index),
      );
    }
    expect(
      wire
        .of("queue")
        .at(-1)
        ?.items.map((item) => item.text),
    ).toEqual(["first", "second"]);

    // The turn settles: exactly one goes down, and the other is still the hub's.
    wire.send({
      type: "command",
      id: 20,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    const users = () =>
      kinds(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events, "message")
        .filter((event) => event.role === "user")
        .map((event) => event.text);
    await untilLogged(opened, () => users().includes("first"));
    expect(users()).not.toContain("second");
    expect(
      wire
        .of("queue")
        .at(-1)
        ?.items.map((item) => item.text),
    ).toEqual(["second"]);
  }, 30_000);

  it("puts a message back when the write to the agent fails", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "keep me" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const item = wire.of("queue").at(-1)?.items[0];

    // hostd is gone, so the write cannot land at all: the hub tells the client it failed, and the
    // words are back where they were rather than being taken by a send that never happened.
    opened.client.close();
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "queueSteer", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 4));
    expect(wire.of("error").at(-1)?.error.code).toBe("failed");
    expect(listQueue(opened.db, opened.session.id).map((queued) => queued.text)).toEqual([
      "keep me",
    ]);
  }, 30_000);

  it("puts a message back when the agent refuses it, rather than swallowing it", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "keep me" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    // The relay is gone, so nothing can take the message: it stays in the queue, and the session
    // says once that it ended with words still waiting rather than dropping them.
    await opened.client.call("relay.stop", { sessionId: opened.session.id });
    await untilTrue(() => getSession(opened.db, opened.session.id)?.status === "exited");
    await untilTrue(
      () =>
        kinds(
          opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
          "notice",
        ).filter((notice) => notice.message.includes("still waiting")).length === 1,
    );
    expect(listQueue(opened.db, opened.session.id).map((queued) => queued.text)).toEqual([
      "keep me",
    ]);
  }, 30_000);
});

describe("an answer nobody was watching", () => {
  it("marks the session unread, and following it is the read", async () => {
    const opened = await open();
    // A client that drives the session but does not follow it: nobody is watching the transcript.
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "session"));
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "Hello world" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    // The card is answered from the same unwatched connection, and the turn settles.
    await untilLogged(opened, (events) => kinds(events, "permission").length > 0);
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilLogged(opened, (events) =>
      kinds(events, "status").some((event) => event.status === "idle"),
    );
    await untilTrue(() => getSession(opened.db, opened.session.id)?.unread === true);

    // Following it is the read: the flag clears, and the row a follower gets says so.
    const reader = await following(opened.hub, opened.session.id);
    expect(getSession(opened.db, opened.session.id)?.unread).toBe(false);
    expect(
      reader
        .of("session")
        .map((frame) => frame.session.unread)
        .at(-1),
    ).not.toBe(true);
  }, 30_000);
});

describe("a prompt too long for one record", () => {
  it("reaches the agent whole, so the transcript has the prompt the operator typed", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    const text = "look at this";
    // A prompt with an image is the case that reaches the limit: base64 in the JSON goes past
    // MAX_RECORD_BYTES, so the hub writes it as parts marked `more` (ADR 0009). A wiring mistake —
    // a dropped `more`, parts in the wrong order — would still pass `inputParts`'s unit test but
    // reach the agent as unparseable bytes.
    const image = "iVBORw0KGgo=".repeat(30_000);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: {
        type: "prompt",
        text,
        images: [{ mimeType: "image/png", data: image, name: "shot.png" }],
      },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    // The translator only writes a user message when the record it read was one whole JSON frame.
    await untilLogged(opened, (events) =>
      events.some((event) => event.type === "message" && event.role === "user"),
    );
    const asked = kinds(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
      "message",
    ).find((event) => event.role === "user");
    expect(asked?.text).toBe(text);
    // The image is in the stored message, so a page loaded later shows it with nothing else to ask.
    expect(asked?.images).toEqual([{ mimeType: "image/png", data: image }]);
    // And the agent itself is answering it, which it cannot do for a prompt it never read whole.
    await untilEvent(wire, (event) => event.type === "status" && event.status === "running");
  }, 30_000);

  it("gives pi the image as a typed block, which is the only shape it reads", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    const png = { mimeType: "image/png", data: "iVBORw==", name: "shot.png" };
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "", images: [png] },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    expect(lastInFrame(opened.host.logPath(opened.session.id))).toEqual({
      type: "prompt",
      message: "",
      images: [{ type: "image", mimeType: "image/png", data: "iVBORw==" }],
    });
    // An image with no words is still the operator's message, and the transcript keeps it.
    await untilLogged(opened, (events) =>
      events.some((event) => event.type === "message" && event.role === "user"),
    );
    const asked = kinds(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
      "message",
    ).find((event) => event.role === "user");
    expect(asked).toMatchObject({
      text: "",
      images: [{ mimeType: "image/png", data: "iVBORw==" }],
    });
  }, 30_000);
});

describe("a command's frame on the wire", () => {
  it("is one part when it fits, and parts that rejoin to the same JSON when it does not", () => {
    const frame = JSON.stringify({ type: "prompt", message: "Hello world" });
    expect(inputParts(frame)).toEqual([{ data: frame }]);

    // A prompt with images is the case that reaches the limit: base64 in the JSON is past it.
    const large = JSON.stringify({
      type: "prompt",
      message: "look",
      images: [{ data: "iVBORw0KGgo=".repeat(30_000) }],
    });
    const parts = inputParts(large);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.encoding).toBe("base64");
      expect(part.data.length).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    }
    expect(parts.slice(0, -1).every((part) => part.more === true)).toBe(true);
    expect(parts.at(-1)?.more).toBeUndefined();

    const joined = Buffer.concat(parts.map((part) => Buffer.from(part.data, "base64"))).toString(
      "utf8",
    );
    expect(joined).toBe(large);
  });
});

describe("spawning a session", () => {
  it("lists pi as installed, spawns a session, and drives it to an answered card", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "pi", installed: true, version: "0.0.0-fake" }),
    );
    // claude is carried but not offered: an isolated HOME has no Agent SDK, so the probe answers null
    // and a client is never shown a harness whose sessions cannot start (ADR 0034).
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "claude", installed: false }),
    );

    wire.send({ type: "spawn", id: 1, harness: "pi", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const spawned = wire.of("spawned").find((frame) => frame.id === 1);
    expect(spawned).toBeDefined();
    const sessionId = spawned?.sessionId as SessionId;

    // The new row is durable and reaches the spawner as a `session` frame, as it reaches everyone.
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.id === sessionId),
    );
    expect(getSession(opened.db, sessionId)?.status).toBe("starting");

    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    await prompt(wire, sessionId, 3);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 4,
      sessionId,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 4));
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );

    expect(getSession(opened.db, sessionId)?.status).toBe("idle");
    expect(kinds(wire.events, "message")).toContainEqual(
      expect.objectContaining({ role: "user", text: "Hello world" }),
    );
  }, 30_000);

  it("refuses a spawn this hub does not know, and a cwd that is not a directory", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    wire.send({ type: "spawn", id: 1, harness: "no-such-harness", cwd: opened.iso.home });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error").find((frame) => frame.id === 1)).toMatchObject({
      error: { code: "unsupported" },
    });

    wire.send({ type: "spawn", id: 2, harness: "pi", cwd: "" });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));
    expect(wire.of("error").find((frame) => frame.id === 2)).toMatchObject({
      error: { code: "bad-request" },
    });
  }, 30_000);

  it("refuses a spawn for a harness the host does not have installed", async () => {
    const registry = new HarnessRegistry([
      {
        ...piHarness,
        name: "gone",
        probe: ["no-such-pi", "--version"],
        detect: () => ({ installed: false }),
      },
    ]);
    const opened = await open({ spawn: false, registry });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "gone", installed: false }),
    );

    wire.send({ type: "spawn", id: 1, harness: "gone", cwd: opened.iso.home });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error").find((frame) => frame.id === 1)).toMatchObject({
      error: { code: "unsupported" },
    });
    // Nothing was started, and the existing exited row is the only one.
    expect([...opened.hub.drivers.keys()]).toEqual([]);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("exited");
  }, 30_000);
});

// A harness whose agent runs under a companion (ADR 0032): the hub sends the bytes to the host, the
// spawn names the hash it computed, and the relay runs the installed bundle. The claude harness's own
// bundle needs a build and an SDK, so these tests hand the hub the fake companion instead — the same
// bytes, the same install, a process that answers without either.
describe("a harness with a companion", () => {
  /** The SDK version these tests report, obviously fake because no SDK is installed for them. */
  const FAKE_SDK_VERSION = "0.0.0-fake-sdk";

  /**
   * The real claude harness, shipping the fake companion the relay can actually run here. `detect`
   * is overridden too: the probe answers for the Agent SDK, not the CLI (ADR 0034), and a fake host
   * is exactly the seam where what the probe would have said is stated instead of run.
   */
  function withFakeCompanion(harness: Harness = claudeHarness): Harness {
    return {
      ...harness,
      detect: () => ({ installed: true, version: FAKE_SDK_VERSION }),
      companion: { name: "claude", bundle: () => fakeClaudeCompanion() },
    };
  }

  it("installs the bundle by hash, then spawns the relay under it", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    // The fake host reports an SDK, so the host says a session can start and this build says it can
    // ship a companion: the pair a client needs before it offers one.
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "claude", installed: true, version: FAKE_SDK_VERSION }),
    );

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const sessionId = wire.of("spawned").find((frame) => frame.id === 1)?.sessionId as SessionId;

    // On the host it is one file, named by the hash of the bytes the hub sent it.
    const installed = readdirSync(opened.host.companionsDir);
    expect(installed).toEqual([expect.stringMatching(/^claude-sha384-[0-9a-f]{96}\.mjs$/)]);

    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    wire.send({ type: "command", id: 3, sessionId, command: { type: "prompt", text: "hello" } });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    // The fake companion's plain turn, translated: deltas coalesced into one assistant message, and
    // the turn's end taking the session idle.
    await untilEvent(
      wire,
      (event) =>
        event.type === "message" && event.role === "assistant" && event.text === "Hello world",
    );
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );
    // The turn's end brings a session frame whose usage totals include the result just reported.
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.usage !== undefined),
    );
    expect(wire.of("session").at(-1)?.session.usage).toEqual({ input: 10, output: 5, costUsd: 0 });
    expect(getSession(opened.db, sessionId)?.harness).toBe("claude");
  }, 30_000);

  it("puts a pasted image in the prompt, and keeps it in the transcript", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));
    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const sessionId = wire.of("spawned").find((frame) => frame.id === 1)?.sessionId as SessionId;
    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    const png = { mimeType: "image/png", data: "iVBORw==" };
    wire.send({
      type: "command",
      id: 3,
      sessionId,
      command: { type: "prompt", text: "why is this red?", images: [png] },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    expect(lastInFrame(opened.host.logPath(sessionId))).toEqual({
      type: "prompt",
      content: [
        { type: "text", text: "why is this red?" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
      ],
    });
    await untilEvent(wire, (event) => event.type === "status" && event.status === "idle");
    // A reload reads the log, not the live frames, so the image has to be in the stored message.
    const asked = kinds(opened.log.page({ sessionId, limit: MAX_PAGE }).events, "message").find(
      (event) => event.role === "user",
    );
    expect(asked).toMatchObject({ text: "why is this red?", images: [png] });
  }, 30_000);

  it("answers a question the agent asked, and the turn goes on", async () => {
    // A questionnaire is the one card whose answer is not a verdict: the hub holds the card, the
    // client sends index-keyed answers, and the harness turns them into the frame the agent reads
    // (ADR 0030, 0032). Nothing here is the browser — the round trip is the command and the event.
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const sessionId = wire.of("spawned").find((frame) => frame.id === 1)?.sessionId as SessionId;
    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    // "ask" is the fake companion's questionnaire turn: it stops on an `AskUserQuestion` card.
    wire.send({
      type: "command",
      id: 3,
      sessionId,
      command: { type: "prompt", text: "ask me something" },
    });
    await untilEvent(wire, (event) => event.type === "question");
    const asked = wire
      .of("event")
      .map((frame) => frame.event)
      .find((event) => event.type === "question");
    if (asked?.type !== "question") throw new Error("a question event");
    // A single-select, a multi-select and one with no options at all: the three shapes a card has to
    // answer, and the third is why every question takes typed words.
    expect(asked.questions).toHaveLength(3);

    wire.send({
      type: "command",
      id: 4,
      sessionId,
      command: {
        type: "answer",
        id: asked.id,
        answers: [
          { questionIndex: 0, optionIndexes: [1] },
          { questionIndex: 1, optionIndexes: [0, 2] },
          { questionIndex: 2, text: "a note" },
        ],
      },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 4));

    // The answers came back through the companion as its index-keyed handshake (`q0`/`o1`), and the
    // turn finished instead of stalling on the card.
    await untilEvent(
      wire,
      (event) => event.type === "message" && event.text.startsWith("Answered:"),
    );
    const answered = wire
      .of("event")
      .map((frame) => frame.event)
      .find((event) => event.type === "message" && event.text.startsWith("Answered:"));
    expect(answered?.type === "message" ? answered.text : "").toBe(
      "Answered: q0=o1, q1=o0,o2, q2=a note",
    );

    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );
    // A settled card is no longer a card: a second answer is refused (ADR 0030).
    wire.send({
      type: "command",
      id: 5,
      sessionId,
      command: {
        type: "answer",
        id: asked.id,
        answers: [{ questionIndex: 0, optionIndexes: [0] }],
      },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 5));
    expect(wire.of("error").find((frame) => frame.id === 5)?.error.code).toBe("not-found");

    // Declining is the other answer a card takes: a denial in words, and the turn goes on without
    // one rather than waiting for a questionnaire nobody will fill in.
    wire.send({
      type: "command",
      id: 6,
      sessionId,
      command: { type: "prompt", text: "ask me again" },
    });
    // The second questionnaire is a card of its own, not the one already settled.
    await untilEvent(wire, (event) => event.type === "question" && event.id !== asked.id);
    const second = wire
      .of("event")
      .map((frame) => frame.event)
      .find((event) => event.type === "question" && event.id !== asked.id);
    if (second?.type !== "question") throw new Error("a second question event");
    wire.send({
      type: "command",
      id: 7,
      sessionId,
      command: { type: "answer", id: second.id, cancel: true },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 7));
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" &&
          frame.event.type === "message" &&
          frame.event.text === "Not answered.",
      ),
    );
    // And it settles as a denial, which is the word the client draws for it.
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" &&
          frame.event.type === "permission-resolved" &&
          frame.event.id === second.id &&
          frame.event.decision === "deny",
      ),
    );
  }, 30_000);

  it("asks the companion what it offers, and reports the model the SDK resolved", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));
    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const sessionId = wire.of("spawned").find((frame) => frame.id === 1)?.sessionId as SessionId;

    // Following asks the companion, because the hub holds no list for a session it has just
    // started. The companion answers from the SDK; the row takes the model the CLI reports.
    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "options" && frame.sessionId === sessionId && frame.models.length > 0,
      ),
    );
    expect(
      wire
        .of("options")
        .at(-1)
        ?.models.map((model) => model.value),
    ).toEqual(["default", "fake-opus"]);
    // The SDK's slash commands come back on the same frame, for the composer's menu.
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "options" && frame.sessionId === sessionId && frame.commands.length > 0,
      ),
    );
    expect(wire.of("options").at(-1)?.commands).toEqual([
      { name: "fake-skill", description: "A skill the fake knows" },
    ]);

    // The CLI reports the model it resolved on the first turn, not at startup.
    wire.send({ type: "command", id: 3, sessionId, command: { type: "prompt", text: "hello" } });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.model !== undefined),
    );
    expect(wire.of("session").at(-1)?.session).toMatchObject({
      harness: "claude",
      model: "fake-sonnet",
    });
    // No levels: the companion enumerates models, not the effort each one takes.
    expect(wire.of("options").at(-1)?.thinkingLevels).toEqual([]);
  }, 30_000);

  it("installs it once for a second session, because a hash is immutable", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    for (const id of [1, 2]) {
      wire.send({ type: "spawn", id, harness: "claude", cwd: opened.iso.home });
      await wire.until((frames) =>
        frames.some((frame) => frame.type === "spawned" && frame.id === id),
      );
    }
    expect(readdirSync(opened.host.companionsDir)).toHaveLength(1);
  }, 30_000);

  it("sends it again when the host has lost the install it thought it had", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );

    // The host losing its companions is a wiped state directory, or a host replaced under a running
    // hub: a cache that never heals would refuse every session until the hub restarted.
    rmSync(opened.host.companionsDir, { recursive: true, force: true });
    wire.send({ type: "spawn", id: 2, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 2),
    );

    expect(readdirSync(opened.host.companionsDir)).toEqual([
      expect.stringMatching(/^claude-sha384-[0-9a-f]{96}\.mjs$/),
    ]);
    expect(wire.of("error")).toEqual([]);
  }, 30_000);

  it("refuses a harness whose companion this build cannot ship, before a row exists", async () => {
    const unbuilt: Harness = {
      ...withFakeCompanion(),
      companion: {
        name: "claude",
        bundle: () => {
          throw new Error("the claude companion is not built here: run `pnpm build:companions`");
        },
      },
    };
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, unbuilt]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    // Not offered to a client: a harness that can only work after someone runs a build is not
    // installed, whatever the host's CLI inventory says.
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "claude", installed: false }),
    );

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error").find((frame) => frame.id === 1)).toMatchObject({
      error: { code: "unsupported", message: expect.stringContaining("pnpm build:companions") },
    });
    // The refusal came before the row: nothing was created, and nothing was installed.
    expect(wire.of("session").filter((frame) => frame.session.harness === "claude")).toEqual([]);
    expect(existsSync(opened.host.companionsDir)).toBe(false);
  }, 30_000);
});

/** The text of one WebSocket message, which is always JSON between a client and the hub. */
function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

describe("the model and the thinking level", () => {
  /** Every frame the hub wrote to the agent, decoded. */
  function sentFrames(opened: Fixture): unknown[] {
    const out: unknown[] = [];
    for (const record of inputFrames(opened)) {
      if ("dir" in record) out.push(JSON.parse(record.data) as unknown);
    }
    return out;
  }

  /** The kinds of frame the hub wrote, which is what a test about a control reads. */
  function asked(opened: Fixture): string[] {
    return sentFrames(opened).map((frame) => (frame as { type?: string }).type ?? "?");
  }

  it("asks a session what it offers when a client attaches, and sends the answers whole", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);

    // A client that attaches is sent the row, the queue and the options: the hub holds no list for
    // a session it has just spawned, so it asks the agent (ADR 0037).
    expect(wire.of("options")).toHaveLength(1);
    expect(wire.of("options")[0]).toMatchObject({ sessionId: opened.session.id, models: [] });

    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "options" &&
          frame.sessionId === opened.session.id &&
          frame.models.length > 0,
      ),
    );
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "options" &&
          frame.sessionId === opened.session.id &&
          frame.models.length > 0 &&
          frame.thinkingLevels.length > 0,
      ),
    );
    await untilTrue(() => asked(opened).includes("get_state"));
    expect(asked(opened)).toEqual(
      expect.arrayContaining([
        "get_available_models",
        "get_available_thinking_levels",
        "get_commands",
        "get_state",
      ]),
    );
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "options" &&
          frame.sessionId === opened.session.id &&
          frame.commands.length > 0,
      ),
    );
    // The commands ride the same frame as the lists, and an answer to one question keeps the
    // others: the fake answers models, levels and commands in separate replies.
    expect(wire.of("options").at(-1)).toMatchObject({
      models: [{ value: "fake/fake-model" }, { value: "fake/other-model" }],
      commands: [
        { name: "skill:audit", description: "Full security audit", source: "skill" },
        { name: "fix-tests", description: "Fix failing tests", source: "prompt" },
      ],
    });
    const options = wire.of("options").at(-1);
    expect(options?.models.map((model) => model.value)).toEqual([
      "fake/fake-model",
      "fake/other-model",
    ]);
    // Only the levels this build offers, in its own order: the fake has `high, low, off`.
    expect(options?.thinkingLevels).toEqual(["off", "low", "high"]);
  }, 30_000);

  it("asks again on the next attach while the commands are unanswered, and not once they are", async () => {
    // pi without its command question: the models arrive, the commands never do.
    const silent: Harness = {
      ...piHarness,
      discover: (session) => {
        const frames = piHarness.discover?.(session);
        if (!Array.isArray(frames)) return frames ?? { unsupported: true };
        return frames.filter((held) => (held.frame as { type?: string }).type !== "get_commands");
      },
    };
    const opened = await open({ registry: new HarnessRegistry([silent]) });
    const count = (type: string) => asked(opened).filter((held) => held === type).length;
    const first = await following(opened.hub, opened.session.id);
    await first.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.models.length > 0),
    );
    expect(count("get_available_models")).toBe(1);

    await following(opened.hub, opened.session.id);
    await untilTrue(() => count("get_available_models") === 2);
  }, 30_000);

  it("does not ask again on attach once the agent has answered everything", async () => {
    const opened = await open();
    const count = (type: string) => asked(opened).filter((held) => held === type).length;
    const first = await following(opened.hub, opened.session.id);
    await first.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.commands.length > 0),
    );
    await untilTrue(() => count("get_state") === 1);

    const second = await following(opened.hub, opened.session.id);
    expect(second.of("options").at(-1)?.commands.length).toBeGreaterThan(0);
    // Nothing to wait on for a question that should not be sent, so give a wrong one time to land.
    await new Promise((done) => setTimeout(done, 300));
    expect(count("get_available_models")).toBe(1);
  }, 30_000);

  it("shows what the agent reports it is running, not what the spawn asked for", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);

    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.model !== undefined),
    );
    expect(wire.of("session").at(-1)?.session).toMatchObject({
      model: "fake/fake-model",
      thinkingLevel: "high",
    });
  }, 30_000);

  it("switches the model with the frame the agent takes, and reports the one it settled on", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.models.length > 0),
    );

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "model", value: "fake/other-model" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    await wire.until((frames) =>
      frames.some(
        (frame) => frame.type === "session" && frame.session.model === "fake/other-model",
      ),
    );

    expect(sentFrames(opened)).toContainEqual({
      type: "set_model",
      id: "model",
      provider: "fake",
      modelId: "other-model",
    });
  }, 30_000);

  it("drops the old model's levels when the model changes", async () => {
    // Levels belong to the model. The fake offers three on its first model and none on the second,
    // and a level list left over from the first would be a control offering settings the session
    // cannot take — and a refusal check waving them through (ADR 0038).
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.thinkingLevels.length > 0),
    );

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "model", value: "fake/other-model" },
    });
    await wire.until((frames) =>
      frames.some(
        (frame) => frame.type === "session" && frame.session.model === "fake/other-model",
      ),
    );
    // The re-ask runs after the switch, so wait for the answers to have landed: the levels stay
    // empty, because this model has none and an empty answer never erases a list.
    await untilTrue(() => asked(opened).filter((type) => type === "get_state").length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(wire.of("options").at(-1)?.thinkingLevels).toEqual([]);
  }, 30_000);

  it("refuses a level this model does not offer, rather than letting the agent clamp it", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.thinkingLevels.length > 0),
    );

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "thinking", level: "medium" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));

    expect(wire.of("error")[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(wire.of("error")[0]?.error.message).toContain("off, low, high");
    // Nothing reached the agent, so nothing had to be un-done.
    expect(asked(opened)).not.toContain("set_thinking_level");
  }, 30_000);

  it("takes a level the model does offer, and follows the agent's own report of it", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.thinkingLevels.length > 0),
    );

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "thinking", level: "low" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.thinkingLevel === "low"),
    );

    expect(wire.of("session").at(-1)?.session.thinkingLevel).toBe("low");
  }, 30_000);

  it("refuses a level this build does not have at all", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "thinking", level: "maximal" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));

    expect(wire.of("error")[0]).toMatchObject({ error: { code: "bad-request" } });
  }, 30_000);

  it("refuses a level for a harness that claims no levels", async () => {
    const narrowed = new HarnessRegistry([
      {
        ...piHarness,
        capabilities: PI_CAPABILITIES.filter((capability) => capability !== "thinkingLevels"),
      },
    ]);
    const opened = await open({ registry: narrowed });
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "thinking", level: "low" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));

    expect(wire.of("error")[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(asked(opened)).not.toContain("set_thinking_level");
  }, 30_000);

  it("answers the new-session sheet with what that harness last reported", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "options" && frame.models.length > 0),
    );

    // The sheet opens before there is a session to ask, so its list is what a live one reported.
    wire.send({ type: "models", id: 5, harness: "pi" });
    await wire.until((frames) => frames.some((frame) => frame.type === "models" && frame.id === 5));
    expect(wire.of("models")[0]?.items.map((model) => model.value)).toEqual([
      "fake/fake-model",
      "fake/other-model",
    ]);

    // A harness this hub has never run has nothing to show, and says so rather than inventing one:
    // the sheet then offers that harness's own default.
    wire.send({ type: "models", id: 6, harness: "claude" });
    await wire.until((frames) => frames.some((frame) => frame.type === "models" && frame.id === 6));
    expect(wire.of("models")[1]?.items).toEqual([]);
  }, 30_000);
});

// A terminal session end to end: the hub spawns the pty companion on the fake host, which runs the
// real util-linux `script` over `sh`. Nothing here is an agent; the shell is what a terminal runs.
describe.skipIf(process.platform !== "linux")("a terminal session", () => {
  /** The pty harness, shipping its companion from source: a bundle that imports it and starts it. */
  const ptyFromSource: Harness = {
    ...ptyHarness,
    companion: {
      name: "pty",
      bundle: () => {
        const main = pathToFileURL(
          join(import.meta.dirname, "..", "..", "harnesses", "pty", "src", "host", "main.ts"),
        ).href;
        return new TextEncoder().encode(`import { main } from ${JSON.stringify(main)};\nmain();\n`);
      },
    },
  };

  it("runs a command in a terminal, shows its output, and keeps the keystrokes out of the log", async () => {
    const opened = await open({ spawn: false, registry: new HarnessRegistry([ptyFromSource]) });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "pty", installed: true }),
    );

    wire.send({
      type: "spawn",
      id: 1,
      harness: "pty",
      cwd: opened.iso.home,
      command: "sh",
      cols: 90,
      rows: 20,
    });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const sessionId = wire.of("spawned").find((frame) => frame.id === 1)?.sessionId as SessionId;
    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await untilEvent(wire, (event) => event.type === "status" && event.status === "idle");

    // Typed in a sum, so the answer is something only the shell could have written.
    wire.send({
      type: "command",
      id: 3,
      sessionId,
      command: { type: "input", text: "echo hunter$((40+2)); stty size\r" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const shown = (): string =>
      wire
        .of("event")
        .flatMap((frame) => (frame.event.type === "terminal" ? [frame.event.data] : []))
        .join("");
    await untilTrue(() => shown().includes("hunter42") && shown().includes("20 90"));
    expect(wire.of("event").map((frame) => frame.event)).toContainEqual(
      expect.objectContaining({ type: "terminal-size", cols: 90, rows: 20 }),
    );

    // What went down is in the raw log only as its length.
    const raw = readFileSync(opened.host.logPath(sessionId), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as RawRecord);
    const typed = raw.filter((record) => "dir" in record && record.dir === "in");
    expect(typed.length).toBeGreaterThan(0);
    for (const record of typed) expect(record).toMatchObject({ data: "", unlogged: true });

    // Typing `exit` ends the shell, and the session with it.
    wire.send({ type: "command", id: 4, sessionId, command: { type: "input", text: "exit\r" } });
    await untilEvent(wire, (event) => event.type === "status" && event.status === "exited");
    expect(getSession(opened.db, sessionId)?.status).toBe("exited");
  }, 30_000);
});

/** A push device registered through the hub's own route, as the page's bell does. */
async function registerDevice(
  hub: HubServer,
  endpoint = "https://push.example.com/phone",
  label = "phone",
): Promise<void> {
  const response = await fetch(`${hub.url}/api/push/subscribe`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${hub.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      subscription: { endpoint, keys: { p256dh: "p256dh", auth: "auth" } },
      label,
    }),
  });
  expect(response.status).toBe(200);
}

describe("device notifications", () => {
  it("pushes a permission card while no page is watching, and names only the session", async () => {
    const delivered: { body: string; endpoint: string; title: string }[] = [];
    const opened = await open({
      push: {
        generate: () => ({ publicKey: "public-key", privateKey: "private-key" }),
        deliver: async (device, body) => {
          const payload = JSON.parse(body) as { title: string; body: string };
          delivered.push({
            body: payload.body,
            title: payload.title,
            endpoint: device.endpoint,
          });
        },
      },
    });
    await registerDevice(opened.hub);
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "session"));

    await prompt(wire, opened.session.id, 2);
    await untilLogged(opened, (events) => events.some((event) => event.type === "permission"));
    await untilTrue(() => delivered.length > 0);
    await wire.until((frames) => frames.some((frame) => frame.type === "notify"));

    expect(delivered[0]).toMatchObject({
      endpoint: "https://push.example.com/phone",
      title: basename(opened.iso.home),
      body: "waiting for you",
    });
    const notify = wire.of("notify")[0];
    expect(notify).toMatchObject({
      id: opened.session.id,
      title: basename(opened.iso.home),
      body: "waiting for you",
      tag: `session:${opened.session.id}`,
    });
    // The card's own words never leave the hub in a notification.
    expect(JSON.stringify(notify)).not.toContain("dangerous");
  }, 30_000);

  it("stays quiet on the page and on push while a page is looking at the session", async () => {
    const delivered: string[] = [];
    const opened = await open({
      push: {
        generate: () => ({ publicKey: "public-key", privateKey: "private-key" }),
        deliver: async (_device, body) => {
          delivered.push(body);
        },
      },
    });
    await registerDevice(opened.hub);
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "visibility", visible: true, focused: true },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    await prompt(wire, opened.session.id, 3);
    await untilEvent(wire, (event) => event.type === "permission");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(wire.of("notify")).toEqual([]);
    expect(delivered).toEqual([]);
  }, 30_000);

  it("pushes a card to a locked phone whose page is still connected but hidden", async () => {
    const delivered: string[] = [];
    const opened = await open({
      push: {
        generate: () => ({ publicKey: "public-key", privateKey: "private-key" }),
        deliver: async (_device, body) => {
          delivered.push(body);
        },
      },
    });
    await registerDevice(opened.hub);
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "visibility", visible: false, focused: false },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    await prompt(wire, opened.session.id, 3);
    await untilEvent(wire, (event) => event.type === "permission");
    await untilTrue(() => delivered.length > 0);
    expect(JSON.parse(delivered[0] ?? "{}")).toMatchObject({ body: "waiting for you" });
  }, 30_000);

  it("tells the operator when the idle sweep closes a session", async () => {
    const delivered: { body: string; title: string }[] = [];
    const opened = await open({
      spawn: false,
      idleCloseMinutes: 1,
      push: {
        generate: () => ({ publicKey: "public-key", privateKey: "private-key" }),
        deliver: async (_device, body) => {
          delivered.push(JSON.parse(body) as { body: string; title: string });
        },
      },
    });
    await registerDevice(opened.hub);
    opened.db
      .prepare("update session set status = 'idle', last_activity = 0 where id = ?")
      .run(opened.session.id);

    const stopped = await opened.hub.sweepIdle(Date.now());
    expect(stopped).toEqual([opened.session.id]);
    await untilTrue(() => delivered.length > 0);
    expect(delivered[0]).toMatchObject({
      title: basename(opened.iso.home),
      body: "closed after inactivity",
    });
  }, 30_000);

  it("registers and removes push devices behind the hub's token", async () => {
    const opened = await open({ spawn: false });
    const unauthorised = await fetch(`${opened.hub.url}/api/push`);
    expect(unauthorised.status).toBe(401);

    const headers = { authorization: `Bearer ${opened.hub.token}` };
    const info = (await (await fetch(`${opened.hub.url}/api/push`, { headers })).json()) as {
      enabled: boolean;
      publicKey: string;
      devices: unknown[];
    };
    expect(info.enabled).toBe(true);
    expect(info.publicKey.length).toBeGreaterThan(0);
    expect(info.devices).toEqual([]);

    const bad = await fetch(`${opened.hub.url}/api/push/subscribe`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ subscription: { endpoint: "http://insecure.example/x" } }),
    });
    expect(bad.status).toBe(400);

    await registerDevice(opened.hub, "https://push.example.com/one", "pixel");
    const listed = (await (await fetch(`${opened.hub.url}/api/push`, { headers })).json()) as {
      devices: { label: string; addedAt: number }[];
    };
    expect(listed.devices).toEqual([{ label: "pixel", addedAt: expect.any(Number) }]);
    expect(JSON.stringify(listed)).not.toContain("https://push.example.com");

    const removed = (await (
      await fetch(`${opened.hub.url}/api/push/unsubscribe`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://push.example.com/one" }),
      })
    ).json()) as { ok: boolean; devices: unknown[] };
    expect(removed.ok).toBe(true);
    expect(removed.devices).toEqual([]);
  }, 30_000);
});
