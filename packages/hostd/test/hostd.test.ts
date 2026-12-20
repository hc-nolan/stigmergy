import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync as mkdir, writeFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import {
  type ContentHash,
  contentHash,
  type ExecExit,
  type ExecOutput,
  MAX_RECORD_BYTES,
  mintSessionId,
  PROTOCOL_VERSION,
  type RawChunk,
} from "@stigmergy-dev/protocol";
import { type Isolation, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  companionsDir,
  HostdClient,
  type HostdDescriptor,
  hostdDescriptorPath,
  readHostdDescriptor,
  relayPaths,
} from "../src/index.ts";

// The real hostd, as a process: loopback, a token, and the fake pi for anything that needs an
// agent. What is exercised is what a hub would get.

const MAIN = resolve(import.meta.dirname, "..", "src", "main.ts");
const HOSTD_HASH = `sha384-${"0".repeat(96)}` as ContentHash;
/** A second daemon on the same machine, as an upgrade in progress would be. */
const OTHER_HASH = `sha384-${"1".repeat(96)}` as ContentHash;

interface Running {
  child: ChildProcess;
  descriptor: HostdDescriptor;
  client: HostdClient;
  /** Everything hostd has said on stderr so far, for a failure message. */
  stderr(): string;
}

const running: Running[] = [];
let isolation: Isolation;

afterEach(async () => {
  for (const hostd of running.splice(0)) {
    hostd.client.close();
    hostd.child.kill("SIGKILL");
  }
  await isolation?.cleanup();
});

function startProcess(
  env: Record<string, string> = {},
  hostdHash: ContentHash = HOSTD_HASH,
): ChildProcess {
  return spawn(process.execPath, [MAIN, "--hostd", "--hash", hostdHash, "--root", isolation.home], {
    cwd: isolation.dir,
    env: { ...isolation.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function start(
  token?: string,
  env: Record<string, string> = {},
  hostdHash: ContentHash = HOSTD_HASH,
): Promise<Running> {
  let said = "";
  const child = startProcess(env, hostdHash);
  child.stderr?.on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  const path = hostdDescriptorPath(hostdHash, isolation.env);
  const descriptor = await waitFor(
    () => readHostdDescriptor(path),
    "a descriptor",
    5000,
    () => said,
  );
  const client = await HostdClient.connect(descriptor.url, token ?? descriptor.token);
  const hostd: Running = { child, descriptor, client, stderr: () => said };
  running.push(hostd);
  return hostd;
}

async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  what: string,
  ms = 5000,
  onTimeout?: () => string,
): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}${onTimeout?.() ?? ""}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Follow a read until `until` says it has seen enough, then cancel it and take the result. */
async function readUntil(
  client: HostdClient,
  sessionId: ReturnType<typeof mintSessionId>,
  after: number,
  until: (items: RawChunk[]) => boolean,
): Promise<{ items: RawChunk[]; result: { next: number } }> {
  const pending = client.request("relay.read", { sessionId, after, follow: true });
  const items: RawChunk[] = [];
  for await (const item of pending.items) {
    items.push(item);
    if (until(items)) pending.cancel();
  }
  return { items, result: await pending.result };
}

/** Stream items and the result of one request: what a caller of `exec` or `relay.read` sees. */
async function collect<T, R>(pending: {
  items: AsyncIterable<T>;
  result: Promise<R>;
}): Promise<{ items: T[]; result: R }> {
  const items: T[] = [];
  for await (const item of pending.items) items.push(item);
  return { items, result: await pending.result };
}

describe("hostd", () => {
  it("writes its descriptor after listening and refuses a wrong token", async () => {
    isolation = useIsolation();
    const hostd = await start();
    expect(hostd.descriptor).toMatchObject({
      pid: hostd.child.pid,
      hostdHash: HOSTD_HASH,
      protocolVersion: PROTOCOL_VERSION,
      token: expect.stringMatching(/^[0-9a-f]{16,}$/),
    });
    expect(hostd.descriptor.url).toMatch(/^tcp:\/\/127\.0\.0\.1:\d+$/);

    await expect(
      HostdClient.connect(hostd.descriptor.url, "wrong-token-value"),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("runs the probes the hub sends, and always reports its own node", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const inventory = await hostd.client.call("inventory", {
      harnesses: { pi: ["pi", "--version"], missing: ["no-such-harness", "--version"] },
      tools: { sh: ["sh", "-c", "echo 9.9.9; echo ignored"] },
    });
    expect(inventory).toMatchObject({
      os: process.platform,
      arch: process.arch,
      hostdHash: HOSTD_HASH,
      protocolVersion: PROTOCOL_VERSION,
      harnesses: { pi: "0.0.0-fake", missing: null },
      tools: { sh: "9.9.9", node: process.version },
      roots: [isolation.home],
    });
  });

  it("exec streams output, reports the exit code, honours a timeout and caps output", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const ok = await collect<ExecOutput, ExecExit>(
      hostd.client.request("exec", { argv: ["sh", "-c", "echo out; echo err >&2; exit 3"] }),
    );
    expect(text(ok.items, "stdout")).toBe("out\n");
    expect(text(ok.items, "stderr")).toBe("err\n");
    expect(ok.result).toMatchObject({ code: 3 });

    const slow = await collect<ExecOutput, ExecExit>(
      hostd.client.request("exec", { argv: ["sleep", "10"], timeoutMs: 100 }),
    );
    expect(slow.result.timedOut).toBe(true);

    const flood = await collect<ExecOutput, ExecExit>(
      hostd.client.request("exec", { argv: ["sh", "-c", "yes"], timeoutMs: 5000 }),
    );
    expect(flood.result.truncated).toBe(true);
    expect(flood.result.timedOut).toBeUndefined();
  }, 20_000);

  it("reads and lists files the hostd user can reach, with no scoping", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const outside = join(isolation.dir, "outside.txt");
    writeFileSync(outside, "visible");
    const read = await hostd.client.call("fs.read", { path: outside });
    expect(Buffer.from(read.data, "base64").toString()).toBe("visible");
    const list = await hostd.client.call("fs.list", { path: isolation.dir });
    expect(list.map((entry) => entry.name)).toContain("outside.txt");
  });

  it("never opens an existing relay log twice (spawn, list, stop)", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const sessionId = mintSessionId("test");
    const info = await hostd.client.call("relay.spawn", {
      sessionId,
      argv: ["pi"],
      cwd: isolation.dir,
    });
    expect(info.sessionId).toBe(sessionId);
    expect(info.agentPid).toBeGreaterThan(0);

    expect((await hostd.client.call("relay.list", {})).map((relay) => relay.sessionId)).toEqual([
      sessionId,
    ]);
    expect(await hostd.client.call("relay.stop", { sessionId })).toEqual({ stopped: true });
    await waitFor(
      async () => (await hostd.client.call("relay.list", {})).length === 0,
      "the relay to be gone",
    );
  });

  it("serves a finished session's log, which is how a tail survives a hub that was down", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const sessionId = mintSessionId("test");
    await hostd.client.call("relay.spawn", {
      sessionId,
      argv: ["pi"],
      cwd: isolation.dir,
    });
    await hostd.client.call("relay.input", {
      sessionId,
      frame: '{"id":"1","type":"prompt","message":"hi"}',
    });
    const live = await readUntil(hostd.client, sessionId, 0, (items) =>
      items.some((chunk) => "dir" in chunk.record && chunk.record.data.includes("Hello world")),
    );
    expect(live.items.length).toBeGreaterThan(0);
    await hostd.client.call("relay.stop", { sessionId });
    await waitFor(
      async () => (await hostd.client.call("relay.list", {})).length === 0,
      "the relay to exit",
    );

    // No relay is left, so the read comes from the log on disk: the whole session, from 0, twice.
    const first = await collect<RawChunk, { next: number }>(
      hostd.client.request("relay.read", { sessionId, after: 0 }),
    );
    expect(first.items[0]?.record).toMatchObject({ dir: "in" });
    expect(first.items.at(-1)?.record).toHaveProperty("exit");
    const again = await collect<RawChunk, { next: number }>(
      hostd.client.request("relay.read", { sessionId, after: 0 }),
    );
    expect(again.items).toEqual(first.items);
    expect(again.result).toEqual(first.result);

    await expect(hostd.client.call("relay.stop", { sessionId })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("deletes a stopped relay's raw log and refuses to delete a live one", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const sessionId = mintSessionId("test");
    await hostd.client.call("relay.spawn", {
      sessionId,
      argv: ["pi"],
      cwd: isolation.dir,
    });
    const paths = relayPaths(sessionId, isolation.env);
    expect(existsSync(paths.rawLog)).toBe(true);
    expect(existsSync(paths.log)).toBe(true);

    await expect(hostd.client.call("relay.delete", { sessionId })).rejects.toMatchObject({
      code: "failed",
    });
    expect(existsSync(paths.rawLog)).toBe(true);

    await hostd.client.call("relay.stop", { sessionId });
    await waitFor(
      async () => (await hostd.client.call("relay.list", {})).length === 0,
      "the relay to exit",
    );
    expect(await hostd.client.call("relay.delete", { sessionId })).toEqual({ deleted: true });
    expect(existsSync(paths.rawLog)).toBe(false);
    expect(existsSync(paths.log)).toBe(false);
    expect(await hostd.client.call("relay.delete", { sessionId })).toEqual({ deleted: false });
    await expect(
      hostd.client.request("relay.read", { sessionId, after: 0 }).result,
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("installs a companion by hash and runs it as the agent", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const bundle = Buffer.from(
      'process.stdout.write(JSON.stringify({ type: "companion" }) + "\\n");\n',
    );
    const hash = await contentHash(bundle);
    const half = Math.floor(bundle.length / 2);
    for (const [index, bytes] of [bundle.subarray(0, half), bundle.subarray(half)].entries()) {
      const stored = await hostd.client.call("companion.install", {
        name: "fake-companion",
        hash,
        index,
        last: index === 1,
        chunk: bytes.toString("base64"),
        encoding: "base64",
      });
      expect(stored.stored).toBe(index === 1);
    }

    const sessionId = mintSessionId("test");
    await hostd.client.call("relay.spawn", {
      sessionId,
      argv: [],
      cwd: isolation.dir,
      companion: { name: "fake-companion", hash },
    });
    const read = await readUntil(hostd.client, sessionId, 0, (items) =>
      items.some((chunk) => "dir" in chunk.record && chunk.record.data.includes("companion")),
    );
    expect(
      read.items.some(
        (chunk) => "dir" in chunk.record && chunk.record.data.includes('"companion"'),
      ),
    ).toBe(true);

    const other = mintSessionId("test");
    await expect(
      hostd.client.call("relay.spawn", {
        sessionId: other,
        argv: ["pi"],
        cwd: isolation.dir,
        companion: { name: "missing", hash },
      }),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("refuses a bundle that does not hash to what was claimed", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const hash = await contentHash(Buffer.from("the real bundle"));
    await expect(
      hostd.client.call("companion.install", {
        name: "bad",
        hash,
        index: 0,
        last: true,
        chunk: Buffer.from("another bundle").toString("base64"),
        encoding: "base64",
      }),
    ).rejects.toMatchObject({ code: "hash-mismatch" });
    // Nothing was stored under the claimed hash, so a relay cannot be pointed at a lie.
    await expect(
      hostd.client.call("relay.spawn", {
        sessionId: mintSessionId("test"),
        argv: ["pi"],
        cwd: isolation.dir,
        companion: { name: "bad", hash },
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(existsSync(join(companionsDir(isolation.env), `bad-${hash}.mjs`))).toBe(false);
  });

  it("answers a spawn it cannot start instead of dying with it", async () => {
    isolation = useIsolation();
    const hostd = await start();
    await expect(
      hostd.client.call("relay.spawn", {
        sessionId: mintSessionId("test"),
        argv: ["pi"],
        cwd: join(isolation.dir, "no-such-directory"),
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    // The daemon is still serving: an unhandled `error` from a child would have killed it.
    expect((await hostd.client.call("inventory", {})).roots).toEqual([isolation.home]);
  }, 20_000);

  it("keeps a relay's directory the daemon's, whatever HOME the spawn asks for", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const sessionId = mintSessionId("test");
    const elsewhere = join(isolation.dir, "elsewhere");
    mkdir(elsewhere, { recursive: true });
    // `env` is the agent's environment. Deriving the descriptor's path from it put the descriptor
    // where this daemon would never look, and the session then read as a spawn timeout.
    await hostd.client.call("relay.spawn", {
      sessionId,
      argv: ["pi"],
      cwd: isolation.dir,
      env: { HOME: elsewhere, XDG_STATE_HOME: join(elsewhere, "state") },
    });
    const listed = await hostd.client.call("relay.list", {});
    expect(listed.map((relay) => relay.sessionId)).toEqual([sessionId]);
    await hostd.client.call("relay.input", {
      sessionId,
      frame: '{"id":"1","type":"prompt","message":"hi"}',
    });
    const read = await collect<RawChunk, { next: number }>(
      hostd.client.request("relay.read", { sessionId, after: 0 }),
    );
    expect(read.items.length).toBeGreaterThan(0);
    expect(await hostd.client.call("relay.stop", { sessionId })).toEqual({ stopped: true });
  }, 20_000);

  it("refuses an answer too large for one message, and keeps the connection", async () => {
    isolation = useIsolation();
    const hostd = await start();
    // A directory whose listing cannot fit in one message: 4000 long names is over a mebibyte.
    const many = join(isolation.home, "many");
    mkdir(many);
    for (let index = 0; index < 4000; index += 1) {
      writeFileSync(join(many, `${String(index).padStart(6, "0")}-${"x".repeat(200)}`), "");
    }
    await expect(hostd.client.call("fs.list", { path: many })).rejects.toMatchObject({
      code: "too-large",
    });
    // One refused answer must not take the multiplexed connection with it.
    expect(await hostd.client.call("fs.list", { path: isolation.dir })).toBeDefined();
  }, 30_000);

  it("adopts a live relay after the daemon that spawned it is gone", async () => {
    isolation = useIsolation();
    const first = await start();
    const sessionId = mintSessionId("test");
    await first.client.call("relay.spawn", { sessionId, argv: ["pi"], cwd: isolation.dir });
    await first.client.call("relay.input", {
      sessionId,
      frame: '{"id":"1","type":"prompt","message":"hi"}',
    });
    // A crash, not a shutdown: nothing gets the chance to tidy up.
    first.client.close();
    first.child.kill("SIGKILL");
    await new Promise((done) => first.child.once("exit", done));

    const second = await start(undefined, {}, OTHER_HASH);
    const listed = await second.client.call("relay.list", {});
    expect(listed.map((relay) => relay.sessionId)).toEqual([sessionId]);
    const read = await collect<RawChunk, { next: number }>(
      second.client.request("relay.read", { sessionId, after: 0 }),
    );
    expect(read.items.length).toBeGreaterThan(0);
    expect(await second.client.call("relay.stop", { sessionId })).toEqual({ stopped: true });
  }, 20_000);

  it("reads a finished session's log from a fresh daemon, and serves concurrent requests", async () => {
    isolation = useIsolation();
    const first = await start();
    const sessionId = mintSessionId("test");
    await first.client.call("relay.spawn", { sessionId, argv: ["pi"], cwd: isolation.dir });
    await first.client.call("relay.input", {
      sessionId,
      frame: '{"id":"1","type":"prompt","message":"hi"}',
    });
    await waitFor(async () => {
      const read = await collect<RawChunk, { next: number }>(
        first.client.request("relay.read", { sessionId, after: 0 }),
      );
      return read.items.some(
        (chunk) => "dir" in chunk.record && chunk.record.data.includes("Hello world"),
      );
    }, "the turn to be logged");
    await first.client.call("relay.stop", { sessionId });
    first.client.close();
    first.child.kill("SIGKILL");
    await new Promise((done) => first.child.once("exit", done));

    const second = await start(undefined, {}, OTHER_HASH);
    // Two requests in flight at once on the one connection, one of them the log.
    const [log, echoed] = await Promise.all([
      collect<RawChunk, { next: number }>(
        second.client.request("relay.read", { sessionId, after: 0 }),
      ),
      collect<ExecOutput, ExecExit>(
        second.client.request("exec", { argv: ["sh", "-c", "sleep 0.2; echo done"] }),
      ),
    ]);
    expect(log.items.at(-1)?.record).toHaveProperty("exit");
    expect(text(echoed.items, "stdout")).toBe("done\n");
  }, 20_000);

  it("removes its descriptor when it is asked to stop", async () => {
    isolation = useIsolation();
    const hostd = await start();
    const path = hostdDescriptorPath(HOSTD_HASH, isolation.env);
    expect(existsSync(path)).toBe(true);
    hostd.child.kill("SIGTERM");
    await new Promise((done) => hostd.child.once("exit", done));
    expect(existsSync(path)).toBe(false);
  });

  it("fails a dial that connects and never answers, instead of waiting forever", async () => {
    // What a stale descriptor looks like when another process holds its port: the TCP connect
    // succeeds, the hello is never answered, and without a deadline nothing would ever move.
    const accepted: Socket[] = [];
    const silent = createServer((socket) => {
      accepted.push(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    const { port } = silent.address() as AddressInfo;
    try {
      await expect(
        HostdClient.connect(`tcp://127.0.0.1:${port}`, "an-isolated-hostd-token", {
          timeoutMs: 200,
        }),
      ).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("handshake") });
      // It got past the connect and failed on the hello: the one deadline covers both halves.
      expect(accepted).toHaveLength(1);
    } finally {
      // The dial dropping its end leaves this one open, which `close` would wait on.
      for (const socket of accepted) socket.destroy();
      await new Promise<void>((done) => silent.close(() => done()));
    }
  });
});

function text(items: ExecOutput[], stream: "stdout" | "stderr"): string {
  return Buffer.concat(
    items
      .filter((item) => item.stream === stream)
      .map((item) => Buffer.from(item.data, item.encoding === "base64" ? "base64" : "utf8")),
  ).toString();
}

describe("relay.input through hostd", () => {
  /** A relay over `cat`, which writes back every line it is given: not an agent, only a mirror. */
  async function mirror(): Promise<{
    hostd: Running;
    sessionId: ReturnType<typeof mintSessionId>;
  }> {
    isolation = useIsolation();
    const hostd = await start();
    const sessionId = mintSessionId("test");
    await hostd.client.call("relay.spawn", { sessionId, argv: ["cat"], cwd: isolation.dir });
    return { hostd, sessionId };
  }

  const records = (items: RawChunk[], dir: "in" | "out") =>
    items.flatMap((chunk) =>
      "dir" in chunk.record && chunk.record.dir === dir ? [chunk.record] : [],
    );

  it("hands the agent a frame sent in parts as one line", async () => {
    const { hostd, sessionId } = await mirror();
    const frame = JSON.stringify({ text: "a".repeat(MAX_RECORD_BYTES + 10) });
    const bytes = Buffer.from(frame);
    const cut = (MAX_RECORD_BYTES / 4) * 3;
    await hostd.client.call("relay.input", {
      sessionId,
      frame: bytes.subarray(0, cut).toString("base64"),
      encoding: "base64",
      more: true,
    });
    await hostd.client.call("relay.input", {
      sessionId,
      frame: bytes.subarray(cut).toString("base64"),
      encoding: "base64",
    });

    const { items } = await readUntil(hostd.client, sessionId, 0, (read) =>
      records(read, "out").some((record) => !record.more),
    );
    expect(records(items, "in").map((record) => Boolean(record.more))).toEqual([true, false]);
    const echoed = records(items, "out")
      .map((record) => Buffer.from(record.data, record.encoding === "base64" ? "base64" : "utf8"))
      .reduce((all, part) => Buffer.concat([all, part]), Buffer.alloc(0));
    expect(echoed.toString("utf8")).toBe(frame);
  });

  it("logs an unlogged frame as its length, and still hands the agent its bytes", async () => {
    const { hostd, sessionId } = await mirror();
    await hostd.client.call("relay.input", { sessionId, frame: "hunter2", unlogged: true });

    const { items } = await readUntil(
      hostd.client,
      sessionId,
      0,
      (read) => records(read, "out").length > 0,
    );
    expect(records(items, "in")).toEqual([
      { ts: expect.any(Number), dir: "in", data: "", unlogged: true, bytes: 7 },
    ]);
    expect(records(items, "out")[0]?.data).toBe("hunter2");
  });

  it("takes a flag sent as false, as the relay does", async () => {
    const { hostd, sessionId } = await mirror();
    // The protocol's types only ever send `true`; a peer written in another language may not.
    const params = { sessionId, frame: "hi", more: false, unlogged: false };
    await hostd.client.call(
      "relay.input",
      params as unknown as { sessionId: typeof sessionId; frame: string },
    );
    const { items } = await readUntil(
      hostd.client,
      sessionId,
      0,
      (read) => records(read, "out").length > 0,
    );
    expect(records(items, "in")).toEqual([{ ts: expect.any(Number), dir: "in", data: "hi" }]);
  });
});
