import { readFileSync } from "node:fs";
import {
  chunkBytes,
  contentHash,
  isRawExit,
  MAX_CHUNK_BYTES,
  MAX_RECORD_BYTES,
  mintSessionId,
  type RawChunk,
  type RawRecord,
  type SessionId,
} from "@stigmergy-dev/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  FakeHost,
  fakeClaudeCompanion,
  fakePiEnv,
  HostdTestClient,
  type Isolation,
  isolate,
  type Script,
} from "../src/index.ts";

let iso: Isolation;
let host: FakeHost;

afterEach(async () => {
  await host?.close();
  await iso?.cleanup();
});

async function start(): Promise<HostdTestClient> {
  iso = isolate();
  host = FakeHost.forIsolation(iso, { stopGraceMs: 200 });
  return HostdTestClient.open(host.connect());
}

async function spawnPi(client: HostdTestClient, script?: Script): Promise<SessionId> {
  const sessionId = mintSessionId("test");
  await client.call("relay.spawn", {
    sessionId,
    argv: ["pi", "--mode", "rpc"],
    cwd: iso.home,
    env: fakePiEnv(iso.dir, script ? { script } : {}),
  });
  return sessionId;
}

/** Follow the log from `after` until `done` holds for the records read so far. */
async function readUntil(
  client: HostdTestClient,
  sessionId: SessionId,
  done: (chunks: RawChunk[]) => boolean,
  after = 0,
): Promise<RawChunk[]> {
  const reading = client.request("relay.read", { sessionId, after, follow: true });
  const chunks: RawChunk[] = [];
  const timer = setTimeout(() => reading.cancel(), 5000);
  let cancelled = false;
  for await (const chunk of reading.items) {
    chunks.push(chunk);
    if (!cancelled && done(chunks)) {
      // Records written meanwhile still arrive before the result; `next` follows the last.
      cancelled = true;
      reading.cancel();
    }
  }
  clearTimeout(timer);
  const { next } = await reading.result;
  expect(next).toBe(chunks.at(-1)?.next ?? after);
  if (!done(chunks)) throw new Error(`gave up; read ${JSON.stringify(chunks)}`);
  return chunks;
}

const frames = (chunks: RawChunk[], dir: "in" | "out" | "err") =>
  chunks
    .map((chunk) => chunk.record)
    .filter(
      (record): record is Extract<RawRecord, { dir: unknown }> =>
        "dir" in record && record.dir === dir,
    );

const hasOut = (type: string) => (chunks: RawChunk[]) =>
  frames(chunks, "out").some((record) => record.data.includes(`"type":"${type}"`));

/** Join the parts of each frame of `dir`, decoding base64 parts to bytes first. */
function joined(chunks: RawChunk[], dir: "in" | "out" | "err"): Buffer[] {
  const whole: Buffer[] = [];
  let parts: Buffer[] = [];
  for (const record of frames(chunks, dir)) {
    parts.push(Buffer.from(record.data, record.encoding === "base64" ? "base64" : "utf8"));
    if (!record.more) {
      whole.push(Buffer.concat(parts));
      parts = [];
    }
  }
  return whole;
}

describe("the fake relay's raw log", () => {
  it("logs input before the agent's answer, with contiguous offsets matching the file", async () => {
    const client = await start();
    const sessionId = await spawnPi(client);
    const frame = JSON.stringify({ id: "1", type: "get_state" });
    const { offset } = await client.call("relay.input", { sessionId, frame });
    expect(offset).toBe(0);

    const chunks = await readUntil(client, sessionId, hasOut("response"));
    expect(chunks[0]?.record).toMatchObject({ dir: "in", data: frame });
    expect(chunks[1]?.record).toMatchObject({ dir: "out" });
    chunks.forEach((chunk, index) => {
      expect(chunk.offset).toBe(index === 0 ? 0 : chunks[index - 1]?.next);
    });
    const file = readFileSync(host.logPath(sessionId));
    for (const chunk of chunks) {
      expect(JSON.parse(file.subarray(chunk.offset, chunk.next).toString("utf8"))).toEqual(
        chunk.record,
      );
    }
  });

  it("logs an unlogged frame as its length, and still hands the agent its bytes", async () => {
    const client = await start();
    const sessionId = await spawnPi(client, {
      rules: [
        {
          match: { type: "echo" },
          steps: [{ emit: { type: "echoed", text: "$input.text" } }],
        },
      ],
    });
    const frame = JSON.stringify({ type: "echo", text: "hunter2" });
    await client.call("relay.input", { sessionId, frame, unlogged: true });

    const chunks = await readUntil(client, sessionId, hasOut("echoed"));
    expect(frames(chunks, "in")).toEqual([
      { ts: expect.any(Number), dir: "in", data: "", unlogged: true, bytes: frame.length },
    ]);
    expect(JSON.parse(joined(chunks, "out")[0]?.toString() ?? "").text).toBe("hunter2");
  });

  it("serves the same records every time it is read from the start", async () => {
    const client = await start();
    const sessionId = await spawnPi(client);
    await client.call("relay.input", {
      sessionId,
      frame: '{"id":"1","type":"prompt","message":"hi"}',
    });
    await readUntil(client, sessionId, hasOut("extension_ui_request"));
    const once = await client.collect("relay.read", { sessionId, after: 0 });
    const twice = await client.collect("relay.read", { sessionId, after: 0 });
    expect(twice).toEqual(once);
    expect(once.result.next).toBe(readFileSync(host.logPath(sessionId)).length);
  });

  it("splits a long frame into parts marked more, and they join back exactly", async () => {
    const client = await start();
    // Control characters are what JSON escapes most (six bytes each), so this is the frame
    // most likely to push a message over its limit.
    const long = "\u0001é".repeat(MAX_RECORD_BYTES);
    const sessionId = await spawnPi(client, {
      rules: [{ match: { type: "big" }, steps: [{ emit: { type: "big", data: long } }] }],
    });
    await client.call("relay.input", { sessionId, frame: '{"type":"big"}' });
    const chunks = await readUntil(client, sessionId, (c) => frames(c, "out").some((r) => !r.more));
    const parts = frames(chunks, "out");
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts)
      expect(Buffer.byteLength(part.data)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    expect(parts.slice(0, -1).every((part) => part.more)).toBe(true);
    expect(JSON.parse(joined(chunks, "out")[0]?.toString("utf8") ?? "")).toEqual({
      type: "big",
      data: long,
    });
  });

  it("takes input in parts, logs each part, and writes the joined frame to the agent", async () => {
    const client = await start();
    const sessionId = await spawnPi(client, {
      rules: [
        {
          match: { type: "echo" },
          steps: [{ emit: { type: "echoed", text: "$input.text" } }],
        },
      ],
    });
    const frame = JSON.stringify({ type: "echo", text: "a".repeat(MAX_RECORD_BYTES + 10) });
    const bytes = Buffer.from(frame);
    // As many bytes as fit in one base64 part.
    const cut = (MAX_RECORD_BYTES / 4) * 3;
    const first = bytes.subarray(0, cut).toString("base64");
    // Parts of one frame share an encoding.
    await expect(
      (async () => {
        await client.call("relay.input", {
          sessionId,
          frame: first,
          encoding: "base64",
          more: true,
        });
        await client.call("relay.input", { sessionId, frame: "x" });
      })(),
    ).rejects.toMatchObject({ code: "bad-params" });
    await client.call("relay.input", {
      sessionId,
      frame: bytes.subarray(cut).toString("base64"),
      encoding: "base64",
    });

    const chunks = await readUntil(client, sessionId, hasOut("echoed"));
    expect(frames(chunks, "in").map((r) => Boolean(r.more))).toEqual([true, false]);
    expect(joined(chunks, "in")[0]?.toString()).toBe(frame);
    expect(JSON.parse(joined(chunks, "out")[0]?.toString() ?? "").text).toHaveLength(
      MAX_RECORD_BYTES + 10,
    );
  });

  it("refuses an input part over MAX_RECORD_BYTES", async () => {
    const client = await start();
    const sessionId = await spawnPi(client);
    await expect(
      client.call("relay.input", { sessionId, frame: "é".repeat(MAX_RECORD_BYTES / 2 + 1) }),
    ).rejects.toMatchObject({ code: "too-large" });
  });

  it("makes one record of a line written in pieces, base64 for bytes that aren't UTF-8", async () => {
    const client = await start();
    const notUtf8 = Buffer.from([0xff, 0xfe, 0x41]).toString("base64");
    const sessionId = await spawnPi(client, {
      rules: [
        {
          match: { type: "go" },
          steps: [
            { stdout: '{"type":"pie' },
            { delayMs: 30 },
            { stdout: 'ces"}\n' },
            { stdout: notUtf8, encoding: "base64" },
            { stdout: "\n" },
            { stderr: "warning: careful\n" },
            { emit: { type: "done" } },
          ],
        },
      ],
    });
    await client.call("relay.input", { sessionId, frame: '{"type":"go"}' });
    const chunks = await readUntil(client, sessionId, hasOut("done"));
    const out = frames(chunks, "out");
    expect(out[0]).toMatchObject({ data: '{"type":"pieces"}' });
    expect(out[0]).not.toHaveProperty("encoding");
    expect(out[1]).toMatchObject({ data: notUtf8, encoding: "base64" });
    expect(frames(chunks, "err")[0]).toMatchObject({ data: "warning: careful" });
  });

  it("appends an exit record when the agent ends, and refuses input after it", async () => {
    const client = await start();
    const sessionId = await spawnPi(client, {
      rules: [{ match: { type: "die" }, steps: [{ emit: { type: "bye" } }, { exit: 3 }] }],
    });
    await client.call("relay.input", { sessionId, frame: '{"type":"die"}' });
    const chunks = await readUntil(client, sessionId, (c) =>
      c.some((chunk) => isRawExit(chunk.record)),
    );
    expect(chunks.at(-1)?.record).toMatchObject({ exit: { code: 3, signal: null } });
    expect(hasOut("bye")(chunks)).toBe(true);
    const info = host.relay(sessionId)?.info();
    expect(info).toMatchObject({ sessionId, exit: { code: 3, signal: null } });
    expect(info).not.toHaveProperty("agentPid");
    expect(await client.call("relay.list", {})).toEqual([]);
    await expect(client.call("relay.input", { sessionId, frame: "{}" })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("stops an agent, escalating to SIGKILL when it ignores SIGTERM", async () => {
    const client = await start();
    const polite = await spawnPi(client);
    expect(await client.call("relay.stop", { sessionId: polite })).toEqual({ stopped: true });
    expect(await client.call("relay.stop", { sessionId: polite })).toEqual({ stopped: false });

    const stubborn = await spawnPi(client, {
      start: [{ ignoreSigterm: true }, { emit: { type: "ready" } }],
    });
    // Only once it has said so: a SIGTERM before the handler is in place just kills it.
    await readUntil(client, stubborn, hasOut("ready"));
    expect(await client.call("relay.stop", { sessionId: stubborn })).toEqual({ stopped: true });
    const { items } = await client.collect("relay.read", { sessionId: stubborn, after: 0 });
    expect(items.at(-1)?.record).toMatchObject({ exit: { signal: "SIGKILL" } });
  });

  it("outlives the hub's connection: a new one resumes from where the last stopped", async () => {
    const client = await start();
    const sessionId = await spawnPi(client);
    await client.call("relay.input", {
      sessionId,
      frame: '{"id":"1","type":"prompt","message":"hi"}',
    });
    const before = await readUntil(client, sessionId, hasOut("extension_ui_request"));
    const rawOffset = before.at(-1)?.next ?? 0;
    client.close();

    const again = await HostdTestClient.open(host.connect());
    const [info] = await again.call("relay.list", {});
    expect(info).toMatchObject({ sessionId, rawBytes: rawOffset });
    expect(info?.agentPid).toBeGreaterThan(0);
    await again.call("relay.input", {
      sessionId,
      frame: '{"type":"extension_ui_response","id":"ui1"}',
    });
    const after = await readUntil(again, sessionId, hasOut("agent_settled"), rawOffset);
    expect(after[0]?.offset).toBe(rawOffset);
    expect(after[0]?.record).toMatchObject({ dir: "in" });
  });

  it("refuses an offset that is not the start of a record", async () => {
    const client = await start();
    const sessionId = await spawnPi(client);
    await client.call("relay.input", { sessionId, frame: '{"id":"1","type":"get_state"}' });
    const [first] = await readUntil(client, sessionId, hasOut("response"));
    await expect(
      client.call("relay.read", { sessionId, after: (first?.next ?? 2) - 1 }),
    ).rejects.toMatchObject({ code: "bad-params" });
  });

  it("refuses a second relay for one session, and a command that doesn't exist", async () => {
    const client = await start();
    const sessionId = await spawnPi(client);
    await expect(
      client.call("relay.spawn", { sessionId, argv: ["pi"], cwd: iso.home }),
    ).rejects.toMatchObject({ code: "bad-params" });
    const missing = mintSessionId("test");
    await expect(
      client.call("relay.spawn", { sessionId: missing, argv: ["no-such-agent"], cwd: iso.home }),
    ).rejects.toMatchObject({ code: "not-found" });
    // Nothing ran, so the id is free again.
    await client.call("relay.spawn", { sessionId: missing, argv: ["pi"], cwd: iso.home });
  });

  it("runs an installed companion under node, with argv as its arguments", async () => {
    const client = await start();
    const bundle = fakeClaudeCompanion();
    const hash = await contentHash(bundle);
    const chunks = chunkBytes(bundle, MAX_CHUNK_BYTES);
    for (const [index, chunk] of chunks.entries()) {
      await client.call("companion.install", {
        name: "claude",
        hash,
        index,
        last: index === chunks.length - 1,
        chunk: Buffer.from(chunk).toString("base64"),
        encoding: "base64",
      });
    }
    const sessionId = mintSessionId("test");
    await client.call("relay.spawn", {
      sessionId,
      argv: ["--mode", "plan"],
      cwd: iso.home,
      companion: { name: "claude", hash },
    });
    await client.call("relay.input", { sessionId, frame: '{"type":"prompt","content":"hi"}' });
    const read = await readUntil(client, sessionId, hasOut("agent_settled"));
    expect(frames(read, "out").some((r) => r.data.includes('"permissionMode":"plan"'))).toBe(true);

    await expect(
      client.call("relay.spawn", {
        sessionId: mintSessionId("test"),
        argv: [],
        cwd: iso.home,
        companion: { name: "claude", hash: `sha384-${"1".repeat(96)}` },
      }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("refuses a companion name or hash that could leave the companions directory", async () => {
    const client = await start();
    const hash = await contentHash(new Uint8Array([1]));
    for (const companion of [
      { name: "../../evil", hash },
      { name: "a/b", hash },
      { name: "claude", hash: "../../../evil" },
      { name: "claude", hash: `sha256-${"0".repeat(64)}` },
    ]) {
      await expect(
        client.call("relay.spawn", {
          sessionId: mintSessionId("test"),
          argv: [],
          cwd: iso.home,
          companion: companion as never,
        }),
      ).rejects.toMatchObject({ code: "bad-params" });
      await expect(
        client.call("companion.install", {
          ...(companion as { name: string; hash: never }),
          index: 0,
          last: true,
          chunk: "AQ==",
          encoding: "base64",
        }),
      ).rejects.toMatchObject({ code: "bad-params" });
    }
  });
});
