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
} from "../src/index.ts";

// RA-77's exit check, the hub half: a session survives a hub restart — the database closed and
// reopened, a fresh driver adopted — with no event duplicated or replayed and the tail intact. The
// client half (scrolling back to the first event, typing into the last one) is e2e/chat.spec.ts.
//
// The distinction from adopt.test.ts matters: there the hub re-adopts over the same open database.
// Here the database itself is closed and reopened, so the raw offset has to have survived to disk.

type Stored<T extends SessionEvent["type"]> = Extract<StoredEvent, { type: T }>;

function kinds<T extends SessionEvent["type"]>(events: StoredEvent[], type: T): Stored<T>[] {
  return events.filter((event): event is Stored<T> => event.type === type);
}

/** What the server would subscribe to: every committed batch, in order. */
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

let iso: Isolation | undefined;
let host: FakeHost | undefined;
let db: Database | undefined;
const adopted: Map<SessionId, Driver>[] = [];

afterEach(async () => {
  for (const drivers of adopted.splice(0)) {
    await Promise.all([...drivers.values()].map((driver) => driver.stop()));
  }
  db?.close();
  db = undefined;
  await host?.close();
  host = undefined;
});

describe("the exit check", () => {
  it("survives a hub restart with the database closed and reopened, replaying nothing", async () => {
    iso = useIsolation();
    host = FakeHost.forIsolation(iso, { stopGraceMs: 200 });
    const path = join(iso.dir, "hub.db");

    // A first hub: dial hostd, spawn, adopt, and drive until the agent blocks on a card.
    db = openDatabase(path);
    const log = new EventLog(db);
    const session = createSession(db, { host: "box", harness: "pi", cwd: iso.home });
    const first = await HostdClient.open(host.connect());
    await first.call("relay.spawn", {
      sessionId: session.id,
      argv: piArgv(),
      cwd: iso.home,
    });
    const opening = new Commits();
    const before = adoptSessions({
      db,
      log,
      relay: first,
      registry: new HarnessRegistry(),
      onCommit: opening.onCommit,
    });
    adopted.push(before);

    await first.call("relay.input", {
      sessionId: session.id,
      frame: JSON.stringify({ type: "prompt", message: "Hello world" }),
    });
    await opening.until((events) => kinds(events, "permission").length > 0);

    const offset = getSession(db, session.id)?.rawOffset ?? 0;
    expect(offset).toBeGreaterThan(0);
    const beforeRestart = log.page({ sessionId: session.id });
    expect(kinds(beforeRestart.events, "permission")).toHaveLength(1);
    expect(kinds(beforeRestart.events, "message")).toHaveLength(2);

    // The hub stops: the driver ends, the connection drops, and the database closes.
    await before.get(session.id)?.stop();
    first.close();
    db.close();
    db = undefined;

    // A second hub: the same file reopened, a fresh connection, and adoption again.
    db = openDatabase(path);
    const restartedLog = new EventLog(db);
    expect(getSession(db, session.id)?.rawOffset).toBe(offset);

    const second = await HostdClient.open(host.connect());
    const resumed = new Commits();
    const after = adoptSessions({
      db,
      log: restartedLog,
      relay: second,
      registry: new HarnessRegistry(),
      onCommit: resumed.onCommit,
    });
    adopted.push(after);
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

    // Nothing replayed: the resumed driver fanned out only what came after the card.
    expect(kinds(resumed.events, "message")).toHaveLength(0);
    expect(kinds(resumed.events, "permission")).toHaveLength(0);
    expect(kinds(resumed.events, "permission-resolved")).toContainEqual(
      expect.objectContaining({ id: "ui1", decision: "Allow" }),
    );

    // The tail is intact: the pre-restart events kept their `seq`s, and the new ones follow them.
    const whole = restartedLog.page({ sessionId: session.id });
    expect(whole.events.filter((event) => event.seq <= beforeRestart.tail)).toEqual(
      beforeRestart.events,
    );
    expect(whole.events.some((event) => event.seq > beforeRestart.tail)).toBe(true);
    expect(whole.events.at(-1)).toMatchObject({ type: "status", status: "idle" });
    // One operator message and one reply, however many times the hub was restarted.
    expect(kinds(whole.events, "message")).toHaveLength(2);

    second.close();
  }, 30_000);
});
