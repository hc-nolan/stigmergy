import type { LivePatch, RawChunk, RawRecord, SessionEvent } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import {
  initialTranslateState,
  type TranslatedEvent,
  type TranslateState,
  translate,
} from "../src/index.ts";

// The translator as what it is: a pure function over records. Every test feeds frames and reads
// events; nothing here spawns an agent or reads a clock.

function record(kind: "in" | "out" | "err", value: unknown, ts = 1000): RawRecord {
  return {
    ts,
    dir: kind,
    data: typeof value === "string" ? value : JSON.stringify(value),
  };
}

function chunk(offset: number, value: RawRecord): RawChunk {
  return { offset, next: offset + 40, record: value };
}

interface Run {
  events: TranslatedEvent[];
  coalesce: string[][];
  /** What each chunk said about the session itself, rather than about the conversation. */
  lives: LivePatch[];
  /** The checkpoint each chunk left behind: what a resume would start from. */
  offsets: number[];
  state: TranslateState;
}

function run(chunks: RawChunk[], state: TranslateState = initialTranslateState()): Run {
  const events: TranslatedEvent[] = [];
  const coalesce: string[][] = [];
  const lives: LivePatch[] = [];
  const offsets: number[] = [];
  let current = state;
  for (const item of chunks) {
    const translation = translate(current, item);
    events.push(...translation.events);
    if (translation.coalesce !== undefined) coalesce.push(translation.coalesce);
    if (translation.live !== undefined) lives.push(translation.live);
    offsets.push(translation.safeOffset);
    current = translation.state;
  }
  return { events, coalesce, lives, offsets, state: current };
}

/** The last word on anything: what the session is, as the frames so far reported it. */
const live = (lives: LivePatch[]): LivePatch => Object.assign({}, ...lives);

const lines = (events: TranslatedEvent[]): SessionEvent[] => events.map((item) => item.event);
const types = (events: TranslatedEvent[]): string[] => lines(events).map((event) => event.type);

describe("a turn", () => {
  it("echoes the prompt the hub wrote, before the agent answers", () => {
    const { events } = run([
      chunk(0, record("in", { type: "prompt", message: "hello there" })),
      chunk(40, record("out", { type: "turn_start" })),
    ]);

    const [message, status] = lines(events);
    expect(message).toEqual({ type: "message", id: "u0", role: "user", text: "hello there" });
    expect(status).toMatchObject({ type: "status", status: "running", since: 1000 });
  });

  it("keeps the images a prompt carried, words or none, so the transcript can show them", () => {
    const png = { type: "image", data: "AA==", mimeType: "image/png" };
    const { events } = run([
      chunk(0, record("in", { type: "prompt", message: "why is this red?", images: [png] })),
      chunk(40, record("in", { type: "follow_up", message: "", images: [png] })),
      // A log from before the hub typed each block still reads back.
      chunk(
        80,
        record("in", {
          type: "prompt",
          message: "",
          images: [{ data: "AA==", mimeType: "image/png" }],
        }),
      ),
    ]);

    const images = [{ data: "AA==", mimeType: "image/png" }];
    expect(lines(events).filter((event) => event.type === "message")).toEqual([
      { type: "message", id: "u0", role: "user", text: "why is this red?", images },
      expect.objectContaining({ role: "user", text: "", images }),
      expect.objectContaining({ role: "user", text: "", images }),
    ]);
  });

  it("streams deltas into the message its message_end writes", () => {
    const { events, coalesce } = run([
      chunk(
        0,
        record("out", { type: "message_start", message: { role: "assistant", content: [] } }),
      ),
      chunk(
        40,
        record("out", {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "Hello " },
        }),
      ),
      chunk(
        80,
        record("out", {
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
        }),
      ),
      chunk(
        120,
        record("out", {
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "hmm" },
              { type: "text", text: "Hello world" },
            ],
            usage: { input: 100, output: 12, cost: { total: 0.5 } },
          },
        }),
      ),
      chunk(160, record("out", { type: "agent_end", messages: [], willRetry: false })),
      chunk(200, record("out", { type: "agent_settled", aborted: false })),
    ]);

    const [delta, thinking] = lines(events);
    expect(delta).toEqual({ type: "delta", messageId: "m0", text: "Hello " });
    expect(thinking).toEqual({ type: "thinking", messageId: "m0", text: "hmm" });

    expect(coalesce).toEqual([["m0"]]);
    expect(lines(events)).toContainEqual({
      type: "message",
      id: "m0",
      role: "assistant",
      text: "Hello world",
      thinking: "hmm",
    });
    // The turn's numbers land when the turn settles, not per message.
    expect(lines(events)).toContainEqual({
      type: "usage",
      input: 100,
      output: 12,
      costUsd: 0.5,
    });
    expect(lines(events).at(-1)).toEqual({ type: "status", status: "idle" });
  });

  it("opens the message at its first delta when message_start never arrived", () => {
    const { events, coalesce } = run([
      chunk(
        40,
        record("out", {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "no start" },
        }),
      ),
      chunk(
        80,
        record("out", { type: "message_end", message: { role: "assistant", content: "no start" } }),
      ),
    ]);

    expect(lines(events)[0]).toEqual({ type: "delta", messageId: "m40", text: "no start" });
    expect(lines(events)[1]).toMatchObject({ type: "message", id: "m40", text: "no start" });
    expect(coalesce).toEqual([["m40"]]);
  });

  it("stays running after agent_end, which is a low-level run and not the turn", () => {
    const { events } = run([
      chunk(0, record("out", { type: "agent_start" })),
      chunk(40, record("out", { type: "turn_start" })),
      chunk(80, record("out", { type: "agent_end", messages: [], willRetry: false })),
    ]);

    // One running status: pi emits both starts, and both would be permanent rows.
    expect(types(events)).toEqual(["status"]);
    expect(lines(events)[0]).toMatchObject({ type: "status", status: "running" });
  });

  it("says so when a run is retried, and settles the turn only on agent_settled", () => {
    const { events } = run([
      chunk(0, record("out", { type: "turn_start" })),
      chunk(40, record("out", { type: "agent_end", messages: [], willRetry: true })),
      chunk(80, record("out", { type: "auto_retry_start", errorMessage: "529 overloaded" })),
      chunk(120, record("out", { type: "auto_retry_end", success: false, finalError: "gave up" })),
      chunk(160, record("out", { type: "agent_settled", aborted: false })),
    ]);

    expect(lines(events)).toEqual([
      expect.objectContaining({ type: "status", status: "running" }),
      { type: "notice", level: "warning", message: "the run ended and will be retried" },
      { type: "notice", level: "warning", message: "retrying: 529 overloaded" },
      { type: "notice", level: "error", message: "gave up" },
      { type: "status", status: "idle" },
    ]);
  });

  it("does not show an empty message, and explains why a reply failed", () => {
    const toolOnly = run([
      chunk(
        0,
        record("out", {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", name: "bash" }],
            stopReason: "toolUse",
          },
        }),
      ),
    ]);
    // Nothing to read, so nothing is written — but its deltas still go with the id.
    expect(toolOnly.events).toEqual([]);
    expect(toolOnly.coalesce).toEqual([["m0"]]);

    const failed = run([
      chunk(
        0,
        record("out", {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "529 overloaded",
          },
        }),
      ),
    ]);
    expect(lines(failed.events)).toEqual([
      { type: "notice", level: "error", message: "529 overloaded" },
    ]);
  });

  it("writes usage for each message, so nothing is accumulated across messages", () => {
    const message = (usage: unknown) =>
      record("out", {
        type: "message_end",
        message: { role: "assistant", content: "ok", usage },
      });
    const { events } = run([
      chunk(0, message({ input: 10, output: 2, cost: { total: 0.1 } })),
      chunk(40, message({ input: 5, output: 3, cost: { total: 0.2 } })),
      chunk(80, record("out", { type: "agent_settled" })),
    ]);

    // A turn's cost is the sum of the usage events in it — a number a client can add up, and one a
    // rebuilt translator never has to remember (ADR 0027).
    const usage = lines(events).filter((event) => event.type === "usage");
    expect(usage).toEqual([
      { type: "usage", input: 10, output: 2, costUsd: 0.1 },
      { type: "usage", input: 5, output: 3, costUsd: 0.2 },
    ]);
  });

  it("carries the cached prompt tokens, which the plain counts would hide", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "message_end",
          message: {
            role: "assistant",
            content: "ok",
            usage: {
              input: 2,
              output: 19,
              cacheRead: 18570,
              cacheWrite: 0,
              cost: { total: 0.0391 },
            },
          },
        }),
      ),
    ]);

    // pi reports them separately, so the protocol's row can show them without a harness's name
    // anywhere in the client (STIG-88): `input` alone is the cheap part of a cached session.
    expect(lines(events).find((event) => event.type === "usage")).toEqual({
      type: "usage",
      input: 2,
      output: 19,
      cacheRead: 18570,
      cacheWrite: 0,
      costUsd: 0.0391,
    });
  });

  it("does not store the agent's echo of the user's message", () => {
    const { events } = run([
      chunk(0, record("out", { type: "message_start", message: { role: "user", content: "hi" } })),
      chunk(40, record("out", { type: "message_end", message: { role: "user", content: "hi" } })),
    ]);
    expect(events).toEqual([]);
  });
});

describe("tools", () => {
  it("announces a call with its args and settles it with its result", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "bash",
          args: { command: "ls" },
        }),
      ),
      chunk(
        40,
        record("out", {
          type: "tool_execution_end",
          toolCallId: "t1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "a.txt" }] },
          isError: false,
          durationMs: 12,
        }),
      ),
    ]);

    expect(lines(events)).toEqual([
      { type: "tool", id: "t1", name: "bash", status: "running", args: { command: "ls" } },
      {
        type: "tool",
        id: "t1",
        name: "bash",
        status: "ok",
        result: "a.txt",
        durationMs: 12,
      },
    ]);
  });

  it("reports a failed call as an error", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "tool_execution_end",
          toolCallId: "t1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "boom" }] },
          isError: true,
        }),
      ),
    ]);
    expect(lines(events)[0]).toMatchObject({ type: "tool", status: "error", result: "boom" });
  });

  it("stores a repeated subagent snapshot once", () => {
    const snapshot = (tokens: number) =>
      record("out", {
        type: "tool_execution_update",
        toolCallId: "s1",
        toolName: "subagent",
        partialResult: {
          content: [{ type: "text", text: "(running...)" }],
          details: {
            progress: [
              {
                agent: "scout",
                status: "running",
                currentTool: "bash",
                currentToolArgs: { command: "ls /tmp" },
                toolCount: 2,
                tokens,
                durationMs: 3000,
                recentOutput: ["exploring", "/tmp"],
              },
            ],
          },
        },
      });

    const { events } = run([
      chunk(0, snapshot(1200)),
      chunk(40, snapshot(1200)),
      chunk(80, snapshot(2100)),
    ]);
    const toolEvents = lines(events);
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]).toMatchObject({
      type: "tool",
      id: "s1",
      status: "running",
      subagents: [
        {
          agent: "scout",
          status: "running",
          tool: "bash",
          toolArgs: '{"command":"ls /tmp"}',
          toolCount: 2,
          tokens: 1200,
          durationMs: 3000,
          output: "exploring\n/tmp",
        },
      ],
    });
    expect(toolEvents[1]).toMatchObject({ subagents: [{ tokens: 2100 }] });
  });

  it("takes the plan from the todo tool, and not from another tool's tasks", () => {
    const result = (tasks: unknown) => ({
      type: "tool_execution_end",
      toolCallId: "x1",
      toolName: "todo",
      result: { content: [{ type: "text", text: "ok" }], details: { tasks } },
      isError: false,
    });

    const plan = run([
      chunk(
        0,
        record(
          "out",
          result([
            { subject: "read the code", status: "completed" },
            { subject: "write the fix", status: "in_progress" },
            { subject: "dropped", status: "deleted" },
          ]),
        ),
      ),
    ]);
    expect(lines(plan.events)[0]).toMatchObject({
      todos: [
        { subject: "read the code", status: "completed" },
        { subject: "write the fix", status: "in_progress" },
      ],
    });

    const cleared = run([chunk(0, record("out", result([])))]);
    expect(lines(cleared.events)[0]).toMatchObject({ todos: [] });

    // A different tool with an empty `tasks` field is not a plan the operator edits.
    const other = run([
      chunk(
        0,
        record("out", {
          type: "tool_execution_end",
          toolCallId: "w1",
          toolName: "weather",
          result: { content: [], details: { tasks: [] } },
          isError: false,
        }),
      ),
    ]);
    expect(lines(other.events)[0]).not.toHaveProperty("todos");
  });
});

describe("dialogs and notices", () => {
  it("gives each dialog method the card that can answer it", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "extension_ui_request",
          id: "ui1",
          method: "select",
          title: "Allow dangerous command?",
          options: ["Allow", "Block"],
          timeout: 10000,
        }),
      ),
      chunk(
        40,
        record("out", {
          type: "extension_ui_request",
          id: "ui2",
          method: "editor",
          title: "Edit some text",
          prefill: "Line 1",
        }),
      ),
      chunk(
        80,
        record("out", {
          type: "extension_ui_request",
          id: "ui3",
          method: "notify",
          message: "Command blocked",
          notifyType: "warning",
        }),
      ),
      chunk(120, record("out", { type: "extension_ui_request", id: "ui4", method: "setStatus" })),
      chunk(
        140,
        record("out", { type: "extension_ui_request", id: "ui6", method: "set_editor_text" }),
      ),
      chunk(
        160,
        record("out", {
          type: "extension_ui_request",
          id: "ui5",
          method: "hologram",
          title: "New",
        }),
      ),
    ]);

    expect(lines(events)).toEqual([
      {
        type: "permission",
        id: "ui1",
        kind: "select",
        title: "Allow dangerous command?",
        options: [
          { value: "Allow", label: "Allow" },
          { value: "Block", label: "Block" },
        ],
        timeoutMs: 10000,
      },
      { type: "permission", id: "ui2", kind: "editor", title: "Edit some text", prefill: "Line 1" },
      { type: "notice", level: "warning", message: "Command blocked" },
      // setStatus is live state, not a transcript line; an unknown method is reported.
      { type: "desk-prompt", id: "ui5", kind: "custom", title: "New" },
    ]);
  });

  it("pins the checkpoint while a desk prompt is open, and closes it when the turn ends", () => {
    // A dialog only the host's screen can answer blocks the turn, and pi never says what was chosen
    // there: the turn ending is the only signal that the dialog is gone. Left open it would sit in
    // the transcript for the rest of the session, holding the session out of the idle sweep too
    // (ADR 0030, 0031).
    const ran = run([
      chunk(0, record("out", { type: "turn_start" })),
      chunk(
        40,
        record("out", {
          type: "extension_ui_request",
          id: "ui9",
          method: "user_editor",
          title: "New",
        }),
      ),
      chunk(80, record("out", { type: "agent_settled", aborted: false })),
    ]);

    expect(lines(ran.events)).toEqual([
      { type: "status", status: "running", since: 1000 },
      { type: "desk-prompt", id: "ui9", kind: "custom", title: "New" },
      { type: "desk-prompt-closed", id: "ui9" },
      { type: "status", status: "idle" },
    ]);
    // Pinned at the frame that raised it while it is open, and free again once the turn ends: a
    // resume from there re-reads the frame that named the id.
    expect(ran.offsets[1]).toBe(40);
    expect(ran.offsets[2]).toBe(120);
  });

  it("closes a desk prompt when the agent exits without one", () => {
    // A dialog is not answered just because the process died: an operator who killed the agent, or
    // an agent that crashed mid-dialog, leaves a card that must still stop being open (ADR 0031).
    const ran = run([
      chunk(0, record("out", { type: "extension_ui_request", id: "ui9", method: "user_editor" })),
      chunk(40, { ts: 6, exit: { code: 0, signal: null } }),
    ]);

    expect(lines(ran.events)).toEqual([
      { type: "desk-prompt", id: "ui9", kind: "custom" },
      { type: "desk-prompt-closed", id: "ui9" },
      { type: "status", status: "exited" },
    ]);
    expect(ran.state.desk).toBeUndefined();
    expect(ran.state.deskAt).toBeUndefined();
  });

  it("reports a response for a desk id as closing it, not as a resolved permission", () => {
    // Nobody writes this today — the hub never answers a desk prompt — but if something did, naming
    // a permission card that never existed would be a lie in the transcript.
    const ran = run([
      chunk(0, record("out", { type: "extension_ui_request", id: "ui9", method: "user_editor" })),
      chunk(40, record("in", { type: "extension_ui_response", id: "ui9", value: "done" })),
      chunk(80, record("in", { type: "extension_ui_response", id: "ui1", value: "Allow" })),
    ]);
    expect(lines(ran.events)).toEqual([
      { type: "desk-prompt", id: "ui9", kind: "custom" },
      { type: "desk-prompt-closed", id: "ui9" },
      { type: "permission-resolved", id: "ui1", decision: "Allow" },
    ]);
  });

  it("stores the operator's answer from the input, not the agent's echo", () => {
    const { events } = run([
      chunk(0, record("in", { type: "extension_ui_response", id: "ui1", value: "Allow" })),
      chunk(40, record("in", { type: "extension_ui_response", id: "ui2", cancelled: true })),
      chunk(80, record("in", { type: "extension_ui_response", id: "ui3", confirmed: false })),
      chunk(120, record("out", { type: "extension_ui_response", id: "ui1", value: "Allow" })),
    ]);

    expect(lines(events)).toEqual([
      { type: "permission-resolved", id: "ui1", decision: "Allow" },
      { type: "permission-resolved", id: "ui2", decision: "cancelled" },
      { type: "permission-resolved", id: "ui3", decision: "declined" },
    ]);
  });
});

describe("the rest of the log", () => {
  it("keeps stderr as a raw line, and says so when the agent failed", () => {
    const { events } = run([
      chunk(0, record("err", "Warning: an extension failed to load", 5)),
      chunk(40, { ts: 6, exit: { code: 0, signal: null } }),
      chunk(80, { ts: 7, exit: { code: 2, signal: null } }),
    ]);

    expect(lines(events)[0]).toEqual({
      type: "raw",
      stream: "stderr",
      text: "Warning: an extension failed to load",
    });
    expect(lines(events).filter((event) => event.type === "notice")).toEqual([
      { type: "notice", level: "error", message: "the agent exited with code 2" },
    ]);
    expect(types(events).filter((type) => type === "status")).toEqual(["status", "status"]);
  });

  it("reports context pressure and a thinking level as they are reported", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: 4,
          command: "get_session_stats",
          success: true,
          data: { contextUsage: { tokens: 1200, contextWindow: 200000 } },
        }),
      ),
      chunk(40, record("out", { type: "thinking_level_changed", level: "low" })),
    ]);

    expect(lines(events)).toEqual([
      { type: "context", used: 1200, window: 200000 },
      { type: "status", status: "starting", detail: "thinking level low" },
    ]);
  });

  it("joins a frame split across records, text or base64", () => {
    const line = JSON.stringify({
      type: "extension_ui_request",
      id: "ui1",
      method: "notify",
      message: "split",
    });
    const half = Math.floor(line.length / 2);
    const { events } = run([
      chunk(0, { ts: 1, dir: "out", data: line.slice(0, half), more: true }),
      chunk(40, { ts: 1, dir: "out", data: line.slice(half) }),
      chunk(80, {
        ts: 2,
        dir: "err",
        data: Buffer.from("second line").toString("base64"),
        encoding: "base64",
        more: true,
      }),
      chunk(120, {
        ts: 2,
        dir: "err",
        data: Buffer.from(" kept").toString("base64"),
        encoding: "base64",
      }),
    ]);

    expect(lines(events)).toEqual([
      { type: "notice", level: "info", message: "split" },
      { type: "raw", stream: "stderr", text: "second line kept" },
    ]);
  });

  it("holds the offset back while a frame is still arriving", () => {
    const line = JSON.stringify({ type: "extension_ui_request", id: "ui1", method: "notify" });
    const half = Math.floor(line.length / 2);

    const first = translate(
      initialTranslateState(),
      chunk(0, {
        ts: 1,
        dir: "out",
        data: line.slice(0, half),
        more: true,
      }),
    );
    // Persisting 40 would resume in the middle of a line; the part's own offset is the boundary.
    expect(first.safeOffset).toBe(0);
    expect(first.events).toEqual([]);

    const second = translate(first.state, chunk(40, { ts: 1, dir: "out", data: line.slice(half) }));
    // The frame is whole now, so the record's own `next` is a boundary again.
    expect(second.safeOffset).toBe(80);
    expect(second.events).toHaveLength(1);
  });

  it("holds a frame that completed after one still arriving", () => {
    const longLine = JSON.stringify({
      type: "extension_ui_request",
      id: "ui1",
      method: "notify",
      message: "long",
    });
    const half = Math.floor(longLine.length / 2);
    const stderr = record("err", "Warning: an extension failed to load", 2);

    // The stderr line completes while the stdout frame is half-read. Emitting it now would leave a
    // hole at offset 0 that a resume re-reads, so it waits behind the unfinished frame.
    const opening = translate(
      initialTranslateState(),
      chunk(0, {
        ts: 1,
        dir: "out",
        data: longLine.slice(0, half),
        more: true,
      }),
    );
    const interleaved = translate(opening.state, chunk(40, stderr));
    expect(interleaved.events).toEqual([]);
    // The offset was already 0 and stays there: a driver persists nothing, and a restart re-reads.
    expect(interleaved.safeOffset).toBe(0);

    // When the stdout frame completes, both frames are emitted in offset order.
    const completed = translate(
      interleaved.state,
      chunk(80, { ts: 1, dir: "out", data: longLine.slice(half) }),
    );
    expect(completed.events.map((item) => item.event.type)).toEqual(["notice", "raw"]);
    expect(completed.safeOffset).toBe(120);
  });

  it("releases what a half-written line blocked when the agent dies", () => {
    const line = JSON.stringify({ type: "extension_ui_request", id: "ui1", method: "notify" });
    const opening = translate(
      initialTranslateState(),
      chunk(0, {
        ts: 1,
        dir: "out",
        data: line.slice(0, 10),
        more: true,
      }),
    );
    const interleaved = translate(opening.state, chunk(40, record("err", "Warning: died", 2)));
    expect(interleaved.events).toEqual([]);

    const exited = translate(
      interleaved.state,
      chunk(80, { ts: 3, exit: { code: 1, signal: null } }),
    );
    // The half-written line is not a frame; the stderr line behind it is, and the failure is said.
    expect(exited.events.map((item) => item.event)).toEqual([
      { type: "raw", stream: "stderr", text: "Warning: died" },
      { type: "status", status: "exited" },
      { type: "notice", level: "error", message: "the agent exited with code 1" },
    ]);
    expect(exited.safeOffset).toBe(120);
  });

  it("says when the agent refused a command the operator sent", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: 1,
          command: "prompt",
          success: false,
          error: "agent is streaming",
        }),
      ),
    ]);
    expect(lines(events)).toEqual([
      { type: "notice", level: "warning", message: "agent is streaming" },
    ]);
  });

  it("reports a reply cut off at the limit, and an aborted turn", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "message_end",
          message: { role: "assistant", content: "half a sen", stopReason: "length" },
        }),
      ),
      chunk(40, record("out", { type: "agent_settled", aborted: true })),
    ]);

    expect(lines(events)).toEqual([
      { type: "message", id: "m0", role: "assistant", text: "half a sen" },
      { type: "notice", level: "warning", message: "the reply was cut off at the limit" },
      { type: "notice", level: "info", message: "the turn was aborted" },
      { type: "status", status: "idle" },
    ]);
  });

  it("translates the same log the same way twice, ids included", () => {
    const chunks = [
      chunk(0, record("in", { type: "prompt", message: "go" })),
      chunk(40, record("out", { type: "message_start", message: { role: "assistant" } })),
      chunk(
        80,
        record("out", {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "ok" },
        }),
      ),
      chunk(
        120,
        record("out", { type: "message_end", message: { role: "assistant", content: "ok" } }),
      ),
    ];
    expect(run(chunks)).toEqual(run(chunks));
  });
});

describe("what the agent says it is", () => {
  it("reads the model list as the values the model command takes", () => {
    const { lives, events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "models",
          command: "get_available_models",
          success: true,
          data: {
            models: [
              { provider: "fake", id: "fake-model", name: "Fake Model" },
              { provider: "fake", id: "other-model", name: "Other" },
              { provider: "fake", name: "no id: not a choice" },
            ],
          },
        }),
      ),
    ]);

    expect(live(lives).models).toEqual([
      { value: "fake/fake-model", label: "Fake Model", provider: "fake" },
      { value: "fake/other-model", label: "Other", provider: "fake" },
    ]);
    // Picker contents are live state, not transcript lines (ADR 0037).
    expect(events).toEqual([]);
  });

  it("reads the command list with where each command comes from", () => {
    const { lives, events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "commands",
          command: "get_commands",
          success: true,
          data: {
            commands: [
              { name: "skill:audit", description: "Full security audit", source: "skill" },
              { name: "fix-tests", source: "prompt" },
              { description: "no name: not a command" },
            ],
          },
        }),
      ),
    ]);

    expect(live(lives).commands).toEqual([
      { name: "skill:audit", description: "Full security audit", source: "skill" },
      { name: "fix-tests", source: "prompt" },
    ]);
    expect(events).toEqual([]);
  });

  it("keeps only the levels this build can offer, in its own order", () => {
    const { lives } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "levels",
          command: "get_available_thinking_levels",
          success: true,
          data: { levels: ["high", "medium", "off", "minimal"] },
        }),
      ),
    ]);

    expect(live(lives).thinkingLevels).toEqual(["off", "medium", "high"]);
  });

  it("reports the model and level a running session is on, from get_state", () => {
    const { lives } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "state",
          command: "get_state",
          success: true,
          data: { model: { provider: "fake", id: "other-model" }, thinkingLevel: "low" },
        }),
      ),
    ]);

    expect(live(lives)).toMatchObject({ model: "fake/other-model", thinkingLevel: "low" });
  });

  it("reports the model the agent settled on, not the one that was asked for", () => {
    const { lives } = run([
      chunk(
        0,
        record("in", { type: "set_model", id: "model", provider: "fake", modelId: "other-model" }),
      ),
      chunk(
        40,
        record("out", {
          type: "response",
          id: "model",
          command: "set_model",
          success: true,
          data: { provider: "fake", id: "fake-model" },
        }),
      ),
    ]);

    expect(lives.at(-1)?.model).toBe("fake/fake-model");
  });

  it("takes the asked-for level when the agent records no change", () => {
    // pi answers a level already in force with a bare success and no `thinking_level_changed`, so
    // the ask, which is in the log, is the only word on it.
    const { lives } = run([
      chunk(0, record("in", { type: "set_thinking_level", id: "thinking", level: "high" })),
      chunk(
        40,
        record("out", {
          type: "response",
          id: "thinking",
          command: "set_thinking_level",
          success: true,
        }),
      ),
    ]);

    expect(lives.at(-1)?.thinkingLevel).toBe("high");
  });

  it("follows the agent's own report of a level change", () => {
    const { lives, events } = run([
      chunk(40, record("out", { type: "thinking_level_changed", level: "low" })),
    ]);

    expect(lives.at(-1)?.thinkingLevel).toBe("low");
    expect(types(events)).toEqual(["status"]);
  });

  it("says nothing about the model when a switch is refused", () => {
    const { lives, events } = run([
      chunk(0, record("in", { type: "set_thinking_level", id: "thinking", level: "xhigh" })),
      chunk(
        40,
        record("out", {
          type: "response",
          id: "thinking",
          command: "set_thinking_level",
          success: false,
          error: "no such level",
        }),
      ),
    ]);

    expect(live(lives).thinkingLevel).toBeUndefined();
    expect(types(events)).toEqual(["notice"]);
  });
});
