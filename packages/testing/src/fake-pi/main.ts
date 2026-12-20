// A stand-in for `pi --mode rpc`: enough of its JSON-lines protocol for a translator to be tested
// against, with no model behind it. Run through `bin/pi`. Behaviour a test needs beyond the
// built-in turns below goes in a script (`FAKE_PI_SCRIPT`, see ../script.ts).
//
// Built-in turns, chosen by words in the prompt (several can combine):
//   (any)            "Hello world", then a `bash` call held on an `extension_ui_request` until
//                    `extension_ui_response`, which ends the turn
//   markdown         a markdown answer instead of "Hello world": a heading, a fence, emphasis, a
//                    link, and a `javascript:` href that a client must not render as a link
//   ponder           thinking deltas before the answer
//   detach           a detached subagent run instead: a receipt, the answer, the turn ends
//   delegate         a subagent run with repeated progress snapshots
//   plan             a todo call whose details carry the list
//   clear the plan   a todo call that empties the list
//   empty weather    a tool whose details hold an empty `tasks` that is not a plan
//   background       an extension's own message, as one plain string
//   desk             a dialog only the host's own screen can answer: raised, then answered there a
//                    moment later, so a client sees both the raised and the closed state
//   usage            the assistant message reports usage after a pause and the turn stays open

import { writeFileSync } from "node:fs";
import { runFake } from "../fake-process.ts";
import { exitAfterFlush } from "../script.ts";
import { FAKE_PI_ENV, FAKE_PI_VERSION } from "./env.ts";

type Json = Record<string, unknown>;

/**
 * An answer with everything the transcript's reader has to survive: a heading, a fence that looks
 * like markdown, emphasis, a link a client may follow, and a href it must refuse to.
 */
/** How long the fake host's "screen" takes to answer its own dialog. */
const DESK_ANSWER_MS = 700;

/** How long a usage-reporting turn streams before its assistant message ends. */
const USAGE_PAUSE_MS = 150;

const MARKDOWN_ANSWER = [
  "## What changed",
  "",
  "A fence, **strong**, *emphasis* and `inline code`.",
  "",
  "```ts",
  "# not a heading, but a comment",
  "const answer = 42;",
  "```",
  "",
  "- one",
  "- two",
  "",
  "A [safe link](https://example.com/x) and a [hostile one](javascript:alert(1)).",
].join("\n");

const env = process.env;

if (process.argv.includes("--version")) {
  process.stdout.write(`${FAKE_PI_VERSION}\n`);
  await exitAfterFlush(0);
}

if (process.argv.includes("--help")) {
  // Text help, like the real one: a caller reads it to learn whether this pi knows
  // `--mcp-config` (an extension's flag, not a stock one) before passing it.
  process.stdout.write(
    `${[
      "Usage: pi [options]",
      "  --mode <mode>                  Output mode: text, json, rpc",
      "Extension CLI Flags:",
      ...(env[FAKE_PI_ENV.noMcpFlag] === "1"
        ? []
        : ["  --mcp-config <value>        Path to MCP config file"]),
    ].join("\n")}\n`,
  );
  await exitAfterFlush(0);
}

// What the fake was started with, for a test that must prove what reached argv and env.
const recordPath = env[FAKE_PI_ENV.record];
if (recordPath) {
  writeFileSync(recordPath, JSON.stringify({ argv: process.argv.slice(2), env }, null, 2));
}

/** This process's own conversation, which is what a real pi's `get_messages` returns. */
const live: unknown[] = [];

function out(record: Json): void {
  if (record.type === "message_end" && record.message) live.push(record.message);
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

// A real pi keeps the name it was started with and reports it from get_state.
let sessionName = flag("--name") ?? "";
let currentModel = { provider: "fake", id: "fake-model", name: "fake-model" };
// `--model provider/id`: a caller that asked for a model must find it here, not the default.
const modelFlag = flag("--model") ?? "";
const slash = modelFlag.indexOf("/");
if (slash > 0) {
  const id = modelFlag.slice(slash + 1);
  currentModel = { provider: modelFlag.slice(0, slash), id, name: id };
}
const MODELS = ["fake-model", "other-model"];
// A model rarely offers every level, so `medium` is left out on purpose: an unsupported level
// has to be refused by the caller, not clamped here.
const LEVELS = ["off", "low", "high"];
let thinkingLevel = LEVELS.includes(env[FAKE_PI_ENV.thinking] ?? "")
  ? (env[FAKE_PI_ENV.thinking] as string)
  : "high";
// From `prompt` until the turn settles: what get_state reports as `isStreaming`.
let streaming = false;

function respond(command: Json, success: boolean, extra: Json = {}): void {
  out({ id: command.id, type: "response", command: command.type, success, ...extra });
}

function echoUser(message: unknown): void {
  out({ type: "message_start", message: { role: "user", content: message } });
  out({ type: "message_end", message: { role: "user", content: message } });
}

function settle(aborted: boolean): void {
  streaming = false;
  out({ type: "agent_settled", aborted });
}

function handle(command: Json): void {
  switch (command.type) {
    case "get_commands":
      respond(command, true, {
        data: {
          commands: [
            { name: "skill:audit", description: "Full security audit", source: "skill" },
            { name: "fix-tests", description: "Fix failing tests", source: "prompt" },
          ],
        },
      });
      return;
    case "get_available_models":
      respond(command, true, {
        data: { models: MODELS.map((id) => ({ provider: "fake", id, name: id })) },
      });
      return;
    case "set_model":
      if (typeof command.modelId === "string" && MODELS.includes(command.modelId)) {
        currentModel = {
          provider: String(command.provider),
          id: command.modelId,
          name: command.modelId,
        };
        respond(command, true, { data: currentModel });
        return;
      }
      respond(command, false, { error: "unknown model" });
      return;
    case "get_available_thinking_levels":
      // Levels come from the model's own thinking map, so a model without one offers none — which
      // is a different answer from "not asked", and the only way a caller can tell is an empty list.
      respond(command, true, {
        data: { levels: currentModel.id === "other-model" ? [] : LEVELS },
      });
      return;
    case "set_thinking_level": {
      // A real pi clamps an unsupported level and reports the clamp, which is why a caller
      // validates before asking.
      const level = LEVELS.includes(String(command.level)) ? String(command.level) : "low";
      if (thinkingLevel !== level) {
        thinkingLevel = level;
        out({ type: "thinking_level_changed", level });
      }
      respond(command, true);
      return;
    }
    case "follow_up":
      respond(command, true, { data: { disposition: "queued" } });
      return;
    case "set_session_name":
      if (typeof command.name === "string" && command.name.length > 0) {
        sessionName = command.name;
        respond(command, true, { data: { name: sessionName } });
        out({ type: "session_info_changed", name: sessionName });
        return;
      }
      respond(command, false, { error: "name is required" });
      return;
    case "get_state":
      respond(command, true, {
        data: {
          model: currentModel,
          sessionId: "fake-session",
          thinkingLevel,
          ...(sessionName ? { sessionName } : {}),
          isStreaming: streaming,
        },
      });
      return;
    case "get_session_stats":
      respond(command, true, {
        data: {
          sessionId: "fake-session",
          contextUsage: { tokens: 1200, contextWindow: 200000, percent: 0.6 },
        },
      });
      return;
    case "get_messages":
      // The live conversation when there is one, else the stored one it was resumed into.
      respond(command, true, { data: { messages: live.length > 0 ? [...live] : STORED } });
      return;
    case "prompt":
      prompt(command);
      return;
    case "extension_ui_response":
      out({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a.txt" }] },
        isError: false,
        durationMs: 12,
      });
      out({ type: "agent_end", messages: [], willRetry: false });
      settle(false);
      return;
    case "abort":
      respond(command, true, { data: {} });
      settle(true);
      return;
    case "steer":
      respond(command, true, { data: { disposition: "queued" } });
      // A real pi writes a steered message into its transcript only when the turn reaches it,
      // so a caller that drew it first sees this copy as a duplicate to recognise.
      echoUser(command.message);
      return;
    default:
      respond(command, false, { error: "unsupported in fixture" });
  }
}

function prompt(command: Json): void {
  const text = String(command.message ?? "");
  const behavior = command.streamingBehavior;
  if (streaming) {
    // Mid-turn, a prompt must say what it is: a steer interrupts the turn, a follow-up waits
    // for it. A bare prompt is refused, as a real pi refuses it.
    if (behavior === "steer") {
      respond(command, true, { data: { disposition: "queued" } });
      echoUser(command.message);
      return;
    }
    if (behavior === "followUp") {
      respond(command, true, { data: { disposition: "queued" } });
      return;
    }
    respond(command, false, {
      error: "agent is streaming: send the prompt with streamingBehavior steer or followUp",
    });
    return;
  }
  respond(command, true, { data: { disposition: "started" } });
  out({ type: "turn_start" });
  streaming = true;
  echoUser(command.message);

  if (text.includes("detach")) {
    detachedRun();
    return;
  }

  out({ type: "message_start", message: { role: "assistant", content: [] } });
  const ponder = text.includes("ponder");
  const markdown = text.includes("markdown");
  const answer = markdown ? MARKDOWN_ANSWER : "Hello world";
  if (ponder) {
    for (const delta of ["weighing ", "it up"]) {
      out({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta },
      });
    }
  }
  // "Hello world" still streams in two deltas, because a test reads that shape; the markdown
  // fixture goes in one piece, because what is under test there is the rendering.
  for (const delta of markdown ? [answer] : ["Hello ", "world"]) {
    out({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
    });
  }
  const endMessage = (): void => {
    out({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          ...(ponder ? [{ type: "thinking", thinking: "weighing it up" }] : []),
          { type: "text", text: answer },
        ],
        ...(text.includes("usage")
          ? {
              usage: {
                input: 100,
                output: 20,
                cacheRead: 1000,
                cacheWrite: 50,
                cost: { total: 0.01 },
              },
            }
          : {}),
      },
    });
  };
  if (text.includes("usage")) {
    // A message that reports usage while the turn stays open: no tool call and no agent end follow.
    setTimeout(endMessage, USAGE_PAUSE_MS);
    return;
  }
  endMessage();
  // A tool call arrives twice: announced with its args here, settled later with none.
  out({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "ls" },
  });
  if (text.includes("delegate")) delegatedRun();
  if (text.includes("plan")) todoCall();
  if (text.includes("clear the plan")) clearedTodo();
  if (text.includes("empty weather")) weather();
  if (text.includes("background")) backgroundReport();
  if (text.includes("desk")) {
    // A method this build does not know is a desk prompt: only the host's own screen can answer it.
    // It is answered there a moment later, which is what a real host dialog does — nothing in the
    // hub can settle it.
    out({
      type: "extension_ui_request",
      id: "ui-desk",
      method: "user_editor",
      title: "Edit on the host's screen",
    });
    // Answered on the host's screen: pi says nothing about the choice, and the turn simply ends.
    setTimeout(() => {
      out({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a.txt" }] },
        isError: false,
        durationMs: 12,
      });
      settle(false);
    }, DESK_ANSWER_MS);
    return;
  }
  // The turn waits on a dialog until the caller answers it.
  out({
    type: "extension_ui_request",
    id: "ui1",
    method: "select",
    title: "Allow dangerous command?",
    options: ["Allow", "Block"],
  });
}

/** The call ends at once with a receipt and the child keeps working; nothing streams. */
function detachedRun(): void {
  const args = { agent: "reviewer", task: "review the commit", async: true };
  out({ type: "message_start", message: { role: "assistant", content: [] } });
  out({ type: "tool_execution_start", toolCallId: "s2", toolName: "subagent", args });
  out({
    type: "tool_execution_end",
    toolCallId: "s2",
    toolName: "subagent",
    args,
    result: {
      content: [{ type: "text", text: "Async: reviewer [run-1]\n\nDetached. Return control now." }],
      details: {
        mode: "single",
        runId: "run-1",
        asyncId: "run-1",
        asyncDir: env[FAKE_PI_ENV.asyncDir],
        results: [],
      },
    },
    isError: false,
    durationMs: 3,
  });
  const answer = "Review running; I'll report when it lands.";
  out({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: answer },
  });
  out({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: answer }] },
  });
  out({ type: "agent_end", messages: [], willRetry: false });
  settle(false);
}

/** The result text stays "(running...)" until the child ends; the details are the live view. */
function delegatedRun(): void {
  const args = { agent: "scout", task: "list /tmp" };
  const running = {
    content: [{ type: "text", text: "(running...)" }],
    details: {
      mode: "single",
      results: [{ index: 0, agent: "scout" }],
      progress: [
        {
          index: 0,
          agent: "scout",
          status: "running",
          currentTool: "bash",
          currentToolArgs: { command: "ls /tmp" },
          toolCount: 2,
          tokens: 1200,
          durationMs: 3000,
          recentOutput: ["exploring", "/tmp"],
        },
      ],
    },
  };
  out({ type: "tool_execution_start", toolCallId: "s1", toolName: "subagent", args });
  // The same snapshot more than once, as a subagent extension sends it several times a second.
  for (let i = 0; i < 2; i += 1) {
    out({
      type: "tool_execution_update",
      toolCallId: "s1",
      toolName: "subagent",
      args,
      partialResult: running,
    });
  }
  out({
    type: "tool_execution_update",
    toolCallId: "s1",
    toolName: "subagent",
    args,
    partialResult: {
      content: [{ type: "text", text: "(running...)" }],
      details: {
        mode: "single",
        results: [],
        progress: [
          {
            agent: "scout",
            status: "completed",
            toolCount: 4,
            tokens: 2100,
            durationMs: 41000,
            recentOutput: ["/tmp has stuff"],
          },
        ],
      },
    },
  });
  out({
    type: "tool_execution_end",
    toolCallId: "s1",
    toolName: "subagent",
    result: {
      content: [{ type: "text", text: "/tmp has stuff" }],
      details: {
        mode: "single",
        results: [{ index: 0, agent: "scout", exitCode: 0 }],
        progress: [],
      },
    },
    isError: false,
    durationMs: 41000,
  });
}

/** The whole list comes back in the result's details. */
function todoCall(): void {
  const args = {
    action: "create",
    tasks: [{ subject: "read the code" }, { subject: "write the fix" }],
  };
  out({ type: "tool_execution_start", toolCallId: "todo1", toolName: "todo", args });
  out({
    type: "tool_execution_end",
    toolCallId: "todo1",
    toolName: "todo",
    args,
    result: {
      content: [
        {
          type: "text",
          text: "Created #1: read the code (pending)\nCreated #2: write the fix (pending)",
        },
      ],
      details: {
        action: "create",
        tasks: [
          { id: 1, subject: "read the code", status: "completed", activeForm: "reading the code" },
          { id: 2, subject: "write the fix", status: "in_progress", activeForm: "writing the fix" },
          { id: 3, subject: "dropped", status: "deleted" },
        ],
      },
    },
    isError: false,
    durationMs: 4,
  });
}

/** A cleared list is still a list: an empty `tasks`. */
function clearedTodo(): void {
  const args = { action: "clear" };
  out({ type: "tool_execution_start", toolCallId: "todo2", toolName: "todo", args });
  out({
    type: "tool_execution_end",
    toolCallId: "todo2",
    toolName: "todo",
    args,
    result: {
      content: [{ type: "text", text: "Cleared 2 todos" }],
      details: { action: "clear", tasks: [] },
    },
    isError: false,
    durationMs: 2,
  });
}

/** A tool nobody should read a plan out of, though its details hold a `tasks`. */
function weather(): void {
  out({ type: "tool_execution_start", toolCallId: "w1", toolName: "weather", args: {} });
  out({
    type: "tool_execution_end",
    toolCallId: "w1",
    toolName: "weather",
    result: { content: [{ type: "text", text: "sunny" }], details: { tasks: [] } },
    isError: false,
    durationMs: 2,
  });
}

/** A background subagent's report: the extension's own message, content a plain string. */
function backgroundReport(): void {
  out({ type: "message_start", message: { role: "custom", content: [] } });
  out({
    type: "message_end",
    message: {
      role: "custom",
      content:
        "Background task completed: **scout**\n\nscout:\n# Code Context\n\n## Command\n`ls /tmp`",
    },
  });
}

/** The stored conversation a resumed session starts from. */
const STORED = [
  { role: "user", content: "earlier question" },
  {
    role: "assistant",
    content: [
      { type: "text", text: "looking first" },
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
      { type: "toolCall", id: "call-2", name: "read", arguments: { path: "gone.ts" } },
      { type: "toolCall", id: "call-3", name: "edit", arguments: { path: "cut.ts" } },
    ],
  },
  {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "a.txt" }],
    isError: false,
    durationMs: 12,
  },
  {
    role: "toolResult",
    toolCallId: "call-2",
    toolName: "read",
    content: [{ type: "text", text: "ENOENT" }],
    isError: true,
  },
  { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
];

// Started last, so everything above is defined before the first line is read.
runFake({ scriptEnv: FAKE_PI_ENV.script, handle });
