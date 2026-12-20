import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import {
  type ContentHash,
  isRawExit,
  MAX_RECORD_BYTES,
  mintSessionId,
  type RawChunk,
  type SessionId,
} from "@stigmergy-dev/protocol";
import { fakePiEnv, type Isolation, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  isAlive,
  listDescriptors,
  RawLog,
  RelayClient,
  type RelayPaths,
  readDescriptor,
  relayPaths,
} from "../src/index.ts";

// The real relay as a process, spawned the way hostd spawns it, in an isolation, driving the fake
// pi. Nothing here reaches into the relay's objects: what is exercised is what a session gets.

const MAIN = resolve(import.meta.dirname, "..", "src", "main.ts");
const HOSTD_HASH = `sha384-${"0".repeat(96)}` as ContentHash;

interface Running {
  sessionId: SessionId;
  child: ChildProcess;
  paths: RelayPaths;
  stderr: string;
}

const running: Running[] = [];
let isolation: Isolation;

afterEach(async () => {
  for (const relay of running.splice(0)) relay.child.kill("SIGKILL");
  await isolation?.cleanup();
});

function start(
  env: Record<string, string> = {},
  agentArgv: string[] = ["pi"],
  protocolVersion?: number,
): Running {
  const sessionId = mintSessionId("test");
  return startAt(sessionId, relayPaths(sessionId, isolation.env), env, agentArgv, protocolVersion);
}

function startAt(
  sessionId: SessionId,
  paths: RelayPaths,
  env: Record<string, string>,
  agentArgv: string[] = ["pi"],
  protocolVersion?: number,
): Running {
  const child = spawn(
    process.execPath,
    [
      MAIN,
      "--relay",
      "--id",
      sessionId,
      "--hostd",
      HOSTD_HASH,
      "--cwd",
      isolation.dir,
      ...(protocolVersion === undefined ? [] : ["--protocol", String(protocolVersion)]),
      "--",
      ...agentArgv,
    ],
    { cwd: isolation.dir, env: { ...isolation.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const relay: Running = { sessionId, child, paths, stderr: "" };
  child.stderr?.on("data", (chunk: Buffer) => {
    relay.stderr += chunk.toString("utf8");
  });
  running.push(relay);
  return relay;
}

async function waitFor<T>(
  probe: () => T | undefined | false,
  what: string,
  ms = 5000,
  onTimeout?: () => string,
): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}${onTimeout?.() ?? ""}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((done) => child.once("exit", (code) => done(code)));
}

/** Attach the way hostd does: once the descriptor exists, which means the socket is listening. */
async function attach(relay: Running, versions?: number[]): Promise<RelayClient> {
  await waitFor(
    () => existsSync(relay.paths.socket) && existsSync(relay.paths.descriptor),
    "a descriptor",
    3000,
    () => `\nrelay stderr:\n${relay.stderr}\nexit=${relay.child.exitCode}`,
  );
  return versions === undefined
    ? RelayClient.connect(relay.paths.socket)
    : RelayClient.connect(relay.paths.socket, versions);
}

interface Collected {
  chunks: RawChunk[];
  done: Promise<number>;
  stop: () => void;
}

function collect(
  client: RelayClient,
  options: { after?: number; follow?: boolean; until?: (chunks: RawChunk[]) => boolean },
): Collected {
  const chunks: RawChunk[] = [];
  const controller = new AbortController();
  const done = client.read(
    options.after ?? 0,
    options.follow ?? false,
    controller.signal,
    (chunk) => {
      chunks.push(chunk);
      if (options.until?.(chunks)) controller.abort();
    },
  );
  return { chunks, done, stop: () => controller.abort() };
}

function outRecords(chunks: RawChunk[]): { data: string; more?: true }[] {
  return chunks.flatMap((chunk) =>
    "dir" in chunk.record && chunk.record.dir === "out" ? [chunk.record] : [],
  );
}

function outs(chunks: RawChunk[]): string[] {
  return outRecords(chunks).map((record) => record.data);
}

/** Speak the handshake by hand, for the answers the client refuses to produce. */
async function rawHello(socketPath: string, versions: number[]): Promise<unknown> {
  const socket = connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const line = await new Promise<string>((resolve, reject) => {
    let pending = "";
    socket.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const newline = pending.indexOf("\n");
      if (newline >= 0) resolve(pending.slice(0, newline));
    });
    socket.once("error", reject);
    socket.write(`${JSON.stringify({ type: "hello", versions })}\n`);
  });
  socket.destroy();
  return JSON.parse(line);
}

/** Read a finished log the way a reindex would, without a relay to serve it. */
function readLog(paths: RelayPaths): RawChunk[] {
  const chunks: RawChunk[] = [];
  const log = RawLog.open(paths.rawLog);
  log.serve(0, (chunk) => chunks.push(chunk));
  log.close();
  return chunks;
}

describe("the relay", () => {
  it("writes its descriptor only once it is listening", async () => {
    isolation = useIsolation();
    const relay = start();
    const descriptor = await waitFor(
      () => readDescriptor(relay.paths.descriptor, relay.paths.dir),
      "a descriptor",
      3000,
      () => `\nrelay stderr:\n${relay.stderr}\nexit=${relay.child.exitCode} pid=${relay.child.pid}`,
    );
    expect(descriptor).toEqual({
      sessionId: relay.sessionId,
      pid: relay.child.pid,
      agentPid: expect.any(Number),
      socket: relay.paths.socket,
      protocolVersion: expect.any(Number),
      hostdHash: HOSTD_HASH,
      startedAt: expect.any(Number),
    });
    const client = await RelayClient.connect(relay.paths.socket);
    expect(client.protocolVersion).toBe(descriptor.protocolVersion);
    const info = await client.info();
    expect(info.sessionId).toBe(relay.sessionId);
    expect(info.agentPid).toBeGreaterThan(0);
    expect(listDescriptors(relay.paths.dir).map((entry) => entry.sessionId)).toEqual([
      relay.sessionId,
    ]);
    client.close();
  });

  it("logs input before the agent sees it, and serves the log by offset", async () => {
    isolation = useIsolation();
    const relay = start();
    const client = await attach(relay);
    const frame = '{"id":"1","type":"prompt","message":"hi"}';
    expect(await client.input(frame)).toBe(0);

    const read = collect(client, {
      follow: true,
      until: (chunks) => outs(chunks).some((line) => line.includes("Hello world")),
    });
    const next = await read.done;
    const { chunks } = read;
    expect(chunks[0]?.record).toMatchObject({ dir: "in", data: frame });
    // Every record starts where the one before it ended, and `next` is where to resume.
    chunks.forEach((chunk, index) => {
      if (index > 0) expect(chunk.offset).toBe(chunks[index - 1]?.next);
      expect(chunk.next).toBeGreaterThan(chunk.offset);
    });
    expect(next).toBe(chunks.at(-1)?.next);

    // Resuming from the end serves nothing, rather than repeating the turn.
    const rest = collect(client, { after: next });
    expect(await rest.done).toBe(next);
    expect(rest.chunks).toEqual([]);
    client.close();
  });

  it("splits a frame longer than MAX_RECORD_BYTES into parts marked more", async () => {
    isolation = useIsolation();
    // Control characters are what JSON escapes most, so this is the frame likeliest to reach the
    // limit: the fake emits it on `{"type":"big"}`.
    const long = "\u0001é".repeat(MAX_RECORD_BYTES);
    const relay = start(
      fakePiEnv(isolation.dir, {
        script: {
          rules: [{ match: { type: "big" }, steps: [{ emit: { type: "big", data: long } }] }],
        },
      }),
    );
    const client = await attach(relay);
    await client.input('{"type":"big"}');
    const read = collect(client, {
      follow: true,
      until: (chunks) => {
        const records = outRecords(chunks);
        return records.length > 2 && records.some((record) => record.more !== true);
      },
    });
    await read.done;
    const parts = outRecords(read.chunks);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.slice(0, -1).every((part) => part.more === true)).toBe(true);
    for (const part of parts)
      expect(Buffer.byteLength(part.data)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    // Joined again, the parts are the frame the agent wrote.
    expect(JSON.parse(parts.map((part) => part.data).join(""))).toEqual({
      type: "big",
      data: long,
    });
    client.close();
  });

  it("refuses an offset that is not the start of a record", async () => {
    isolation = useIsolation();
    const relay = start();
    const client = await attach(relay);
    await client.input('{"id":"1","type":"prompt","message":"hi"}');
    await expect(
      client.read(1, false, new AbortController().signal, () => {}),
    ).rejects.toMatchObject({ code: "bad-params" });
    client.close();
  });

  it("appends the exit record last, then removes its socket and descriptor", async () => {
    isolation = useIsolation();
    const relay = start();
    const client = await attach(relay);
    expect(await client.stop()).toBe(true);
    expect(await exited(relay.child)).toBe(0);
    client.close();

    // The log outlives the relay: it is what a reindex reads.
    const records = readLog(relay.paths);
    const last = records.at(-1)?.record;
    expect(last !== undefined && isRawExit(last)).toBe(true);
    expect(existsSync(relay.paths.socket)).toBe(false);
    expect(existsSync(relay.paths.descriptor)).toBe(false);
  });

  it("ignores SIGTERM while the agent lives", async () => {
    isolation = useIsolation();
    const relay = start();
    const client = await attach(relay);
    const { agentPid } = await client.info();
    relay.child.kill("SIGTERM");
    await sleep(200);
    expect(relay.child.exitCode).toBeNull();
    expect(isAlive(agentPid ?? 0)).toBe(true);
    expect(relay.stderr).toContain("ignoring SIGTERM");

    await client.stop();
    expect(await exited(relay.child)).toBe(0);
    client.close();
  });

  it("reaps a relay nobody is attached to, and never one that is attached", async () => {
    isolation = useIsolation();
    const relay = start({ STIGMERGY_RELAY_REAP_MS: "400" });
    const client = await attach(relay);
    await sleep(900);
    // Attached: the reap cleans up an orphan, it is not a policy about parked sessions.
    expect(relay.child.exitCode).toBeNull();
    client.close();

    expect(await exited(relay.child)).toBe(0);
    expect(existsSync(relay.paths.descriptor)).toBe(false);
    const last = readLog(relay.paths).at(-1)?.record;
    expect(last !== undefined && isRawExit(last)).toBe(true);
  });

  it("resumes an opened log from an offset its relay recorded", async () => {
    isolation = useIsolation();
    const relay = start();
    const client = await attach(relay);
    await client.input('{"id":"1","type":"prompt","message":"hi"}');
    const read = collect(client, {
      follow: true,
      until: (chunks) => outs(chunks).some((line) => line.includes("Hello world")),
    });
    await read.done;
    client.close();

    // The boundaries lived in the relay's memory. Opening the finished log rebuilds them from the
    // file, so the offset the hub stored is still a place to resume from.
    const second = read.chunks[1]?.offset ?? 0;
    expect(second).toBeGreaterThan(0);
    const chunks: RawChunk[] = [];
    const log = RawLog.open(relay.paths.rawLog);
    log.serve(second, (chunk) => chunks.push(chunk));
    // An offset that is not a boundary is still refused, even on a log nobody is appending to.
    expect(() => log.serve(second + 1, () => {})).toThrow(/not the start of a record/);
    log.close();
    // The relay is still running, so it may have appended after the snapshot above (its exit
    // record, a trailing frame). What is asserted is that the reopened log serves the same
    // boundaries from `second` onward, starting exactly where the earlier read started.
    expect(chunks.slice(0, read.chunks.length - 1).map((chunk) => chunk.offset)).toEqual(
      read.chunks.slice(1).map((chunk) => chunk.offset),
    );
    expect(chunks[0]?.offset).toBe(second);
  });

  it("reports why the agent could not start, not a closed file", async () => {
    isolation = useIsolation();
    const relay = start({}, ["definitely-not-an-agent"]);
    await waitFor(
      () => relay.child.exitCode !== null,
      "the relay to exit",
      3000,
      () => `\nstderr:\n${relay.stderr}`,
    );
    expect(relay.child.exitCode).toBe(1);
    expect(relay.stderr).toContain("ENOENT");
    expect(relay.stderr).not.toContain("EBADF");
    expect(existsSync(relay.paths.rawLog)).toBe(false);
  });

  it("refuses input that is not one valid frame", async () => {
    isolation = useIsolation();
    const relay = start();
    const client = await attach(relay);
    await expect(client.input("not base64!", "base64")).rejects.toMatchObject({
      code: "bad-params",
    });
    await expect(client.input("x".repeat(MAX_RECORD_BYTES + 1))).rejects.toMatchObject({
      code: "too-large",
    });
    await client.input("first part", undefined, true);
    await expect(client.input("c2Vjb25k", "base64")).rejects.toMatchObject({ code: "bad-params" });
    client.close();
  });

  it("refuses unlogged and split input on a protocol 1 relay", async () => {
    isolation = useIsolation();
    const relay = start({}, ["pi"], 1);
    const client = await attach(relay, [1]);
    expect(client.protocolVersion).toBe(1);
    await expect(client.input("x", undefined, undefined, true)).rejects.toMatchObject({
      code: "unsupported-version",
    });
    await expect(client.input("x", undefined, true)).rejects.toMatchObject({
      code: "unsupported-version",
    });
    // A plain frame still goes through on the older relay.
    expect(await client.input('{"type":"prompt","message":"hi"}')).toBe(0);
    client.close();
  });

  it("refuses a peer that shares no protocol version", async () => {
    isolation = useIsolation();
    const relay = start();
    await waitFor(() => existsSync(relay.paths.socket), "a socket");
    const answer = await rawHello(relay.paths.socket, [99]);
    expect(answer).toMatchObject({ type: "refused", error: { code: "unsupported-version" } });
  });

  it("never opens a raw log that already exists", async () => {
    isolation = useIsolation();
    const sessionId = mintSessionId("test");
    const paths = relayPaths(sessionId, isolation.env);
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.rawLog, '{"ts":0,"dir":"out","data":"from another relay"}\n');
    const relay = startAt(sessionId, paths, {});
    expect(await exited(relay.child)).toBe(1);
    expect(relay.stderr).toContain("create");
  });
});

describe("descriptors", () => {
  it("ignores a hostile one that points outside the relay directory", () => {
    isolation = useIsolation();
    const sessionId = "test:00000000-0000-4000-8000-000000000000" as SessionId;
    const paths = relayPaths(sessionId, isolation.env);
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      `${paths.dir}/${paths.name}.json`,
      `${JSON.stringify({
        sessionId,
        pid: process.pid,
        socket: "/tmp/elsewhere.sock",
        protocolVersion: 1,
        hostdHash: HOSTD_HASH,
        startedAt: Date.now(),
      })}\n`,
    );
    expect(readDescriptor(`${paths.dir}/${paths.name}.json`, paths.dir)).toBeUndefined();
    expect(listDescriptors(paths.dir)).toEqual([]);
  });
});
