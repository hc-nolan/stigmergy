import {
  mintSessionId,
  type RawChunk,
  type SessionId,
  type SessionInfo,
} from "@stigmergy-dev/protocol";
import {
  FAKE_PI_VERSION,
  FakeHost,
  fakePiEnv,
  HostdTestClient,
  type Isolation,
  isolate,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  initialTranslateState,
  PI_CAPABILITIES,
  piArgv,
  piHarness,
  type TranslatedEvent,
  type TranslateState,
  translate,
} from "../src/index.ts";

// The pairing that has to hold: the frames pi really writes, through the relay that really logs
// them, translated by the function in `src/`. A unit test can drift from the harness; this cannot.

let iso: Isolation;
let host: FakeHost;
let client: HostdTestClient;

afterEach(async () => {
  client?.close();
  await host?.close();
  await iso?.cleanup();
});

async function start(): Promise<SessionId> {
  iso = isolate();
  host = FakeHost.forIsolation(iso, { stopGraceMs: 200 });
  client = await HostdTestClient.open(host.connect());
  const sessionId = mintSessionId("test");
  await client.call("relay.spawn", {
    sessionId,
    argv: piArgv(),
    cwd: iso.home,
    env: fakePiEnv(iso.dir),
  });
  return sessionId;
}

/** Follow the log until `done` holds for what was read, then stop reading. */
async function readUntil(
  sessionId: SessionId,
  after: number,
  done: (chunks: RawChunk[]) => boolean,
): Promise<RawChunk[]> {
  const reading = client.request("relay.read", { sessionId, after, follow: true });
  const chunks: RawChunk[] = [];
  const timer = setTimeout(() => reading.cancel(), 10_000);
  let cancelled = false;
  for await (const chunk of reading.items) {
    chunks.push(chunk);
    if (!cancelled && done(chunks)) {
      cancelled = true;
      reading.cancel();
    }
  }
  clearTimeout(timer);
  await reading.result;
  return chunks;
}

function run(chunks: RawChunk[], state: TranslateState = initialTranslateState()) {
  const events: TranslatedEvent[] = [];
  const coalesced: string[] = [];
  let current = state;
  for (const chunk of chunks) {
    const translation = translate(current, chunk);
    events.push(...translation.events);
    if (translation.coalesce !== undefined) coalesced.push(...translation.coalesce);
    current = translation.state;
  }
  return { events: events.map((item) => item.event), coalesced, state: current };
}

const frame = (chunk: RawChunk): string => ("data" in chunk.record ? chunk.record.data : "");

describe("the frames the fake pi writes", () => {
  it("translates a whole turn, including the dialog it waits on", async () => {
    const sessionId = await start();
    const prompt = JSON.stringify({ id: "1", type: "prompt", message: "Hello world" });
    await client.call("relay.input", { sessionId, frame: prompt });

    // Until the agent is blocked on its dialog: a message and a tool call have gone by.
    const first = await readUntil(sessionId, 0, (chunks) =>
      chunks.some((chunk) => frame(chunk).includes("extension_ui_request")),
    );
    const opening = run(first);
    expect(opening.events).toContainEqual({
      type: "message",
      id: expect.stringMatching(/^u\d+$/),
      role: "user",
      text: "Hello world",
    });
    const assistant = opening.events.find(
      (event) => event.type === "message" && event.role === "assistant",
    );
    expect(assistant).toMatchObject({ type: "message", role: "assistant", text: "Hello world" });

    // The message the fake wrote is the one whose deltas go with it: without this, a translator that
    // minted a fresh id per record would still pass every other assertion here.
    const deltaIds = new Set(
      opening.events.filter((event) => event.type === "delta").map((event) => event.messageId),
    );
    expect(deltaIds.size).toBe(1);
    expect([...deltaIds]).toEqual([opening.coalesced[0]]);
    expect(opening.coalesced).toEqual([assistant?.type === "message" ? assistant.id : undefined]);
    expect(opening.events).toContainEqual(
      expect.objectContaining({ type: "tool", name: "bash", status: "running" }),
    );
    expect(opening.events).toContainEqual(
      expect.objectContaining({
        type: "permission",
        id: "ui1",
        kind: "select",
        title: "Allow dangerous command?",
        options: [
          { value: "Allow", label: "Allow" },
          { value: "Block", label: "Block" },
        ],
      }),
    );

    // Answer it the way a console would, and let the turn finish.
    const answer = JSON.stringify({ type: "extension_ui_response", id: "ui1", value: "Allow" });
    await client.call("relay.input", { sessionId, frame: answer });
    const rest = await readUntil(sessionId, first.at(-1)?.next ?? 0, (chunks) =>
      chunks.some((chunk) => frame(chunk).includes("agent_settled")),
    );

    const closing = run(rest, opening.state);
    expect(closing.events).toContainEqual({
      type: "permission-resolved",
      id: "ui1",
      decision: "Allow",
    });
    expect(closing.events).toContainEqual(
      expect.objectContaining({ type: "tool", name: "bash", status: "ok", result: "a.txt" }),
    );
    expect(closing.events.at(-1)).toEqual({ type: "status", status: "idle" });
    // Every delta the log holds was coalesced into the message that replaced it.
    expect(closing.events.some((event) => event.type === "delta")).toBe(false);
  }, 20_000);
});

describe("the frames the harness writes", () => {
  it("turns a command into the frame pi accepts, and reads it back out of the log", async () => {
    iso = isolate();
    host = FakeHost.forIsolation(iso, { stopGraceMs: 200 });
    client = await HostdTestClient.open(host.connect());
    // `inventory` probes the fake the way the hub probes a host: `probe` in, a version out.
    const inventory = await client.call("inventory", { harnesses: { pi: piHarness.probe } });
    expect(piHarness.detect(inventory)).toEqual({ installed: true, version: FAKE_PI_VERSION });

    const sessionId = mintSessionId("test");
    const spec = piHarness.spawn({ sessionId, cwd: iso.home }, { inventory, memory: { text: "" } });
    await client.call("relay.spawn", { sessionId, ...spec });
    const session: SessionInfo = {
      id: sessionId,
      host: "test",
      harness: "pi",
      capabilities: [...PI_CAPABILITIES],
      cwd: iso.home,
      title: "a session",
      createdAt: 1,
      status: "starting",
      busy: false,
    };

    // A prompt as the harness writes it, down the relay the way the hub sends it.
    const prompt = piHarness.command({ type: "prompt", text: "Hello world" }, session);
    if (!Array.isArray(prompt)) throw new Error("pi has no frame for a prompt");
    for (const { frame: written } of prompt) {
      await client.call("relay.input", { sessionId, frame: JSON.stringify(written) });
    }

    const first = await readUntil(sessionId, 0, (chunks) =>
      chunks.some((chunk) => frame(chunk).includes("extension_ui_request")),
    );
    const opening = run(first);
    expect(opening.events).toContainEqual({
      type: "message",
      id: expect.stringMatching(/^u\d+$/),
      role: "user",
      text: "Hello world",
    });
    expect(opening.events).toContainEqual(
      expect.objectContaining({ type: "permission", id: "ui1", kind: "select" }),
    );

    // The verdict, as the harness writes it: pi takes it and the turn settles.
    const verdict = piHarness.command({ type: "permission", id: "ui1", value: "Allow" }, session);
    if (!Array.isArray(verdict)) throw new Error("pi has no frame for a permission answer");
    for (const { frame: written } of verdict) {
      await client.call("relay.input", { sessionId, frame: JSON.stringify(written) });
    }
    const rest = await readUntil(sessionId, first.at(-1)?.next ?? 0, (chunks) =>
      chunks.some((chunk) => frame(chunk).includes("agent_settled")),
    );

    const closing = run(rest, opening.state);
    expect(closing.events).toContainEqual({
      type: "permission-resolved",
      id: "ui1",
      decision: "Allow",
    });
    expect(closing.events.at(-1)).toEqual({ type: "status", status: "idle" });
  }, 20_000);
});
