import { describe, expect, expectTypeOf, it } from "vitest";
import {
  CAPABILITIES,
  type Capability,
  type ClientCommand,
  type CreateSessionRequest,
  type HubFrame,
  isCapability,
  isSessionEventType,
  isThinkingLevel,
  SESSION_EVENT_TYPES,
  type SessionEvent,
  type SessionEventType,
  type SessionInfo,
  type StoredEvent,
  summarizeArgs,
  THINKING_LEVELS,
} from "../src/index.ts";

describe("capabilities", () => {
  it("are the design's list, with no duplicates", () => {
    expect(new Set(CAPABILITIES).size).toBe(CAPABILITIES.length);
    expect(CAPABILITIES).toHaveLength(14);
    expect(isCapability("steer")).toBe(true);
    expect(isCapability("pi")).toBe(false);
  });

  it("are what the client branches on: a harness name is an open string", () => {
    expectTypeOf<SessionInfo["capabilities"]>().toEqualTypeOf<Capability[]>();
    expectTypeOf<SessionInfo["harness"]>().toEqualTypeOf<string>();
    expectTypeOf<CreateSessionRequest["harness"]>().toEqualTypeOf<string>();
  });

  it("leave per-harness values to the harness", () => {
    expectTypeOf<SessionInfo["mode"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Extract<ClientCommand, { type: "mode" }>["mode"]>().toEqualTypeOf<string>();
    expectTypeOf<Extract<SessionEvent, { type: "limits" }>["provider"]>().toEqualTypeOf<string>();
  });
});

describe("session events", () => {
  it("list every kind exactly once", () => {
    expect(new Set(SESSION_EVENT_TYPES).size).toBe(SESSION_EVENT_TYPES.length);
    expectTypeOf<(typeof SESSION_EVENT_TYPES)[number]>().toEqualTypeOf<SessionEventType>();
    expect(isSessionEventType("tool")).toBe(true);
    expect(isSessionEventType("queue")).toBe(false);
  });

  it("never include live state or device notifications, so the log cannot replay them", () => {
    for (const live of ["session", "queue", "notify", "replay-begin", "replay-end"]) {
      expect(isSessionEventType(live)).toBe(false);
    }
    expectTypeOf<Extract<SessionEvent, { type: "queue" }>>().toBeNever();
    expectTypeOf<Extract<SessionEvent, { type: "session" }>>().toBeNever();
    expectTypeOf<Extract<SessionEvent, { type: "notify" }>>().toBeNever();
    // @ts-expect-error a queue snapshot is a frame, never a stored event
    const stored: StoredEvent = { type: "queue", sessionId: "h:x", items: [], seq: 1, ts: 0 };
    expect(stored).toBeDefined();
  });

  it("carry a seq on every stored event", () => {
    expectTypeOf<StoredEvent["seq"]>().toEqualTypeOf<number>();
    expectTypeOf<Extract<HubFrame, { type: "event" }>["event"]>().toEqualTypeOf<StoredEvent>();
  });

  it("let a tool call settle without its args", () => {
    // Announced with args, then settled under the same id with none.
    const announced: SessionEvent = {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "ls" },
      status: "running",
    };
    const settled: SessionEvent = {
      type: "tool",
      id: "t1",
      name: "bash",
      status: "ok",
      result: "a\nb",
    };
    expect([announced, settled].map((event) => "args" in event)).toEqual([true, false]);
  });
});

describe("thinking levels", () => {
  it("refuse a level outside the list instead of clamping it", () => {
    for (const level of THINKING_LEVELS) expect(isThinkingLevel(level)).toBe(true);
    for (const level of ["minimal", "max", "HIGH", "", null]) {
      expect(isThinkingLevel(level)).toBe(false);
    }
  });
});

describe("summarizeArgs", () => {
  it("flattens whitespace to one line", () => {
    expect(summarizeArgs("a\n  b\tc ")).toBe("a b c");
    expect(summarizeArgs({ command: "git status" })).toBe('{"command":"git status"}');
  });

  it("caps the summary so an unbounded argument cannot blow up a row", () => {
    const out = summarizeArgs("x".repeat(10_000), 50);
    expect(out).toBe(`${"x".repeat(50)}…`);
  });

  it("survives values JSON cannot encode", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(summarizeArgs(cyclic)).toBe("[object Object]");
    expect(summarizeArgs(undefined)).toBe("undefined");
  });
});
