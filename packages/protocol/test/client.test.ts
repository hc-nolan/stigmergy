import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type ClientMessage,
  type ClientReply,
  type HubFrame,
  type PermissionKind,
  placeEvent,
  type SessionEvent,
  type StoredEvent,
} from "../src/index.ts";

describe("following a session", () => {
  it("applies anything newer, skips what it already has, and never invents a gap", () => {
    expect(placeEvent(4, 5)).toBe("apply");
    expect(placeEvent(4, 4)).toBe("skip");
    expect(placeEvent(4, 2)).toBe("skip");
    // A coalesced turn deleted its deltas, so the next event is not `last + 1`.
    expect(placeEvent(4, 9)).toBe("apply");
    expect(placeEvent(0, 1)).toBe("apply");
    expect(placeEvent(0, 7)).toBe("apply");
  });

  it("converges when a page and the live follow overlap", () => {
    // A reattach reads a page up to 5 while the follow already delivers 4..7.
    let last = 0;
    const applied: number[] = [];
    for (const seq of [1, 2, 3, 4, 5, 4, 5, 6, 7]) {
      if (placeEvent(last, seq) === "apply") {
        applied.push(seq);
        last = seq;
      }
    }
    expect(applied).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("applies across the hole a finished turn leaves", () => {
    // seq 1-8 were a turn's deltas; the message landed at 9 and the deltas are gone.
    let last = 0;
    const applied: number[] = [];
    for (const seq of [1, 9, 10]) {
      if (placeEvent(last, seq) === "apply") {
        applied.push(seq);
        last = seq;
      }
    }
    expect(applied).toEqual([1, 9, 10]);
  });
});

describe("client envelope", () => {
  it("carries an id on every client message and every reply", () => {
    expectTypeOf<ClientMessage["id"]>().toEqualTypeOf<number>();
    expectTypeOf<ClientReply["id"]>().toEqualTypeOf<number>();
    expectTypeOf<Extract<HubFrame, { type: "page" }>>().toEqualTypeOf<
      Extract<ClientReply, { type: "page" }>
    >();
  });

  it("names every duration in ms", () => {
    expectTypeOf<Extract<SessionEvent, { type: "permission" }>["timeoutMs"]>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<
      Extract<SessionEvent, { type: "permission" }>["kind"]
    >().toEqualTypeOf<PermissionKind>();
  });

  it("keeps every notice send as its own stored event", () => {
    const sends: StoredEvent[] = [
      { type: "notice", level: "info", message: "old", id: "n", seq: 3, ts: 0 },
      { type: "notice", level: "info", message: "new", id: "n", seq: 9, ts: 0 },
    ];
    expect(new Set(sends.map((event) => event.seq)).size).toBe(2);
  });
});
