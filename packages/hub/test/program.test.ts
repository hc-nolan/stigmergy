import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piArgv } from "@stigmergy-dev/harness-pi";
import type {
  ClientMessage,
  ClientReply,
  HubFrame,
  SessionId,
  StoredEvent,
} from "@stigmergy-dev/protocol";
import {
  FakeHost,
  fakePiEnv,
  HostdClient,
  type Isolation,
  useIsolation,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type RawData, WebSocket } from "ws";
import { type StartedHub, startHub } from "../src/program.ts";

// The program's core path (ADR 0026): the hub program starts, a client spawns a session through the
// harness's own `spawn`, one turn reaches a permission card, and answering it settles the session.
// Nothing here is a stub except the host and the agent: the hostd is the in-process fake, the `pi`
// the relay runs is the fake first on `PATH`, and everything between them — the program, the server,
// the driver, the relay's raw log, the translator — is the real code.
//
// What this cannot cover is ADR 0026's own exit check, which is a real `pi` run. Never drive a real
// agent in a test: that one is the operator's, and this asserts everything up to it.

let iso: Isolation | undefined;
let host: FakeHost | undefined;
let hostd: HostdClient | undefined;
let started: StartedHub | undefined;
const wires: Wire[] = [];

afterEach(async () => {
  for (const wire of wires.splice(0)) wire.close();
  await started?.close();
  started = undefined;
  hostd?.close();
  hostd = undefined;
  await host?.close();
  host = undefined;
  await iso?.cleanup();
  iso = undefined;
});

/** A client of the hub's own protocol (ADR 0010): text frames out, replies and events back. */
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

  /** Resolve once the frames so far satisfy `done`. */
  async until(done: (frames: HubFrame[]) => boolean): Promise<void> {
    while (!done(this.frames)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** The one reply to `id`, waiting for it if it has not arrived yet. */
  async reply(id: number): Promise<ClientReply> {
    await this.until((frames) => frames.some((frame) => isReply(frame) && frame.id === id));
    return this.frames.find((frame) => isReply(frame) && frame.id === id) as ClientReply;
  }

  /** The followed session's events, in the order this client saw them arrive. */
  get events(): StoredEvent[] {
    return this.frames.flatMap((frame) => (frame.type === "event" ? [frame.event] : []));
  }

  close(): void {
    this.#socket.terminate();
  }
}

/** A reply carries the id of the request it answers; a frame does not. */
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
  const wire = new Wire(socket);
  wires.push(wire);
  socket.send(JSON.stringify({ type: "hello", token }));
  return wire;
}

/** A build with one page, as `pnpm build:web` leaves behind — enough to serve, nothing to run. */
function writeWebBuild(dir: string): string {
  const root = join(dir, "build");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "200.html"), "<!doctype html><title>the app</title>\n");
  return root;
}

describe("the hub program", () => {
  it("spawns a session, drives a turn and answers the card", async () => {
    iso = useIsolation();
    // Where the fake pi writes the argv it was started with, so the test reads what actually ran.
    const record = join(iso.dir, "pi.json");
    host = FakeHost.forIsolation(iso, {
      env: { ...iso.env, ...fakePiEnv(iso.dir, { record }) },
      stopGraceMs: 200,
    });
    hostd = await HostdClient.open(host.connect());
    started = await startHub(
      {
        bind: "127.0.0.1",
        port: 0,
        webRoot: writeWebBuild(iso.dir),
        host: "box",
        dataDir: join(iso.dir, "data"),
      },
      hostd,
    );

    // The page, and the token from the loopback-only `/token` — the one way in the client has.
    const page = await fetch(`${started.hub.url}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("the app");
    const token = (await (await fetch(`${started.hub.url}/token`)).text()).trim();
    expect(token).toBe(started.hub.token);

    const wire = await connect(started.hub.url, token);
    // What may be spawned comes with the hello, from hostd's inventory of this machine.
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));
    const harnesses = wire.frames.flatMap((frame) =>
      frame.type === "harnesses" ? frame.items : [],
    );
    expect(harnesses.find((item) => item.name === "pi")).toMatchObject({
      installed: true,
      version: "0.0.0-fake",
      capabilities: expect.arrayContaining(["permissions"]),
    });

    // A session, spawned through the harness's own `spawn` and the hub's id: the new half of ADR
    // 0026 §2.
    wire.send({ type: "spawn", id: 1, harness: "pi", cwd: iso.home });
    const spawned = await wire.reply(1);
    expect(spawned).toMatchObject({ type: "spawned" });
    const sessionId = (spawned as { sessionId: SessionId }).sessionId;
    expect(sessionId.startsWith("box:")).toBe(true);

    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    expect(await wire.reply(2)).toMatchObject({ type: "ok" });

    // One turn. The prompt is `ok` when the hub has written it to the agent, not when the agent has
    // done anything with it (ADR 0010), so the transcript is what says the turn ran.
    wire.send({
      type: "command",
      id: 3,
      sessionId,
      command: { type: "prompt", text: "Hello world" },
    });
    expect(await wire.reply(3)).toMatchObject({ type: "ok" });
    // One turn: the operator's message, the agent's reply, and the card the turn stops on.
    await wire.until(() => wire.events.some((event) => event.type === "permission"));
    expect(wire.events.flatMap((event) => (event.type === "message" ? [event.role] : []))).toEqual([
      "user",
      "assistant",
    ]);

    // The card is answered, and the session goes idle: the fake pi ends the tool call and settles
    // when it hears the verdict.
    wire.send({
      type: "command",
      id: 4,
      sessionId,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    expect(await wire.reply(4)).toMatchObject({ type: "ok" });
    await wire.until(() =>
      wire.events.some(
        (event) => event.type === "permission-resolved" && event.decision === "Allow",
      ),
    );
    await wire.until(() =>
      wire.events.some((event) => event.type === "status" && event.status === "idle"),
    );

    // What the relay was asked to run, as the agent itself saw it: `--no-session` is what keeps a
    // real pi's frames on the relay's stdio, and only this slice added it.
    const ran = JSON.parse(readFileSync(record, "utf8")) as { argv: string[] };
    expect(ran.argv).toEqual(piArgv().slice(1));
    expect(ran.argv).toContain("--no-session");
  }, 30_000);
});
