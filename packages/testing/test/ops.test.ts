import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runExec } from "@stigmergy-dev/hostd";
import {
  contentHash,
  type ExecOutput,
  MAX_CHUNK_BYTES,
  PROTOCOL_VERSION,
} from "@stigmergy-dev/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  FAKE_PI_VERSION,
  FakeHost,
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

async function start(): Promise<HostdTestClient> {
  iso = isolate();
  host = FakeHost.forIsolation(iso);
  return HostdTestClient.open(host.connect());
}

const text = (items: ExecOutput[], stream: "stdout" | "stderr") =>
  Buffer.concat(
    items
      .filter((item) => item.stream === stream)
      .map((item) => Buffer.from(item.data, item.encoding === "base64" ? "base64" : "utf8")),
  ).toString();

describe("fs operations", () => {
  it("list and read inside the roots, a chunk per call", async () => {
    const client = await start();
    const big = Buffer.alloc(MAX_CHUNK_BYTES + 10, 7);
    writeFileSync(join(iso.home, "big.bin"), big);
    mkdirSync(join(iso.home, "sub"));

    const entries = await client.call("fs.list", { path: iso.home });
    expect(entries.map((entry) => [entry.name, entry.kind])).toEqual([
      ["big.bin", "file"],
      ["sub", "dir"],
    ]);

    const first = await client.call("fs.read", { path: join(iso.home, "big.bin") });
    const firstBytes = Buffer.from(first.data, "base64");
    expect(firstBytes.length).toBe(MAX_CHUNK_BYTES);
    expect(first).toMatchObject({ size: big.length, eof: false });
    // Read on from the decoded length, not the base64 length.
    const rest = await client.call("fs.read", {
      path: join(iso.home, "big.bin"),
      offset: firstBytes.length,
      length: MAX_CHUNK_BYTES * 4,
    });
    expect(Buffer.from(rest.data, "base64").length).toBe(10);
    expect(rest.eof).toBe(true);
  });

  it("read anywhere the hostd user can reach, because a host with exec is a shell", async () => {
    const client = await start();
    // `iso.dir` is above the advertised root and is still readable: nothing is scoped (ADR 0021).
    const outside = join(iso.dir, "outside.txt");
    writeFileSync(outside, "visible");
    const read = await client.call("fs.read", { path: outside });
    expect(Buffer.from(read.data, "base64").toString()).toBe("visible");
    expect((await client.call("fs.list", { path: iso.dir })).map((e) => e.name)).toContain(
      "outside.txt",
    );

    await expect(client.call("fs.read", { path: join(iso.home, "nope") })).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(client.call("fs.read", { path: "relative" })).rejects.toMatchObject({
      code: "bad-params",
    });
  });

  it("follow a symlink to what it points at", async () => {
    const client = await start();
    writeFileSync(join(iso.dir, "target"), "x");
    symlinkSync(join(iso.dir, "target"), join(iso.home, "link"));
    const read = await client.call("fs.read", { path: join(iso.home, "link") });
    expect(Buffer.from(read.data, "base64").toString()).toBe("x");
  });

  it("watch for changes until cancelled", async () => {
    const client = await start();
    const watching = client.request("fs.watch", { path: iso.home });
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(join(iso.home, "new.txt"), "x");
    const iterator = watching.items[Symbol.asyncIterator]();
    const { value } = await iterator.next();
    expect(value).toMatchObject({ path: join(iso.home, "new.txt") });
    watching.cancel();
    expect(await watching.result).toBeNull();
  });
});

describe("exec", () => {
  it("streams stdout and stderr, takes stdin, and ends with the exit code", async () => {
    const client = await start();
    const { items, result } = await client.collect("exec", {
      argv: ["sh", "-c", "cat; echo oops >&2; exit 4"],
      stdin: "aGVsbG8=",
      stdinEncoding: "base64",
    });
    expect(text(items, "stdout")).toBe("hello");
    expect(text(items, "stderr")).toBe("oops\n");
    expect(result).toEqual({ code: 4, signal: null });
  });

  it("runs in the host's environment with the hub's additions, from HOME by default", async () => {
    const client = await start();
    const { items } = await client.collect("exec", {
      argv: ["sh", "-c", 'echo "$EXTRA $PWD"'],
      env: { EXTRA: "added" },
    });
    expect(text(items, "stdout")).toBe(`added ${iso.home}\n`);
  });

  it("kills a run that outlives its timeout, or that is cancelled", async () => {
    const client = await start();
    const timed = await client.call("exec", { argv: ["sleep", "5"], timeoutMs: 50 });
    expect(timed).toEqual({ code: null, signal: "SIGKILL", timedOut: true });

    const running = client.request("exec", { argv: ["sleep", "5"] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    running.cancel();
    expect(await running.result).toMatchObject({ signal: "SIGKILL" });
  });

  it("kills a run whose cancel arrived while the child was still starting", async () => {
    await start();
    // The signal is aborted before runExec gets to listen for it.
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();
    const exit = await runExec(
      { argv: ["sleep", "5"] },
      { signal: controller.signal, stream: () => {}, protocolVersion: 1 },
      { env: iso.env, cwd: iso.home },
    );
    expect(exit).toMatchObject({ signal: "SIGKILL" });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it("answers not-found for a command that doesn't exist", async () => {
    const client = await start();
    await expect(client.call("exec", { argv: ["no-such-command"] })).rejects.toMatchObject({
      code: "not-found",
    });
  });
});

describe("inventory", () => {
  it("runs the probes the hub sends, and always reports its own node", async () => {
    const client = await start();
    const inventory = await client.call("inventory", {
      harnesses: { pi: ["pi", "--version"], missing: ["no-such-harness", "--version"] },
      tools: { sh: ["sh", "-c", "echo 1.2.3; echo ignored"] },
    });
    expect(inventory).toMatchObject({
      os: process.platform,
      arch: process.arch,
      protocolVersion: PROTOCOL_VERSION,
      harnesses: { pi: FAKE_PI_VERSION, missing: null },
      tools: { sh: "1.2.3", node: process.version },
      roots: [iso.home],
    });
  });

  it("refuses a probe that is not an argv", async () => {
    const client = await start();
    await expect(
      client.call("inventory", { harnesses: { pi: "pi --version" as never } }),
    ).rejects.toMatchObject({ code: "bad-params" });
  });
});

describe("companion.install", () => {
  async function send(
    client: HostdTestClient,
    hash: string,
    chunks: Buffer[],
    order = chunks.map((_, index) => index),
  ) {
    let last: unknown;
    for (const index of order) {
      last = await client.call("companion.install", {
        name: "thing",
        hash: hash as never,
        index,
        last: index === chunks.length - 1,
        chunk: chunks[index]?.toString("base64") ?? "",
        encoding: "base64",
      });
    }
    return last;
  }

  it("stores a bundle sent in order once its hash checks out", async () => {
    const client = await start();
    const chunks = [Buffer.from("export const a = 1;\n"), Buffer.from("export const b = 2;\n")];
    const hash = await contentHash(Buffer.concat(chunks));
    expect(await send(client, hash, chunks)).toEqual({ stored: true });
  });

  it("refuses a bundle whose bytes don't match the hash, and chunks out of order", async () => {
    const client = await start();
    const chunks = [Buffer.from("a"), Buffer.from("b")];
    const wrong = await contentHash(Buffer.from("c"));
    await expect(send(client, wrong, chunks)).rejects.toMatchObject({ code: "hash-mismatch" });
    const right = await contentHash(Buffer.from("ab"));
    await expect(send(client, right, chunks, [1])).rejects.toMatchObject({ code: "bad-params" });
    await expect(send(client, "sha256-abc", chunks)).rejects.toMatchObject({ code: "bad-params" });
  });

  it("refuses a chunk over MAX_CHUNK_BYTES", async () => {
    const client = await start();
    const chunk = Buffer.alloc(MAX_CHUNK_BYTES + 1);
    await expect(send(client, await contentHash(chunk), [chunk])).rejects.toMatchObject({
      code: "too-large",
    });
  });
});
