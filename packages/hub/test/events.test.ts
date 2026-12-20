import { join } from "node:path";
import type { SessionEvent, SessionId, StoredEvent } from "@stigmergy-dev/protocol";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import {
  createSession,
  DEFAULT_PAGE,
  EventLog,
  getSession,
  MAX_PAGE,
  openDatabase,
  rewindRawOffset,
  type SessionRecord,
} from "../src/index.ts";

// The log's contract: seq is a cursor (ADR 0022), a finished turn's deltas go with its message in
// one transaction (ADR 0017), and a page says what surrounds it so a client can scroll either way.

interface Fixture {
  log: EventLog;
  session: SessionRecord;
  db: ReturnType<typeof openDatabase>;
}

function fresh(): Fixture {
  const isolation = useIsolation();
  const db = openDatabase(join(isolation.dir, "hub.db"));
  let clock = 1000;
  const log = new EventLog(db, () => (clock += 1));
  const session = createSession(db, { host: "box", harness: "pi", cwd: "/work" }, 500);
  return { log, session, db };
}

type Message = Extract<SessionEvent, { type: "message" }>;

const said = (text: string, id = "m1"): Message => ({
  type: "message",
  id,
  role: "assistant",
  text,
});

const delta = (text: string, messageId = "m1"): SessionEvent => ({
  type: "delta",
  messageId,
  text,
});

describe("appending", () => {
  it("numbers from one per session, and stamps the time it is given", () => {
    const { log, session, db } = fresh();
    const other = createSession(db, { host: "box", harness: "pi", cwd: "/other" });

    expect(log.append(session.id, said("first")).seq).toBe(1);
    expect(log.append(session.id, said("second")).seq).toBe(2);
    expect(log.append(session.id, said("third"), 42).ts).toBe(42);
    // Another session's log is its own sequence.
    expect(log.append(other.id, said("first")).seq).toBe(1);
    expect(log.tail(session.id)).toBe(3);
    expect(log.tail(other.id)).toBe(1);
    expect(log.tail("box:missing" as SessionId)).toBe(0);
    db.close();
  });

  it("stores the event whole, and reads it back as the log holds it", () => {
    const { log, session, db } = fresh();
    const stored = log.append(session.id, said("hello"));
    expect(stored).toEqual({ ...said("hello"), seq: 1, ts: 1001 });
    expect(log.page({ sessionId: session.id }).events).toEqual([stored]);
    db.close();
  });

  it("refuses an event for a session that does not exist", () => {
    const { log, db } = fresh();
    expect(() => log.append("box:missing" as SessionId, said("nowhere"))).toThrow(
      /no such session/,
    );
    db.close();
  });
});

describe("paging", () => {
  it("serves the tail when it is given no cursor", () => {
    const { log, session, db } = fresh();
    for (const text of ["one", "two", "three", "four", "five"]) log.append(session.id, said(text));

    const page = log.page({ sessionId: session.id });
    expect(page.events.map((event) => event.type === "message" && event.text)).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
    ]);
    expect(page).toMatchObject({ tail: 5, older: false, newer: false });
    db.close();
  });

  it("reads forward from a cursor and back from one, saying what is around each page", () => {
    const { log, session, db } = fresh();
    for (const text of ["one", "two", "three", "four", "five"]) log.append(session.id, said(text));

    const forward = log.page({ sessionId: session.id, after: 2, limit: 2 });
    expect(forward.events.map((event) => event.seq)).toEqual([3, 4]);
    expect(forward).toMatchObject({ tail: 5, older: true, newer: true });

    const back = log.page({ sessionId: session.id, before: 4, limit: 2 });
    expect(back.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(back).toMatchObject({ tail: 5, older: true, newer: true });

    const oldest = log.page({ sessionId: session.id, before: 2, limit: 2 });
    expect(oldest.events.map((event) => event.seq)).toEqual([1]);
    expect(oldest).toMatchObject({ older: false, newer: true });
    db.close();
  });

  it("bounds the tail page and both edges of the log", () => {
    const { log, session, db } = fresh();
    for (const text of ["one", "two", "three", "four", "five"]) log.append(session.id, said(text));

    // A tail page is the newest events, and says there is more above it.
    const tail = log.page({ sessionId: session.id, limit: 2 });
    expect(tail.events.map((event) => event.seq)).toEqual([4, 5]);
    expect(tail).toMatchObject({ tail: 5, older: true, newer: false });

    // A cursor past the tail is an empty page, not an error: a client may poll ahead.
    const ahead = log.page({ sessionId: session.id, after: 99 });
    expect(ahead.events).toEqual([]);
    expect(ahead).toMatchObject({ tail: 5, older: false, newer: false });

    // Nothing is before the first event.
    const start = log.page({ sessionId: session.id, before: 1 });
    expect(start.events).toEqual([]);
    expect(start).toMatchObject({ older: false, newer: false });
    db.close();
  });

  it("clamps a page to the most a client may ask for, and refuses a nonsensical one", () => {
    const { log, session, db } = fresh();
    log.commit(
      session.id,
      Array.from({ length: MAX_PAGE + 1 }, (_, index) => ({ event: said(`event ${index}`) })),
    );

    const page = log.page({ sessionId: session.id });
    expect(page.events).toHaveLength(DEFAULT_PAGE);
    expect(page.older).toBe(true);
    expect(log.page({ sessionId: session.id, limit: MAX_PAGE * 2 }).events).toHaveLength(MAX_PAGE);
    expect(() => log.page({ sessionId: session.id, limit: 0 })).toThrow(/bad limit/);
    expect(() => log.page({ sessionId: "box:missing" as SessionId })).toThrow(/no such session/);
    db.close();
  });
});

describe("translating a batch", () => {
  it("stores the events and moves the raw offset in one go", () => {
    const { log, session, db } = fresh();
    const stored = log.commit(
      session.id,
      [
        { event: said("the prompt", "u1"), ts: 7000 },
        { event: { type: "status", status: "running" } },
      ],
      { rawOffset: 900 },
    );

    expect(stored.map((event) => event.seq)).toEqual([1, 2]);
    expect(stored[0]?.ts).toBe(7000);
    expect(getSession(db, session.id)?.rawOffset).toBe(900);
    db.close();
  });

  it("leaves the offset where it was when the batch cannot be stored", () => {
    const { log, session, db } = fresh();
    const unreadable = {
      type: "message",
      id: "u1",
      role: "user",
      get text(): string {
        throw new Error("boom");
      },
    } as unknown as SessionEvent;

    expect(() => log.commit(session.id, [{ event: unreadable }], { rawOffset: 900 })).toThrow(
      "boom",
    );
    expect(getSession(db, session.id)?.rawOffset).toBe(0);
    expect(log.page({ sessionId: session.id }).events).toEqual([]);
    db.close();
  });

  it("refuses a batch whose offset would move backwards", () => {
    const { log, session, db } = fresh();
    log.commit(session.id, [{ event: said("one") }], { rawOffset: 500 });

    // A stale read, or a repeat, would append out of raw order and make a reindex mint new numbers.
    expect(() => log.commit(session.id, [{ event: said("two") }], { rawOffset: 400 })).toThrow(
      /must not move backwards/,
    );
    expect(log.tail(session.id)).toBe(1);
    expect(getSession(db, session.id)?.rawOffset).toBe(500);
    db.close();
  });

  it("stores events against a checkpoint that stays put, and truncates back to it", () => {
    const { log, session, db } = fresh();
    log.commit(session.id, [{ event: said("the turn starts") }], { rawOffset: 120 });
    // A message still streaming holds the offset where it started, so the deltas it emits are
    // stored against a checkpoint a resume will translate again (ADR 0027).
    log.commit(session.id, [{ event: delta("half", "m120") }], { rawOffset: 120 });
    log.commit(session.id, [{ event: delta(" a sen", "m120") }], { rawOffset: 120 });

    const row = getSession(db, session.id);
    expect(row?.rawOffset).toBe(120);
    // The checkpoint's `seq` is the last one minted before the frames it points at.
    expect(row?.rawSeq).toBe(1);
    expect(row?.seqHigh).toBe(3);

    // Adoption drops what the frames from the checkpoint on produced, and nothing before it.
    expect(log.truncate(session.id, row?.rawSeq ?? 0)).toBe(2);
    expect(log.page({ sessionId: session.id }).events).toHaveLength(1);
    // A number a client used as a cursor is not handed out again.
    expect(log.append(session.id, said("re-derived")).seq).toBe(4);
    expect(log.tail(session.id)).toBe(4);
    db.close();
  });

  it("closes a turn and advances the offset in the same batch", () => {
    const { log, session, db } = fresh();
    log.append(session.id, delta("half a sen"));
    log.endTurn(
      session.id,
      { type: "message", id: "m1", role: "assistant", text: "half a sentence" },
      { rawOffset: 1024 },
    );
    expect(getSession(db, session.id)?.rawOffset).toBe(1024);
    expect(log.page({ sessionId: session.id }).events.map((event) => event.type)).toEqual([
      "message",
    ]);
    db.close();
  });
  it("does not report deltas it coalesced away in the same batch", () => {
    const { log, session, db } = fresh();
    const stored = log.commit(session.id, [{ event: delta("half") }, { event: delta(" done") }], {
      coalesce: "m1",
    });
    // Neither delta is in the log, so neither may be handed to a follower as if it were.
    expect(stored).toEqual([]);
    expect(log.page({ sessionId: session.id }).events).toEqual([]);
    db.close();
  });

  it("coalesces several messages a batched driver closed at once", () => {
    const { log, session, db } = fresh();
    log.append(session.id, delta("one", "m1"));
    log.append(session.id, delta("two", "m2"));

    const stored = log.commit(
      session.id,
      [
        { event: { type: "message", id: "m1", role: "assistant", text: "one" } },
        { event: { type: "message", id: "m2", role: "assistant", text: "two" } },
      ],
      { coalesce: ["m1", "m2"] },
    );
    expect(stored.map((event) => event.type)).toEqual(["message", "message"]);
    expect(log.page({ sessionId: session.id }).events.map((event) => event.type)).toEqual([
      "message",
      "message",
    ]);
    db.close();
  });

  it("clears a session and rewinds the offset, so reindex can reproduce it", () => {
    const { log, session, db } = fresh();
    log.commit(session.id, [{ event: said("the first pass") }], { rawOffset: 700 });

    log.clear(session.id);
    rewindRawOffset(db, session.id, 0);

    expect(log.page({ sessionId: session.id }).events).toEqual([]);
    expect(log.search(session.id, "first")).toEqual([]);
    expect(log.tail(session.id)).toBe(0);
    expect(getSession(db, session.id)?.rawOffset).toBe(0);
    // Translation is a pure function of the raw log, so the second pass mints the same numbers.
    expect(log.append(session.id, said("the first pass")).seq).toBe(1);
    db.close();
  });
});

describe("ending a turn", () => {
  it("writes the message at a new seq and deletes the deltas that streamed into it", () => {
    const { log, session, db } = fresh();
    log.append(session.id, said("the question", "u1"));
    log.append(session.id, delta("the "));
    log.append(session.id, { type: "thinking", messageId: "m1", text: "hmm" });
    log.append(session.id, delta("answer"));

    const message = log.endTurn(session.id, {
      type: "message",
      id: "m1",
      role: "assistant",
      text: "the answer",
      thinking: "hmm",
    });

    // The coalesced message takes a new seq rather than the last delta's, so no cursor moves back.
    expect(message.seq).toBe(5);
    expect(log.tail(session.id)).toBe(5);
    // A hole: the client resumes with `seq > after`, never `after + 1` (ADR 0022).
    expect(log.page({ sessionId: session.id, after: 1 }).events.map((event) => event.seq)).toEqual([
      5,
    ]);
    expect(log.page({ sessionId: session.id, before: 5 }).events.map((event) => event.seq)).toEqual(
      [1],
    );
    db.close();
  });

  it("closes only the message it is given", () => {
    const { log, session, db } = fresh();
    log.append(session.id, delta("one", "m1"));
    log.append(session.id, delta("two", "m2"));
    log.endTurn(session.id, { type: "message", id: "m1", role: "assistant", text: "one" });

    const kept = log.page({ sessionId: session.id }).events;
    expect(kept.map((event) => event.type)).toEqual(["delta", "message"]);
    expect((kept[0] as Extract<SessionEvent, { type: "delta" }>).messageId).toBe("m2");
    db.close();
  });

  it("leaves the turn alone when the message cannot be stored", () => {
    const { log, session, db } = fresh();
    log.append(session.id, delta("kept"));
    const unreadable = {
      type: "message",
      id: "m1",
      role: "assistant",
      get text(): string {
        throw new Error("boom");
      },
    } as unknown as Extract<SessionEvent, { type: "message" }>;

    expect(() => log.endTurn(session.id, unreadable)).toThrow("boom");
    // One transaction over both writes: the deltas are still there and no message landed.
    expect(log.page({ sessionId: session.id }).events.map((event) => event.type)).toEqual([
      "delta",
    ]);
    db.close();
  });
});

describe("searching", () => {
  it("finds a finished turn by its message, once, and forgets its deltas", () => {
    const { log, session, db } = fresh();
    log.append(session.id, delta("a coalesced turn arrives"));
    log.append(session.id, delta(" in pieces"));
    log.endTurn(session.id, said("a coalesced turn arrives in pieces"));

    const hits = log.search(session.id, "coalesced");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.type).toBe("message");
    // Newest first: the second message at 4, the first at 3.
    log.append(session.id, said("another coalesced thing", "m2"));
    expect(log.search(session.id, "coalesced").map((event) => event.seq)).toEqual([4, 3]);
    db.close();
  });

  it("finds what a tool printed and what a notice said", () => {
    const { log, session, db } = fresh();
    log.append(session.id, {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "git status --porcelain" },
      status: "ok",
      result: "nothing to commit, working tree clean",
    });
    log.append(session.id, { type: "notice", level: "warning", message: "build refused" });

    expect(log.search(session.id, "porcelain")).toHaveLength(1);
    expect(log.search(session.id, "clean")).toHaveLength(1);
    expect(log.search(session.id, "refused")).toHaveLength(1);
    expect(log.search(session.id, "absent")).toHaveLength(0);
    db.close();
  });

  it("finds a stderr line, but indexes only the head of a very long one", () => {
    const { log, session, db } = fresh();
    log.append(session.id, {
      type: "raw",
      stream: "stderr",
      text: `Warning: extension failed to load\n${"noise ".repeat(1000)}TAILMARK`,
    });
    // The line a person needs is findable; the megabytes after it are in the event, not the index.
    expect(log.search(session.id, "extension failed")).toHaveLength(1);
    expect(log.search(session.id, "TAILMARK")).toHaveLength(0);
    db.close();
  });

  it("keeps each session's search to itself", () => {
    const { log, session, db } = fresh();
    const other = createSession(db, { host: "box", harness: "pi", cwd: "/other" });
    log.append(session.id, said("the secret word"));
    log.append(other.id, said("the secret word"));
    expect(log.search(session.id, "secret").map((event: StoredEvent) => event.seq)).toEqual([1]);
    db.close();
  });

  it("takes a deleted session's events and search hits with it", () => {
    const { log, session, db } = fresh();
    log.append(session.id, said("the secret word"));
    db.prepare("delete from session where id = ?").run(session.id);

    expect(db.prepare("select count(*) as count from event").get()).toEqual({ count: 0 });
    // The cascade fires the delete trigger; a stale FTS row would collide on a reused rowid and
    // break every later append, so this is pinned rather than assumed.
    expect(db.prepare("select count(*) as count from event_fts").get()).toEqual({ count: 0 });
    const next = createSession(db, { host: "box", harness: "pi", cwd: "/next" });
    expect(log.append(next.id, said("still works")).seq).toBe(1);
    db.close();
  });

  it("treats punctuation and quotes as words, and asks nothing of an empty query", () => {
    const { log, session, db } = fresh();
    log.append(session.id, said('what? (now) "quoted" AND or'));
    expect(log.search(session.id, "what? (now)")).toHaveLength(1);
    expect(log.search(session.id, '"quoted"')).toHaveLength(1);
    // Operators and unbalanced quotes come from a person, so they are searched for, not obeyed.
    expect(() => log.search(session.id, 'x" OR "*" NEAR(')).not.toThrow();
    // A token of nothing but punctuation would be a phrase of no tokens, which FTS5 refuses.
    expect(log.search(session.id, "???")).toEqual([]);
    expect(log.search(session.id, "   ")).toEqual([]);
    expect(() => log.search("box:missing" as SessionId, "anything")).toThrow(/no such session/);
    db.close();
  });
});

describe("usage totals", () => {
  it("sums every token field the log's usage events carried", () => {
    const { log, session, db } = fresh();
    expect(log.usageTotals(session.id)).toBeUndefined();
    log.append(session.id, {
      type: "usage",
      input: 2,
      output: 19,
      cacheRead: 18570,
      cacheWrite: 0,
    });
    log.append(session.id, { type: "usage", input: 4, output: 8, cacheRead: 10, cacheWrite: 30 });
    expect(log.usageTotals(session.id)).toEqual({
      input: 6,
      output: 27,
      cacheRead: 18580,
      cacheWrite: 30,
    });
    db.close();
  });

  it("takes the newest running cost when a harness reports one", () => {
    const { log, session, db } = fresh();
    log.append(session.id, { type: "usage", sessionCostUsd: 0.1459 });
    log.append(session.id, { type: "usage", input: 2, output: 4, sessionCostUsd: 0.2019 });
    expect(log.usageTotals(session.id)).toEqual({ input: 2, output: 4, costUsd: 0.2019 });
    db.close();
  });

  it("keeps the spend from before a harness restart when the running total drops", () => {
    const { log, session, db } = fresh();
    log.append(session.id, { type: "usage", input: 10, sessionCostUsd: 0.5 });
    log.append(session.id, { type: "usage", input: 3, sessionCostUsd: 0.1 });
    expect(log.usageTotals(session.id)).toEqual({ input: 13, costUsd: 0.6 });

    // A second restart adds to what the earlier processes spent rather than replacing it.
    log.append(session.id, { type: "usage", input: 1, sessionCostUsd: 0.05 });
    expect(log.usageTotals(session.id)).toEqual({ input: 14, costUsd: 0.65 });
    db.close();
  });

  it("sums per-event costs when the harness reports no running total", () => {
    const { log, session, db } = fresh();
    log.append(session.id, { type: "usage", input: 10, output: 2, costUsd: 0.002 });
    log.append(session.id, { type: "usage", input: 11, output: 3, costUsd: 0.004 });
    expect(log.usageTotals(session.id)).toEqual({
      input: 21,
      output: 5,
      costUsd: 0.006,
    });
    db.close();
  });

  it("keeps the running total when a later report carries only a per-event cost", () => {
    const { log, session, db } = fresh();
    log.append(session.id, { type: "usage", costUsd: 0.004 });
    log.append(session.id, { type: "usage", sessionCostUsd: 0.2 });
    log.append(session.id, { type: "usage", costUsd: 0.01 });
    expect(log.usageTotals(session.id)?.costUsd).toBe(0.2);
    db.close();
  });

  it("leaves out a token field no report carried", () => {
    const { log, session, db } = fresh();
    log.append(session.id, { type: "usage", input: 5 });
    expect(log.usageTotals(session.id)).toEqual({ input: 5 });
    db.close();
  });

  it("keeps each session's totals to itself", () => {
    const { log, session, db } = fresh();
    const other = createSession(db, { host: "box", harness: "pi", cwd: "/other" });
    log.append(session.id, { type: "usage", input: 10 });
    log.append(other.id, { type: "usage", input: 3 });
    expect(log.usageTotals(session.id)).toEqual({ input: 10 });
    expect(log.usageTotals(other.id)).toEqual({ input: 3 });
    db.close();
  });
});
