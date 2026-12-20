import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { piArgv, piHarness } from "@stigmergy-dev/harness-pi";
import { readDescriptor, relayPaths } from "@stigmergy-dev/hostd";
import { contentHash, PROTOCOL_VERSION, type SessionId } from "@stigmergy-dev/protocol";
import { type Isolation, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRemoteHost,
  connectSshHost,
  createHubServer,
  createSession,
  EventLog,
  ensureHostd,
  HarnessRegistry,
  type HostdBundle,
  HostRouter,
  openDatabase,
  setSessionStatus,
} from "../src/index.ts";

// Upgrading hostd while a session is running: the old hostd speaks protocol N-1 and keeps the
// session alive; the new hostd speaks N and takes new sessions. The old one exits when its last
// relay ends. Everything is a real hostd process behind the fake ssh.

const FIXTURE = resolve(import.meta.dirname, "..", "..", "hostd", "test", "fixture-main.ts");

let iso: Isolation | undefined;
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function bundleFor(protocolVersion: number): Promise<HostdBundle> {
  const source = [
    `process.env.STIGMERGY_TEST_PROTOCOL_VERSION = ${JSON.stringify(String(protocolVersion))};`,
    `await import(${JSON.stringify(FIXTURE)});`,
    "",
  ].join("\n");
  const bytes = Buffer.from(source, "utf8");
  return { bytes, hash: await contentHash(bytes) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(
  test: () => boolean | Promise<boolean>,
  what: string,
  ms = 8000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await test()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function rawLogContains(sessionId: SessionId, needle: string): boolean {
  const path = relayPaths(sessionId, iso?.env ?? process.env).rawLog;
  return existsSync(path) && readFileSync(path, "utf8").includes(needle);
}

describe("upgrading hostd", () => {
  it("keeps a running session on the old hostd and routes new sessions to the new one", async () => {
    iso = useIsolation();
    const oldBundle = await bundleFor(PROTOCOL_VERSION - 1);
    const newBundle = await bundleFor(PROTOCOL_VERSION);
    const oldEnsured = await ensureHostd({ ssh: "desk", bundle: oldBundle, env: iso.env });
    const oldPort = Number(new URL(oldEnsured.descriptor.url).port);
    const oldLink = await connectSshHost({
      ssh: "desk",
      port: oldPort,
      token: oldEnsured.descriptor.token,
      env: iso.env,
      log: () => {},
      dialTimeoutMs: 1000,
    });
    const router = new HostRouter({ current: oldLink });
    closers.push(() => router.close());

    const db = openDatabase(join(iso.dir, "hub.db"));
    closers.push(() => db.close());
    const oldRow = createSession(db, { host: "desk", harness: "pi", cwd: iso.home });
    await router.request("relay.spawn", { sessionId: oldRow.id, argv: piArgv(), cwd: iso.home })
      .result;

    const next = await ensureHostd({ ssh: "desk", bundle: newBundle, env: iso.env });
    const newPort = Number(new URL(next.descriptor.url).port);
    const newLink = await connectSshHost({
      ssh: "desk",
      port: newPort,
      token: next.descriptor.token,
      env: iso.env,
      log: () => {},
      dialTimeoutMs: 1000,
    });
    router.setCurrent(newLink);
    await router.bindSessions();

    expect(router.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(router.protocolVersionFor(oldRow.id)).toBe(PROTOCOL_VERSION - 1);
    expect(alive(oldEnsured.descriptor.pid)).toBe(true);
    expect(alive(next.descriptor.pid)).toBe(true);

    // The old session still receives input through the old hostd (its own version).
    await router.request("relay.input", {
      sessionId: oldRow.id,
      frame: JSON.stringify({ type: "prompt", message: "old survives" }),
    }).result;
    await until(
      () => rawLogContains(oldRow.id, "old survives"),
      "the old session's prompt in its raw log",
    );

    // A new session goes to the new hostd, and its relay descriptor says so.
    const newRow = createSession(db, { host: "desk", harness: "pi", cwd: iso.home });
    await router.request("relay.spawn", { sessionId: newRow.id, argv: piArgv(), cwd: iso.home })
      .result;
    const descriptorPath = relayPaths(newRow.id, iso.env).descriptor;
    const relay = readDescriptor(descriptorPath, relayPaths(newRow.id, iso.env).dir);
    expect(relay?.hostdHash).toBe(newBundle.hash);
    expect(alive(oldEnsured.descriptor.pid)).toBe(true);
    await router.request("relay.input", {
      sessionId: newRow.id,
      frame: JSON.stringify({ type: "prompt", message: "new session" }),
    }).result;
    await until(
      () => rawLogContains(newRow.id, "new session"),
      "the new session's prompt in its raw log",
    );

    // Stop only the old session. The old link is retired and the old hostd drains, even though
    // the new hostd still has a live relay. The new session keeps working through it.
    await router.request("relay.stop", { sessionId: oldRow.id }).result;
    router.sessionEnded(oldRow.id);
    await until(() => !alive(oldEnsured.descriptor.pid), "the old hostd to exit");
    expect(alive(next.descriptor.pid)).toBe(true);
    await router.request("relay.input", {
      sessionId: newRow.id,
      frame: JSON.stringify({ type: "prompt", message: "still running" }),
    }).result;
    await until(() => rawLogContains(newRow.id, "still running"), "the new session to keep going");

    await router.request("relay.stop", { sessionId: newRow.id }).result;
    router.sessionEnded(newRow.id);
  }, 30_000);

  it("connects a restarted hub to the old hostd that still holds a running session", async () => {
    iso = useIsolation();
    const oldBundle = await bundleFor(PROTOCOL_VERSION - 1);
    const newBundle = await bundleFor(PROTOCOL_VERSION);
    const first = await connectRemoteHost({ ssh: "desk", bundle: oldBundle, env: iso.env });
    const db = openDatabase(join(iso.dir, "hub.db"));
    closers.push(() => db.close());
    const oldRow = createSession(db, { host: "desk", harness: "pi", cwd: iso.home });
    await first.router.request("relay.spawn", {
      sessionId: oldRow.id,
      argv: piArgv(),
      cwd: iso.home,
    }).result;
    const oldPid = first.descriptor.pid;
    // The hub stops without stopping the relay; the old hostd keeps running while it lives.
    await first.router.close();
    await until(() => alive(oldPid), "the old hostd to stay after the hub closes");

    const second = await connectRemoteHost({ ssh: "desk", bundle: newBundle, env: iso.env });
    closers.push(() => second.router.close());
    expect(second.router.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(second.router.protocolVersionFor(oldRow.id)).toBe(PROTOCOL_VERSION - 1);
    expect(alive(oldPid)).toBe(true);
    expect(alive(second.descriptor.pid)).toBe(true);

    // A link to the new hostd alone still learns the old relay's version from its own
    // `relay.list`, so the hub routes that session through the old version's rules.
    const currentOnly = await connectSshHost({
      ssh: "desk",
      port: Number(new URL(second.descriptor.url).port),
      token: second.descriptor.token,
      env: iso.env,
      log: () => {},
      dialTimeoutMs: 1000,
    });
    const fallback = new HostRouter({ current: currentOnly });
    closers.push(() => fallback.close());
    await fallback.bindSessions();
    expect(fallback.protocolVersionFor(oldRow.id)).toBe(PROTOCOL_VERSION - 1);
    await second.router.request("relay.input", {
      sessionId: oldRow.id,
      frame: JSON.stringify({ type: "prompt", message: "still here" }),
    }).result;
    await until(() => rawLogContains(oldRow.id, "still here"), "the adopted session's prompt");

    await second.router.request("relay.stop", { sessionId: oldRow.id }).result;
    second.router.sessionEnded(oldRow.id);
    await until(() => !alive(oldPid), "the old hostd to drain out");
    expect(alive(second.descriptor.pid)).toBe(true);
  }, 30_000);

  it("releases the old link when the hub stops an idle session", async () => {
    iso = useIsolation();
    const oldBundle = await bundleFor(PROTOCOL_VERSION - 1);
    const newBundle = await bundleFor(PROTOCOL_VERSION);
    const first = await connectRemoteHost({ ssh: "desk", bundle: oldBundle, env: iso.env });
    const db = openDatabase(join(iso.dir, "hub.db"));
    closers.push(() => db.close());
    const oldRow = createSession(db, { host: "desk", harness: "pi", cwd: iso.home });
    await first.router.request("relay.spawn", {
      sessionId: oldRow.id,
      argv: piArgv(),
      cwd: iso.home,
    }).result;
    const oldPid = first.descriptor.pid;
    await first.router.close();
    await until(() => alive(oldPid), "the old hostd to stay after the hub closes");

    const second = await connectRemoteHost({ ssh: "desk", bundle: newBundle, env: iso.env });
    closers.push(() => second.router.close());
    const log = new EventLog(db);
    const hub = await createHubServer({
      db,
      log,
      host: second.router,
      registry: new HarnessRegistry([piHarness]),
      hostName: "desk",
      idleCloseMinutes: 1,
    });
    closers.push(() => hub.close());
    setSessionStatus(db, oldRow.id, "idle");
    db.prepare("update session set last_activity = ? where id = ?").run(
      Date.now() - 5 * 60_000,
      oldRow.id,
    );
    expect(await hub.sweepIdle(Date.now())).toEqual([oldRow.id]);
    await until(() => !alive(oldPid), "the old hostd to drain after the idle stop");
    expect(alive(second.descriptor.pid)).toBe(true);
  }, 30_000);
});
