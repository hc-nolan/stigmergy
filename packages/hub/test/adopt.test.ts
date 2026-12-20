import { join } from "node:path";
import { piArgv } from "@stigmergy-dev/harness-pi";
import type { SessionEvent, SessionId, StoredEvent } from "@stigmergy-dev/protocol";
import { FakeHost, HostdClient, type Isolation, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  adoptSessions,
  type CommitListener,
  createSession,
  type Database,
  type Driver,
  EventLog,
  getSession,
  HarnessRegistry,
  openDatabase,
  type RelayReader,
} from "../src/index.ts";

// Adoption is a restart (ADR 0025): one code path finds every session that has not exited and starts
// a driver at the offset the row carries. What has to hold is that resuming replays nothing — the
// offset is only ever persisted at a frame boundary — and that a session this build cannot drive is
// reported rather than dropped.

type Stored<T extends SessionEvent["type"]> = Extract<StoredEvent, { type: T }>;

function kinds<T extends SessionEvent["type"]>(events: StoredEvent[], type: T): Stored<T>[] {
  return events.filter((event): event is Stored<T> => event.type === type);
}

/** What the server will subscribe to: every committed batch, in order. */
class Commits {
  readonly events: StoredEvent[] = [];
  #waiters: (() => void)[] = [];

  readonly onCommit: CommitListener = (_sessionId: SessionId, events: StoredEvent[]): void => {
    this.events.push(...events);
    for (const wake of this.#waiters.splice(0)) wake();
  };

  async until(done: (events: StoredEvent[]) => boolean): Promise<void> {
    while (!done(this.events)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }
}

/** A relay nothing may read: a session this build does not drive must not start a read at all. */
const neverRead: RelayReader = {
  request: () => {
    throw new Error("a driver was started for a session that must not have one");
  },
};

interface Hub {
  iso: Isolation;
  db: Database;
  log: EventLog;
}

let hub: Hub | undefined;
const adopted: Map<SessionId, Driver>[] = [];

afterEach(async () => {
  for (const drivers of adopted.splice(0)) {
    await Promise.all([...drivers.values()].map((driver) => driver.stop()));
  }
  hub?.db.close();
  hub = undefined;
});

/** The hub's storage for this test: a private directory, a database, and an event log over it. */
function open(): Hub {
  const iso = useIsolation();
  const db = openDatabase(join(iso.dir, "hub.db"));
  hub = { iso, db, log: new EventLog(db) };
  return hub;
}

describe("adopting the sessions a hub finds", () => {
  it("resumes at the offset it committed, and replays nothing", async () => {
    const opened = open();
    const host = FakeHost.forIsolation(opened.iso, { stopGraceMs: 200 });
    const session = createSession(opened.db, {
      host: "box",
      harness: "pi",
      cwd: opened.iso.home,
    });

    // A first hub: dial hostd, adopt the session, and stop at the card the agent blocks on.
    const first = await HostdClient.open(host.connect());
    await first.call("relay.spawn", {
      sessionId: session.id,
      argv: piArgv(),
      cwd: opened.iso.home,
    });
    const opening = new Commits();
    const before = adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: first,
      registry: new HarnessRegistry(),
      onCommit: opening.onCommit,
    });
    adopted.push(before);
    expect([...before.keys()]).toEqual([session.id]);

    await first.call("relay.input", {
      sessionId: session.id,
      frame: JSON.stringify({ type: "prompt", message: "Hello world" }),
    });
    await opening.until((events) => kinds(events, "permission").length > 0);

    const committed = opened.log.page({ sessionId: session.id });
    expect(kinds(committed.events, "permission")).toHaveLength(1);
    expect(kinds(committed.events, "message")).toHaveLength(2);
    const offset = getSession(opened.db, session.id)?.rawOffset ?? 0;
    expect(offset).toBeGreaterThan(0);

    await before.get(session.id)?.stop();
    first.close();

    // A hub-authored event that lands after the checkpoint is not part of the translation of the
    // raw log, so adoption must not drop it with the re-derived tail.
    const notice = opened.log.append(session.id, {
      type: "notice",
      level: "warning",
      message: "written by the hub",
    });

    // A restarted hub: a fresh connection, a fresh adoption, the same database.
    const second = await HostdClient.open(host.connect());
    const resumed = new Commits();
    const after = adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: second,
      registry: new HarnessRegistry(),
      onCommit: resumed.onCommit,
    });
    adopted.push(after);
    expect([...after.keys()]).toEqual([session.id]);
    // The driver picks the raw log up exactly where the row says, with no state of its own.
    expect(after.get(session.id)?.committedOffset).toBe(offset);

    // The first thing that moves the log after the resume is the answer to the card. A driver that
    // re-read a record it had already committed would have committed it again by now.
    await second.call("relay.input", {
      sessionId: session.id,
      frame: JSON.stringify({ type: "extension_ui_response", id: "ui1", value: "Allow" }),
    });
    await resumed.until((events) =>
      kinds(events, "status").some((event) => event.status === "idle"),
    );

    expect(kinds(resumed.events, "message")).toHaveLength(0);
    expect(kinds(resumed.events, "permission")).toHaveLength(0);
    expect(kinds(resumed.events, "permission-resolved")).toContainEqual(
      expect.objectContaining({ id: "ui1", decision: "Allow" }),
    );

    // Everything the first driver committed is still there under the same `seq`s, and everything
    // new comes after the old tail.
    const whole = opened.log.page({ sessionId: session.id });
    expect(whole.events.filter((event) => event.seq <= committed.tail)).toEqual(committed.events);
    expect(whole.events.some((event) => event.seq > committed.tail)).toBe(true);
    expect(whole.events.at(-1)).toMatchObject({ type: "status", status: "idle" });
    expect(whole.events).toContainEqual({
      type: "notice",
      level: "warning",
      message: "written by the hub",
      seq: notice.seq,
      ts: notice.ts,
    });
    // One operator message and one reply, however many times the log was resumed.
    expect(kinds(whole.events, "message")).toHaveLength(2);

    second.close();
    await host.close();
  }, 30_000);

  it("refuses a second driver for a session that already has one", async () => {
    const opened = open();
    const host = FakeHost.forIsolation(opened.iso, { stopGraceMs: 200 });
    const session = createSession(opened.db, { host: "box", harness: "pi", cwd: opened.iso.home });
    const client = await HostdClient.open(host.connect());
    await client.call("relay.spawn", {
      sessionId: session.id,
      argv: piArgv(),
      cwd: opened.iso.home,
    });

    // A reconnect that adopts again without stopping the first drivers: two readers for one raw
    // log would commit the same frames twice, so the second adoption leaves the session alone.
    const first = adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: client,
      registry: new HarnessRegistry(),
    });
    adopted.push(first);
    expect([...first.keys()]).toEqual([session.id]);

    const second = adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: client,
      registry: new HarnessRegistry(),
      existing: first,
    });
    adopted.push(second);
    expect([...second.keys()]).toEqual([]);

    client.close();
    await host.close();
  }, 20_000);

  it("reports a session whose harness this build does not carry, and drives nothing", () => {
    const opened = open();
    const session = createSession(opened.db, { host: "box", harness: "opencode", cwd: "/work" });

    const started = adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: neverRead,
      registry: new HarnessRegistry(),
    });

    expect(started.size).toBe(0);
    expect(getSession(opened.db, session.id)?.status).toBe("error");
    const notices = kinds(opened.log.page({ sessionId: session.id }).events, "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ level: "error" });
    // The notice says what this hub does carry, so a typo reads differently from a missing build.
    expect(notices[0]?.message).toContain("opencode");
    expect(notices[0]?.message).toContain("pi");

    // A restart of the same hub does not append the same notice again.
    adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: neverRead,
      registry: new HarnessRegistry(),
    });
    expect(kinds(opened.log.page({ sessionId: session.id }).events, "notice")).toHaveLength(1);
  });

  it("leaves an exited session alone", () => {
    const opened = open();
    const session = createSession(opened.db, {
      host: "box",
      harness: "pi",
      cwd: "/work",
      status: "exited",
    });

    const started = adoptSessions({
      db: opened.db,
      log: opened.log,
      relay: neverRead,
      registry: new HarnessRegistry(),
    });

    expect(started.size).toBe(0);
    expect(getSession(opened.db, session.id)?.status).toBe("exited");
    expect(opened.log.page({ sessionId: session.id }).events).toEqual([]);
  });
});
