import type { SessionEvent, StoredEvent } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { buildRows, latestUsage } from "../src/lib/rows.ts";

// The fold from events to rows, where two events become one line. A page, a live frame and a
// replay all hold the same events, so what a reader sees is decided here and nowhere else.

let seq = 0;

/** One event as the log would hold it: the next `seq`, and a `ts` nothing here reads. */
function stored(event: SessionEvent): StoredEvent {
  seq += 1;
  return { ...event, seq, ts: seq } as StoredEvent;
}

describe("a streamed message", () => {
  it("replaces the deltas and thinking that streamed into it", () => {
    const rows = buildRows([
      stored({ type: "thinking", messageId: "m1", text: "weighing " }),
      stored({ type: "thinking", messageId: "m1", text: "it up" }),
      stored({ type: "delta", messageId: "m1", text: "Hello " }),
      stored({ type: "delta", messageId: "m1", text: "world" }),
      stored({ type: "message", id: "m1", role: "assistant", text: "Hello world" }),
    ]);

    // The message is the same content once, not three times: the deltas are gone (ADR 0017).
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "message", text: "Hello world" });
  });

  it("keeps the deltas of a message that has not landed, and of another message", () => {
    const rows = buildRows([
      stored({ type: "delta", messageId: "m1", text: "still " }),
      stored({ type: "delta", messageId: "m2", text: "streaming" }),
    ]);

    expect(rows.map((row) => row.type)).toEqual(["streaming", "streaming"]);
  });
});

describe("a tool call", () => {
  it("is one row: the args it was announced with, and the status it settled at", () => {
    const rows = buildRows([
      stored({ type: "tool", id: "t1", name: "bash", args: { command: "ls" }, status: "running" }),
      stored({
        type: "tool",
        id: "t1",
        name: "bash",
        status: "ok",
        result: "a.txt",
        durationMs: 12,
      }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "tool",
      name: "bash",
      status: "ok",
      // The second event carries no args, and a reader keeps the ones it already has.
      args: '{"command":"ls"}',
      result: "a.txt",
      durationMs: 12,
    });
  });
});

describe("a permission card", () => {
  it("is answered by the resolution that names it", () => {
    const rows = buildRows([
      stored({ type: "permission", id: "ui1", kind: "select", title: "Allow?", options: [] }),
      stored({ type: "permission-resolved", id: "ui1", decision: "Allow" }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "permission", decision: "Allow" });
  });

  it("resolves the newest card when a harness reuses an id", () => {
    const rows = buildRows([
      stored({ type: "permission", id: "ui1", kind: "select", title: "first" }),
      stored({ type: "permission-resolved", id: "ui1", decision: "Allow" }),
      stored({ type: "permission", id: "ui1", kind: "select", title: "second" }),
    ]);

    expect(rows.map((row) => (row.type === "permission" ? row.decision : undefined))).toEqual([
      "Allow",
      undefined,
    ]);
  });
});

describe("a question card", () => {
  const ASKED: SessionEvent = {
    type: "question",
    id: "q1",
    questions: [
      { question: "Which way?", header: "Route", options: [{ label: "Left" }, { label: "Right" }] },
      { question: "Anything else?", options: [] },
    ],
  };

  it("carries the questions it was raised with, and stays open", () => {
    const rows = buildRows([stored(ASKED)]);

    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row?.type !== "question") throw new Error("a question row");
    expect(row.closed).toBe(false);
    expect(row.decision).toBeUndefined();
    expect(row.refusal).toBeUndefined();
    // Every question, in the order the card carried them: an answer is keyed by that index.
    expect(row.card.questions.map((question) => question.question)).toEqual([
      "Which way?",
      "Anything else?",
    ]);
  });

  it("closes on the resolution a harness sends, because a questionnaire settles like a permission", () => {
    const rows = buildRows([
      stored(ASKED),
      stored({ type: "permission-resolved", id: "q1", decision: "allow" }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "question", closed: true, decision: "allow" });
  });

  it("closes on `question-closed`, which carries no verdict at all", () => {
    const rows = buildRows([stored(ASKED), stored({ type: "question-closed", id: "q1" })]);

    const row = rows[0];
    if (row?.type !== "question") throw new Error("a question row");
    expect(row.closed).toBe(true);
    // Closed without a word about what was answered, which the card has to say honestly.
    expect(row.decision).toBeUndefined();
  });

  it("reopens with the reason when an answer is refused", () => {
    const refused = buildRows([
      stored(ASKED),
      stored({ type: "question-result", id: "q1", ok: false, reason: "a shape it will not take" }),
    ]);
    expect(refused[0]).toMatchObject({
      type: "question",
      closed: false,
      refusal: "a shape it will not take",
    });

    // A refusal with no words still says it was refused, rather than reopening silently.
    const quiet = buildRows([
      stored(ASKED),
      stored({ type: "question-result", id: "q1", ok: false }),
    ]);
    expect(quiet[0]).toMatchObject({ type: "question", refusal: "no reason given" });
  });

  it("is still open after an accepted answer, until the harness settles it", () => {
    const rows = buildRows([
      stored(ASKED),
      stored({ type: "question-result", id: "q1", ok: true }),
    ]);

    // `ok` says the hub took the command; the agent has not answered the question yet (ADR 0010).
    expect(rows[0]).toMatchObject({ type: "question", closed: false });
  });

  it("resolves the newest card when a harness reuses an id", () => {
    const rows = buildRows([
      stored(ASKED),
      stored({ type: "permission-resolved", id: "q1", decision: "allow" }),
      stored(ASKED),
    ]);

    expect(rows.map((row) => (row.type === "question" ? row.closed : undefined))).toEqual([
      true,
      false,
    ]);
  });
});

describe("a notice that may be sent again", () => {
  it("is shown once, at its newest copy", () => {
    const rows = buildRows([
      stored({ type: "notice", level: "info", message: "reconnecting", id: "n1" }),
      stored({ type: "message", id: "u1", role: "user", text: "hello" }),
      stored({ type: "notice", level: "info", message: "reconnecting", id: "n1" }),
    ]);

    expect(rows.map((row) => row.type)).toEqual(["message", "notice"]);
  });
});

describe("a usage row", () => {
  it("carries the cached tokens a row would otherwise hide", () => {
    const rows = buildRows([
      stored({
        type: "usage",
        input: 2,
        output: 19,
        cacheRead: 18570,
        cacheWrite: 0,
      }),
    ]);

    // The cached tokens are most of what the turn cost, so a row that dropped them would show the
    // cheap part and hide the rest (STIG-88).
    expect(rows[0]).toMatchObject({
      type: "usage",
      input: 2,
      output: 19,
      cacheRead: 18570,
      cacheWrite: 0,
    });
  });

  it("differences a cumulative cost, and says nothing for the first one it holds", () => {
    const rows = buildRows([
      stored({ type: "usage", input: 2, output: 19, sessionCostUsd: 0.1459 }),
      stored({ type: "usage", input: 2, output: 8, sessionCostUsd: 0.1888 }),
      stored({ type: "usage", input: 2, output: 4, sessionCostUsd: 0.2019 }),
    ]);

    const usage = rows.map((row) => (row.type === "usage" ? row : undefined));
    // The cumulative figure is the session's whole spend; only its growth is this turn's. The
    // earliest row a client holds cannot know what came before it, so it claims no price at all.
    expect(usage[0]).toMatchObject({ sessionUsd: 0.1459 });
    expect(usage[0]?.costUsd).toBeUndefined();
    expect(usage[1]?.costUsd).toBeCloseTo(0.0429, 6);
    expect(usage[1]?.sessionUsd).toBe(0.1888);
    expect(usage[2]?.costUsd).toBeCloseTo(0.0131, 6);
  });

  it("takes a per-message cost as it is, because it is not a running total", () => {
    const rows = buildRows([
      stored({ type: "usage", input: 10, output: 2, costUsd: 0.1 }),
      stored({ type: "usage", input: 5, output: 3, costUsd: 0.2 }),
    ]);

    expect(rows.map((row) => (row.type === "usage" ? row.costUsd : undefined))).toEqual([0.1, 0.2]);
    expect(rows.map((row) => (row.type === "usage" ? row.sessionUsd : undefined))).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("claims no price for a cumulative figure that fell", () => {
    // A harness that restarts its session reports a smaller total than the one before it; the
    // difference is negative and is not a turn's cost.
    const rows = buildRows([
      stored({ type: "usage", sessionCostUsd: 0.5 }),
      stored({ type: "usage", sessionCostUsd: 0.01 }),
    ]);

    expect(rows[1]).toMatchObject({ sessionUsd: 0.01 });
    expect((rows[1] as { costUsd?: number }).costUsd).toBeUndefined();
  });

  it("differences from the fallen figure once it has fallen", () => {
    // The row that claimed nothing must still be what the next one subtracts: a stale high-water
    // mark would price the following turn as most of a session.
    const rows = buildRows([
      stored({ type: "usage", sessionCostUsd: 0.5 }),
      stored({ type: "usage", sessionCostUsd: 0.01 }),
      stored({ type: "usage", sessionCostUsd: 0.03 }),
    ]);

    expect(rows.map((row) => (row.type === "usage" ? row.costUsd : undefined))).toEqual([
      undefined,
      undefined,
      expect.closeTo(0.02, 6),
    ]);
  });

  it("takes the event's own cost over the running total when a frame reports both", () => {
    const rows = buildRows([
      stored({ type: "usage", costUsd: 0.004, sessionCostUsd: 0.2 }),
      stored({ type: "usage", sessionCostUsd: 0.21 }),
    ]);

    // One event never means two prices: its own figure is the one it reported for itself.
    expect(rows[0]).toMatchObject({ costUsd: 0.004, sessionUsd: 0.2 });
    expect((rows[1] as { costUsd?: number }).costUsd).toBeCloseTo(0.01, 6);
  });
});

describe("the transcript", () => {
  it("keeps `seq` order, and keys each row by the event it came from", () => {
    const events = [
      stored({ type: "status", status: "running" }),
      stored({ type: "message", id: "u9", role: "user", text: "hello" }),
      stored({ type: "status", status: "idle" }),
    ];

    const rows = buildRows(events);

    // The key is the event's `seq`, so a row the reader is looking at survives its neighbours
    // changing: a message landing replaces the deltas above it, not the row they were in.
    expect(rows.map((row) => row.key)).toEqual(events.map((event) => String(event.seq)));
    expect(rows.map((row) => row.type)).toEqual(["status", "message", "status"]);
  });
});

describe("the newest usage", () => {
  it("takes each figure from the newest event that carried it, and sums nothing", () => {
    const usage = latestUsage(
      buildRows([
        stored({ type: "usage", input: 5, output: 50, sessionCostUsd: 0.1 }),
        stored({ type: "context", used: 1000, window: 200000 }),
        stored({ type: "usage", input: 2, output: 19, sessionCostUsd: 0.2 }),
        stored({ type: "context", used: 4000, window: 200000 }),
        // A report without a running total leaves the last one standing.
        stored({ type: "usage", input: 1, output: 3 }),
      ]),
    );

    expect(usage.last).toMatchObject({ input: 1, output: 3 });
    expect(usage.sessionUsd).toBe(0.2);
    expect(usage.context).toEqual({ used: 4000, window: 200000 });
  });

  it("reports nothing when no event did", () => {
    expect(
      latestUsage(buildRows([stored({ type: "message", role: "user", id: "u", text: "hi" })])),
    ).toEqual({});
  });
});
