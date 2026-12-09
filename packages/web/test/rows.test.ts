import type { SessionEvent, StoredEvent } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { buildRows } from "../src/lib/rows.ts";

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
