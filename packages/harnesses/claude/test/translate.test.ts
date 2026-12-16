import type { LivePatch, RawChunk, RawRecord, SessionEvent } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import {
  initialTranslateState,
  type TranslatedEvent,
  type TranslateState,
  translate,
} from "../src/index.ts";

// The translator as what it is: a pure function over records. Every test feeds frames and reads
// events; nothing here spawns an agent or reads a clock. The frames are the ones the companion
// writes (packages/testing/src/fake-claude), so a change on either side shows up here.

function record(dir: "in" | "out" | "err", value: unknown, ts = 1000): RawRecord {
  return {
    ts,
    dir,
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
    if (translation.coalesce !== undefined) coalesce.push([...translation.coalesce]);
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
  it("streams the reply into one message and coalesces it when it ends", () => {
    const { events, coalesce } = run([
      chunk(0, record("out", { type: "turn_start" })),
      chunk(
        40,
        record("out", { type: "system", subtype: "init", session_id: "s1", model: "opus" }),
      ),
      chunk(
        80,
        record("out", {
          type: "stream_event",
          event: { type: "message_start", message: { id: "msg-1" } },
        }),
      ),
      chunk(
        120,
        record("out", {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
        }),
      ),
      chunk(
        160,
        record("out", {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "world" } },
        }),
      ),
      chunk(
        200,
        record("out", {
          type: "assistant",
          message: {
            id: "msg-1",
            content: [{ type: "text", text: "Hello world" }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ),
      chunk(
        240,
        record("out", {
          type: "result",
          subtype: "success",
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.01,
        }),
      ),
      chunk(280, record("out", { type: "agent_settled" })),
    ]);

    // One status to running, one back to idle: `result` and `agent_settled` both end the turn and
    // the second says nothing new. The turn's usage is written once, from the `result` frame: the
    // assistant frame reports its own as it streams and is partial (STIG-88).
    expect(types(events)).toEqual([
      "status",
      "message",
      "delta",
      "delta",
      "message",
      "usage",
      "status",
    ]);
    const [empty, finished] = lines(events).filter(
      (event): event is Extract<SessionEvent, { type: "message" }> => event.type === "message",
    );
    // The message row is opened with the id the deltas carry, then closed with the text they spelled.
    expect(empty).toEqual({ type: "message", id: "msg-1", role: "assistant", text: "" });
    expect(finished).toEqual({
      type: "message",
      id: "msg-1",
      role: "assistant",
      text: "Hello world",
    });
    expect(coalesce).toEqual([["msg-1"]]);
  });

  it("mints a message id from the offset when no frame names one, so a reindex matches", () => {
    const frames = (): ReturnType<typeof run> =>
      run([
        chunk(500, record("out", { type: "stream_event", event: { type: "message_start" } })),
        chunk(
          540,
          record("out", {
            type: "stream_event",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
          }),
        ),
        chunk(
          580,
          record("out", {
            type: "assistant",
            message: { content: [{ type: "text", text: "hi" }] },
          }),
        ),
      ]);

    expect(lines(frames().events).find((event) => event.type === "delta")).toMatchObject({
      messageId: "m500",
    });
    expect(lines(frames().events)).toEqual(lines(frames().events));
  });

  it("pins the checkpoint at the open message until it ends", () => {
    const { offsets } = run([
      chunk(
        0,
        record("out", {
          type: "stream_event",
          event: { type: "message_start", message: { id: "m" } },
        }),
      ),
      chunk(
        40,
        record("out", {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
        }),
      ),
      chunk(
        80,
        record("out", {
          type: "assistant",
          message: { id: "m", content: [{ type: "text", text: "hi" }] },
        }),
      ),
    ]);

    // A resume from inside a streaming message could not mint its id again (ADR 0027).
    expect(offsets).toEqual([0, 0, 120]);
  });

  it("says running and idle once each, however many frames repeat them", () => {
    const { events } = run([
      chunk(0, record("out", { type: "turn_start" })),
      chunk(40, record("out", { type: "result", subtype: "success" })),
      chunk(80, record("out", { type: "agent_settled" })),
      chunk(120, record("out", { type: "agent_settled" })),
    ]);

    expect(types(events)).toEqual(["status", "status"]);
    expect(lines(events).map((event) => (event.type === "status" ? event.status : ""))).toEqual([
      "running",
      "idle",
    ]);
  });
});

describe("what a turn cost", () => {
  const result = (usage: unknown, cost: unknown): RawChunk =>
    chunk(0, record("out", { type: "result", subtype: "success", usage, total_cost_usd: cost }));

  it("is written once per turn, from the result frame, cache tokens included", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "assistant",
          message: {
            id: "msg-1",
            content: [{ type: "text", text: "Got it" }],
            // What the SDK reports while a message streams: two tokens out for a reply that wrote
            // nineteen, and the cache writes it does not mention at all.
            usage: { input_tokens: 2, output_tokens: 2 },
          },
        }),
      ),
      result(
        {
          input_tokens: 2,
          output_tokens: 19,
          cache_creation_input_tokens: 18570,
          cache_read_input_tokens: 0,
        },
        0.1489,
      ),
    ]);

    // The assistant frame's partial is not a row of its own, and the numbers the turn spent are not
    // passed over (STIG-88).
    expect(lines(events).filter((event) => event.type === "usage")).toEqual([
      {
        type: "usage",
        input: 2,
        output: 19,
        cacheRead: 0,
        cacheWrite: 18570,
        sessionCostUsd: 0.1489,
      },
    ]);
  });

  it("carries the session's running total as the frame reports it, not a difference", () => {
    // A difference spans frames, and a value that spans frames is one a rebuilt translator could
    // not recover (ADR 0027). The client differences two of these instead.
    const { events } = run([result({ input_tokens: 2, output_tokens: 4 }, 0.2019)]);

    expect(lines(events)).toEqual([
      { type: "usage", input: 2, output: 4, sessionCostUsd: 0.2019 },
      { type: "status", status: "idle" },
    ]);
  });

  it("writes a cost with no tokens beside it, when the frame reports only that", () => {
    const { events } = run([result(undefined, 0.0125)]);

    expect(lines(events)[0]).toEqual({ type: "usage", sessionCostUsd: 0.0125 });
  });
});

describe("a tool call", () => {
  it("announces the call, then settles it with the result the CLI reports", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "stream_event",
          event: {
            type: "content_block_start",
            content_block: { type: "tool_use", id: "toolu-1", name: "Bash", input: {} },
          },
        }),
      ),
      chunk(
        40,
        record("out", {
          type: "assistant",
          message: {
            id: "msg-1",
            content: [{ type: "tool_use", id: "toolu-1", name: "Bash", input: { command: "ls" } }],
          },
        }),
      ),
      chunk(
        80,
        record("out", {
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu-1", content: "a.txt", is_error: false },
            ],
          },
        }),
      ),
    ]);

    const cards = lines(events).filter(
      (event): event is Extract<SessionEvent, { type: "tool" }> => event.type === "tool",
    );
    expect(cards.map((card) => [card.id, card.status, card.name])).toEqual([
      ["toolu-1", "running", "Bash"],
      ["toolu-1", "running", "Bash"],
      ["toolu-1", "ok", "Bash"],
    ]);
    // The finished message is the first frame that carries the whole input, so the card learns it.
    expect(cards[1]?.args).toEqual({ command: "ls" });
    expect(cards[2]?.result).toBe("a.txt");
  });

  it("shows an agent's own to-do list from its tool call", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "assistant",
          message: {
            id: "m",
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "TodoWrite",
                input: { todos: [{ content: "write the test", status: "in_progress" }] },
              },
            ],
          },
        }),
      ),
    ]);

    const card = lines(events).find(
      (event): event is Extract<SessionEvent, { type: "tool" }> => event.type === "tool",
    );
    expect(card?.todos).toEqual([{ subject: "write the test", status: "in_progress" }]);
  });
});

describe("a permission", () => {
  it("is a card with the choices the CLI offered, and is settled by its own frame", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "permission_request",
          id: "perm-1",
          tool: "Bash",
          input: { command: "ls" },
          suggestions: [{ type: "addRules" }],
        }),
      ),
      chunk(40, record("out", { type: "permission_settled", id: "perm-1", decision: "allow" })),
    ]);

    const [card, settled] = lines(events);
    expect(card).toMatchObject({
      type: "permission",
      id: "perm-1",
      kind: "select",
      title: "Allow Bash?",
      options: [
        { value: "allow", label: "Allow once" },
        { value: "allow-always", label: "Always allow" },
        { value: "deny", label: "Deny" },
      ],
    });
    expect(settled).toEqual({ type: "permission-resolved", id: "perm-1", decision: "allow" });
  });

  it("offers no always-allow when the CLI sent no rules for it", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "permission_request",
          id: "perm-2",
          tool: "Write",
          input: { file_path: "/tmp/x" },
        }),
      ),
    ]);

    expect(lines(events)[0]).toMatchObject({
      options: [
        { value: "allow", label: "Allow once" },
        { value: "deny", label: "Deny" },
      ],
    });
  });
});

describe("a question", () => {
  it("is a question card, not a permission with JSON in it", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "permission_request",
          id: "q-1",
          tool: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "Which database?",
                header: "Database",
                multiSelect: false,
                options: [
                  {
                    label: "Postgres",
                    description: "One server, many tenants",
                    preview: "# schema",
                  },
                  { label: "SQLite", description: "One file" },
                ],
              },
            ],
          },
        }),
      ),
    ]);

    expect(lines(events)).toEqual([
      {
        type: "question",
        id: "q-1",
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "One server, many tenants", preview: "# schema" },
              { label: "SQLite", description: "One file" },
            ],
          },
        ],
      },
    ]);
  });
});

describe("the mode", () => {
  it("is stored when the CLI reports one, and not twice", () => {
    const { events } = run([
      chunk(0, record("out", { type: "system", subtype: "init", permissionMode: "plan" })),
      chunk(40, record("out", { type: "system", subtype: "status", permissionMode: "plan" })),
      chunk(
        80,
        record("out", { type: "system", subtype: "status", permissionMode: "acceptEdits" }),
      ),
    ]);

    const modes = lines(events).filter(
      (event): event is Extract<SessionEvent, { type: "mode" }> => event.type === "mode",
    );
    // Two writers report the mode; the row follows each change, and a repeat is not a change.
    expect(modes.map((event) => event.mode)).toEqual(["plan", "acceptEdits"]);
  });
});

describe("what the hub cannot draw", () => {
  it("names an unknown record once, and keeps showing everything after it", () => {
    const { events } = run([
      chunk(0, record("out", { type: "compact_boundary" })),
      chunk(40, record("out", { type: "compact_boundary" })),
      chunk(
        80,
        record("out", {
          type: "stream_event",
          event: { type: "message_start", message: { id: "m" } },
        }),
      ),
      chunk(
        120,
        record("out", {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "still here" } },
        }),
      ),
    ]);

    const notices = lines(events).filter(
      (event): event is Extract<SessionEvent, { type: "notice" }> => event.type === "notice",
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      level: "info",
      id: "claude-unbridged:compact_boundary",
    });
    expect(types(events).includes("delta")).toBe(true);
  });

  it("reports a companion error as a notice, and the session as failed", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "host_error",
          message: "@anthropic-ai/claude-agent-sdk is not installed for this host",
        }),
      ),
    ]);

    expect(lines(events)).toEqual([
      {
        type: "notice",
        level: "error",
        message: "claude: @anthropic-ai/claude-agent-sdk is not installed for this host",
      },
      {
        type: "status",
        status: "error",
        detail: "@anthropic-ai/claude-agent-sdk is not installed for this host",
      },
    ]);
  });
});

describe("the operator's own turn", () => {
  it("is a row the prompt frame makes, not the CLI's echo of it", () => {
    const { events } = run([
      chunk(0, record("in", { type: "prompt", content: "what is in this repo?" })),
      chunk(40, record("out", { type: "turn_start" })),
    ]);

    // The id comes from the record's offset, so a reindex mints the same one (ADR 0023).
    expect(lines(events)).toEqual([
      { type: "message", id: "u0", role: "user", text: "what is in this repo?" },
      { type: "status", status: "running", since: 1000 },
    ]);
  });

  it("keeps the words of a prompt and the image beside them", () => {
    const { events } = run([
      chunk(
        0,
        record("in", {
          type: "prompt",
          content: [
            { type: "text", text: "why is this red?" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
          ],
        }),
      ),
    ]);

    expect(lines(events)).toEqual([
      {
        type: "message",
        id: "u0",
        role: "user",
        text: "why is this red?",
        images: [{ data: "AA==", mimeType: "image/png" }],
      },
    ]);
  });

  it("keeps a prompt that was an image and no words", () => {
    const { events } = run([
      chunk(
        0,
        record("in", {
          type: "prompt",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
          ],
        }),
      ),
    ]);

    expect(lines(events)).toEqual([
      {
        type: "message",
        id: "u0",
        role: "user",
        text: "",
        images: [{ data: "AA==", mimeType: "image/png" }],
      },
    ]);
  });

  it("draws nothing from a command, which the agent's own settlement answers", () => {
    const { events } = run([
      chunk(0, record("in", { type: "permission_response", id: "p1", decision: "allow" })),
      chunk(
        40,
        record("in", { type: "request", id: "mode", method: "setPermissionMode", params: {} }),
      ),
    ]);

    // No row and no notice: a command this build chose not to draw is not a record it cannot show.
    expect(lines(events)).toEqual([]);
  });
});

describe("the end of a log", () => {
  it("ends the session on the relay's exit record, which is the path the driver takes", () => {
    const ended = translate(initialTranslateState(), {
      offset: 40,
      next: 40,
      record: { ts: 1000, exit: { code: 0, signal: null } },
    });

    expect(lines(ended.events).at(-1)).toEqual({ type: "status", status: "exited" });
    expect(ended.state.status).toBe("exited");
    expect(ended.safeOffset).toBe(40);
  });

  it("says how an agent that failed ended, rather than only that it did", () => {
    const ended = translate(initialTranslateState(), {
      offset: 40,
      next: 40,
      record: { ts: 1000, exit: { code: 2, signal: null } },
    });

    expect(lines(ended.events)).toEqual([
      { type: "status", status: "exited" },
      { type: "notice", level: "error", message: "the agent exited with code 2" },
    ]);
  });

  it("says a turn was cut off when the companion ends in the middle of one", () => {
    const { events } = run([
      chunk(0, record("out", { type: "turn_start" })),
      chunk(40, record("out", { type: "host_exit" })),
    ]);

    // ADR 0032's row: an agent that ends without a `result` did not finish its turn, and going idle
    // without saying so would be the transcript quietly forgetting what it was doing.
    expect(lines(events)).toEqual([
      { type: "status", status: "running", since: 1000 },
      { type: "notice", level: "warning", message: "the agent ended without finishing its turn" },
      { type: "status", status: "idle" },
    ]);
  });

  it("says nothing extra when the companion ends between turns", () => {
    const { events } = run([
      chunk(0, record("out", { type: "turn_start" })),
      chunk(40, record("out", { type: "agent_settled" })),
      chunk(80, record("out", { type: "host_exit" })),
    ]);

    expect(types(events)).toEqual(["status", "status"]);
  });

  it("stores a line on stderr once, as stderr", () => {
    const { events } = run([
      chunk(0, record("err", "boom: the CLI printed this\n")),
      chunk(40, record("out", "not json either")),
    ]);

    expect(lines(events)).toEqual([
      { type: "raw", stream: "stderr", text: "boom: the CLI printed this" },
      { type: "raw", stream: "stdout", text: "not json either" },
    ]);
  });

  it("reports a control the companion refused instead of ignoring it", () => {
    const { events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "mode",
          ok: false,
          error: "unknown permission mode: paisley",
        }),
      ),
      chunk(40, record("out", { type: "response", id: "mode", ok: true, result: null })),
    ]);

    expect(lines(events)).toEqual([
      {
        type: "notice",
        level: "warning",
        message: "claude refused a control: unknown permission mode: paisley",
      },
    ]);
  });
});

describe("what claude says it is", () => {
  it("reports the model the CLI resolved, not the alias that was asked for", () => {
    const { lives } = run([
      chunk(
        0,
        record("out", {
          type: "system",
          subtype: "init",
          session_id: "s1",
          model: "claude-opus-5-5",
        }),
      ),
    ]);

    expect(live(lives).model).toBe("claude-opus-5-5");
  });

  it("reads the SDK's model list with the alias to send and the id it resolves to", () => {
    const { lives, events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "models",
          ok: true,
          result: [
            { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" },
            { value: "sonnet", displayName: "Sonnet" },
            { displayName: "no value: not a choice" },
          ],
        }),
      ),
    ]);

    expect(live(lives).models).toEqual([
      { value: "opus", label: "Opus", resolvedModel: "claude-opus-5-5" },
      { value: "sonnet", label: "Sonnet" },
    ]);
    expect(events).toEqual([]);
  });

  it("reads the SDK's command list for the composer, names without their slash", () => {
    const { lives, events } = run([
      chunk(
        0,
        record("out", {
          type: "response",
          id: "commands",
          ok: true,
          result: [
            { name: "review", description: "Review the diff", argumentHint: "[pr]" },
            { name: "/compact", description: "", argumentHint: "" },
            { description: "no name: not a command" },
          ],
        }),
      ),
    ]);

    expect(live(lives).commands).toEqual([
      { name: "review", description: "Review the diff", argumentHint: "[pr]" },
      { name: "compact" },
    ]);
    expect(events).toEqual([]);
  });

  it("takes an empty command list as the answer, so a list that emptied does not linger", () => {
    const { lives } = run([
      chunk(0, record("out", { type: "response", id: "commands", ok: true, result: [] })),
    ]);
    expect(live(lives).commands).toEqual([]);
  });

  it("takes a model switch as done when the companion says ok, and drops it when refused", () => {
    const asked = chunk(
      0,
      record("in", { type: "request", id: "model", method: "setModel", params: { value: "opus" } }),
    );
    const accepted = run([
      asked,
      chunk(40, record("out", { type: "response", id: "model", ok: true, result: null })),
    ]);
    expect(live(accepted.lives).model).toBe("opus");

    const refused = run([
      asked,
      chunk(
        40,
        record("out", { type: "response", id: "model", ok: false, error: "no such account model" }),
      ),
      chunk(80, record("out", { type: "response", id: "model", ok: true, result: null })),
    ]);
    // The refusal is a notice, and the next success has no ask behind it to confirm.
    expect(types(refused.events)).toEqual(["notice"]);
    expect(live(refused.lives).model).toBeUndefined();
  });
});

describe("a model reported twice", () => {
  it("is news once: a repeat does not re-announce itself and cost the hub a round trip", () => {
    const { lives } = run([
      chunk(0, record("out", { type: "system", subtype: "init", model: "claude-opus-5-5" })),
      chunk(40, record("out", { type: "system", subtype: "status", model: "claude-opus-5-5" })),
    ]);

    expect(lives).toEqual([{ model: "claude-opus-5-5" }]);
  });
});
