import { join } from "node:path";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import {
  createSession,
  editQueued,
  enqueue,
  getSession,
  headOfQueue,
  idleForClose,
  listQueue,
  openDatabase,
  removeQueued,
  restoreQueued,
  type SessionRecord,
  setUnread,
  takeQueued,
  toQueuedMessage,
} from "../src/index.ts";

// The console's queue (ADR 0029): the operator's words while the agent is busy, in order, on disk,
// and never sent twice. The idle predicate is the same record's other half — the list of reasons a
// session is not a candidate for being stopped.

function fresh(): { db: ReturnType<typeof openDatabase>; session: SessionRecord } {
  const isolation = useIsolation();
  const db = openDatabase(join(isolation.dir, "hub.db"));
  const session = createSession(db, { host: "box", harness: "pi", cwd: "/work" }, 1_000);
  return { db, session };
}

describe("the queue", () => {
  it("holds what was typed, in order, with images counted but not held on the wire", () => {
    const { db, session } = fresh();
    enqueue(db, session.id, { text: "first" }, 10);
    enqueue(
      db,
      session.id,
      {
        text: "second",
        images: [{ data: "iVBORw0KGgo=", mimeType: "image/png", name: "shot.png" }],
      },
      20,
    );

    const held = listQueue(db, session.id);
    expect(held.map((item) => item.text)).toEqual(["first", "second"]);
    expect(held[1]?.images).toHaveLength(1);
    // The client shows a count: the image itself stays on the hub.
    expect(toQueuedMessage(held[1] as (typeof held)[number])).toEqual({
      id: held[1]?.id,
      text: "second",
      images: 1,
    });
  });

  it("survives a restart, because a deploy must not eat what was waiting", () => {
    const isolation = useIsolation();
    const path = join(isolation.dir, "hub.db");
    const first = openDatabase(path);
    const session = createSession(first, { host: "box", harness: "pi", cwd: "/work" }, 1_000);
    enqueue(first, session.id, { text: "waiting for later" }, 10);
    first.close();

    const second = openDatabase(path);
    expect(listQueue(second, session.id).map((item) => item.text)).toEqual(["waiting for later"]);
    second.close();
  });

  it("edits and drops only what is still waiting", () => {
    const { db, session } = fresh();
    const item = enqueue(db, session.id, { text: "draft" }, 10);

    expect(editQueued(db, session.id, item.id, "better draft")).toBe(true);
    expect(listQueue(db, session.id)[0]?.text).toBe("better draft");
    expect(removeQueued(db, session.id, item.id)).toBe(true);
    expect(listQueue(db, session.id)).toEqual([]);
    // A second edit of an item that is gone says so rather than pretending.
    expect(editQueued(db, session.id, item.id, "again")).toBe(false);
    expect(removeQueued(db, session.id, item.id)).toBe(false);
  });

  it("takes an item out before it is sent, and puts it back at the head when the send fails", () => {
    const { db, session } = fresh();
    enqueue(db, session.id, { text: "first" }, 10);
    const second = enqueue(db, session.id, { text: "second" }, 20);
    expect(headOfQueue(db, session.id)?.text).toBe("first");

    const taken = takeQueued(db, session.id, second.id);
    expect(taken?.text).toBe("second");
    // Out of the queue: the send can no longer happen twice.
    expect(listQueue(db, session.id).map((item) => item.text)).toEqual(["first"]);
    expect(takeQueued(db, session.id, second.id)).toBeUndefined();

    // The agent refused it, so it goes back ahead of what was still waiting.
    restoreQueued(db, session.id, taken as NonNullable<typeof taken>);
    expect(listQueue(db, session.id).map((item) => item.text)).toEqual(["second", "first"]);
  });
});

describe("the idle sweep's predicate", () => {
  const base = (): Parameters<typeof idleForClose>[0] => {
    const { db, session } = fresh();
    db.close();
    return { session, followers: 0, pendingCards: 0, queued: 0, busy: false, terminal: false };
  };
  const tenMinutes = 10 * 60_000;
  const window = 15 * 60_000;

  it("stops a session that has been quiet past the window", () => {
    const candidate = base();
    expect(idleForClose(candidate, candidate.session.lastActivity + window, window)).toBe(true);
  });

  it("never stops one inside the window, and never with the window off", () => {
    const candidate = base();
    expect(idleForClose(candidate, candidate.session.lastActivity + tenMinutes, window)).toBe(
      false,
    );
    expect(idleForClose(candidate, candidate.session.lastActivity + window, 0)).toBe(false);
  });

  it("keeps every session with something to lose", () => {
    const quiet = base();
    const justPast = quiet.session.lastActivity + window;
    expect(idleForClose({ ...quiet, followers: 1 }, justPast, window)).toBe(false);
    expect(idleForClose({ ...quiet, busy: true }, justPast, window)).toBe(false);
    expect(idleForClose({ ...quiet, pendingCards: 1 }, justPast, window)).toBe(false);
    expect(idleForClose({ ...quiet, queued: 1 }, justPast, window)).toBe(false);
    // A terminal's shell, its directory and whatever runs in it would be gone.
    expect(idleForClose({ ...quiet, terminal: true }, justPast, window)).toBe(false);

    // An answer nobody has opened is what the desk is for, however long it takes.
    const { db, session } = fresh();
    setUnread(db, session.id, true);
    const unread = getSession(db, session.id) as SessionRecord;
    db.close();
    expect(idleForClose({ ...quiet, session: unread }, unread.lastActivity + window, window)).toBe(
      false,
    );
  });
});
