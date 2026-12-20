import { readFileSync } from "node:fs";
import { join } from "node:path";
import { piArgv } from "@stigmergy-dev/harness-pi";
import { HostdServer } from "@stigmergy-dev/hostd";
import {
  type ClientMessage,
  type ClientReply,
  type HubFrame,
  PROTOCOL_VERSION,
  type StoredEvent,
} from "@stigmergy-dev/protocol";
import {
  FAKE_HOSTD_HASH,
  FAKE_SSH_ENV,
  FakeHost,
  fakePiEnv,
  type Isolation,
  useIsolation,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type RawData, WebSocket } from "ws";
import {
  connectSshHost,
  createHubServer,
  createSession,
  EventLog,
  getSession,
  HarnessRegistry,
  type HostLink,
  type HubServer,
  openDatabase,
} from "../src/index.ts";

// A session driven through the ssh tunnel, with the tunnel's ssh killed mid-turn: the tunnel opens
// again, the hub adopts the session at its checkpoint, and the answer to the card reaches the
// client as events. The hostd is a real server over TCP, the fake ssh forwards to it, the host and
// pi behind it are the fakes.

let iso: Isolation | undefined;
let host: FakeHost | undefined;
let hostd: HostdServer | undefined;
let link: HostLink | undefined;
let hub: HubServer | undefined;
let wire: Wire | undefined;
let db: ReturnType<typeof openDatabase> | undefined;

afterEach(async () => {
  wire?.close();
  wire = undefined;
  await hub?.close();
  hub = undefined;
  await link?.close();
  link = undefined;
  await hostd?.close();
  hostd = undefined;
  await host?.close();
  host = undefined;
  db?.close();
  db = undefined;
  await iso?.cleanup();
  iso = undefined;
});

class Wire {
  readonly frames: HubFrame[] = [];
  readonly #socket: WebSocket;
  readonly #waiters: (() => void)[] = [];

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on("message", (data: RawData) => {
      this.frames.push(JSON.parse(String(data)) as HubFrame);
      for (const wake of this.#waiters.splice(0)) wake();
    });
  }

  send(message: ClientMessage): void {
    this.#socket.send(JSON.stringify(message));
  }

  async until(done: (frames: HubFrame[]) => boolean): Promise<void> {
    while (!done(this.frames)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  async reply(id: number): Promise<ClientReply> {
    await this.until((frames) => frames.some((frame) => isReply(frame) && frame.id === id));
    return this.frames.find((frame) => isReply(frame) && frame.id === id) as ClientReply;
  }

  get events(): StoredEvent[] {
    return this.frames.flatMap((frame) => (frame.type === "event" ? [frame.event] : []));
  }

  close(): void {
    this.#socket.terminate();
  }
}

function isReply(frame: HubFrame): frame is ClientReply {
  return (
    frame.type === "ok" ||
    frame.type === "page" ||
    frame.type === "spawned" ||
    frame.type === "error"
  );
}

async function connect(url: string, token: string): Promise<Wire> {
  const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const connection = new Wire(socket);
  socket.send(JSON.stringify({ type: "hello", token }));
  return connection;
}

interface SshStart {
  argv: string[];
  pid: number;
}

function starts(record: string): SshStart[] {
  return readFileSync(record, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as SshStart);
}

describe("a host reached over ssh", () => {
  it("reopens the tunnel under a running session and keeps delivering its events", async () => {
    iso = useIsolation();
    const token = "remote-hostd-token";
    host = FakeHost.forIsolation(iso, {
      env: { ...iso.env, ...fakePiEnv(iso.dir) },
      stopGraceMs: 200,
    });
    const fakeHost = host;
    hostd = await HostdServer.listen({
      operations: (op, raw, ctx) => fakeHost.run(op, raw, ctx),
      protocolVersion: PROTOCOL_VERSION,
      hostdHash: FAKE_HOSTD_HASH,
      token,
    });
    const record = join(iso.dir, "ssh.jsonl");
    const lines: string[] = [];
    link = await connectSshHost({
      ssh: "desk",
      port: hostd.port,
      token,
      env: { ...iso.env, [FAKE_SSH_ENV.record]: record },
      log: (line) => lines.push(line),
      dialTimeoutMs: 1000,
      retryInitialMs: 100,
    });
    expect(link.connected).toBe(true);

    db = openDatabase(join(iso.dir, "hub.db"));
    const session = createSession(db, { host: "desk", harness: "pi", cwd: iso.home });
    const log = new EventLog(db);
    await link.request("relay.spawn", { sessionId: session.id, argv: piArgv(), cwd: iso.home })
      .result;
    hub = await createHubServer({
      db,
      log,
      host: link,
      registry: new HarnessRegistry(),
      hostName: "desk",
    });
    wire = await connect(hub.url, hub.token);
    wire.send({ type: "follow", id: 1, sessionId: session.id, after: 0 });
    expect(await wire.reply(1)).toMatchObject({ type: "ok" });

    wire.send({
      type: "command",
      id: 2,
      sessionId: session.id,
      command: { type: "prompt", text: "Hello world" },
    });
    expect(await wire.reply(2)).toMatchObject({ type: "ok" });
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "permission" && frame.event.id === "ui1",
      ),
    );

    const tunnelStart = starts(record)[0];
    expect(tunnelStart).toBeDefined();
    const offsetBeforeDrop = getSession(db, session.id)?.rawOffset ?? 0;
    expect(offsetBeforeDrop).toBeGreaterThan(0);

    let reconnected = false;
    const heard = new Promise<void>((resolve) => {
      link?.onReconnect(() => {
        reconnected = true;
        resolve();
      });
    });
    process.kill(tunnelStart?.pid as number, "SIGKILL");
    await heard;
    expect(reconnected).toBe(true);
    expect(starts(record)).toHaveLength(2);
    expect(lines.some((line) => line.includes("closed; reconnecting"))).toBe(true);
    expect(lines.some((line) => line.includes("reconnected"))).toBe(true);

    // The answer goes down the new connection, and the session keeps writing its transcript.
    wire.send({
      type: "command",
      id: 3,
      sessionId: session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    expect(await wire.reply(3)).toMatchObject({ type: "ok" });
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" &&
          frame.event.type === "permission-resolved" &&
          frame.event.decision === "Allow",
      ),
    );
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );
    expect(wire.events.some((event) => event.type === "message")).toBe(true);
  }, 30_000);
});
