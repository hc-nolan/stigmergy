// A stand-in for the claude companion: the process under the relay that owns the Agent SDK's
// query and speaks JSON lines on stdin/stdout. It fakes the companion, not the `claude` CLI
// under it, because the companion's output is what the raw log holds and the translator reads.
// Run through `bin/claude-host`; extra behaviour goes in a script (`FAKE_CLAUDE_SCRIPT`).
//
//   claude-host [--cwd <dir>] [--mode <mode>] [--model <id>] [--mcp-config <path>]
//               [--resume <id> [--fork]]
//
// in   {type:"prompt", content}  {type:"permission_response", id, decision, updatedInput?}
//      `updatedInput` merges over the tool's input, which is how a question's answers travel
//      {type:"request", id, method, params}   interrupt, setModel, setPermissionMode, models,
//                                             commands, context, limits
// out  the SDK's records (system, stream_event, assistant, user, result), turn_start and
//      agent_settled around a turn, permission_request / permission_settled,
//      response {id, ok, result | error}, and host_exit when it ends
//
// Built-in turns, chosen by words in the prompt:
//   (any)    "Hello world" streamed, then a result
//   ask      an `AskUserQuestion` request that waits on the operator; the answers come back in
//            `updatedInput` and are echoed in the turn's own words, so a caller can see which
//            option indexes travelled
//   ponder   thinking deltas first
//   bash     a Bash call that waits on a permission_request; allow runs it, anything else
//            denies it, and an interrupt cancels it

import { writeFileSync } from "node:fs";
import { runFake } from "../fake-process.ts";
import { exitAfterFlush } from "../script.ts";
import { FAKE_CLAUDE_ENV, FAKE_CLAUDE_SESSION } from "./env.ts";

type Json = Record<string, unknown>;

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const recordPath = process.env[FAKE_CLAUDE_ENV.record];
if (recordPath) {
  writeFileSync(
    recordPath,
    JSON.stringify({ argv: process.argv.slice(2), env: process.env }, null, 2),
  );
}

const cwd = flag("--cwd") ?? process.cwd();
let mode = flag("--mode") ?? "default";
let model = flag("--model") ?? "fake-sonnet";
const resume = flag("--resume");
const fork = process.argv.includes("--fork");
const sessionId = resume && !fork ? resume : FAKE_CLAUDE_SESSION;

let initialized = false;
let busy = false;
let ids = 0;
let permissions = 0;
let asks = 0;
/**
 * Cards waiting on the operator, by id: what to do once each is answered. A question is answered by
 * `updatedInput` as well as a decision, which is how the SDK carries a questionnaire's answers.
 */
const pending = new Map<string, (decision: string, updatedInput?: Json) => void>();

function out(record: Json): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** A fixed, valid v4 uuid per call, so two runs of a test write the same frames. */
function uuid(): string {
  ids += 1;
  return `00000000-0000-4000-8000-${String(ids).padStart(12, "0")}`;
}

function setBusy(next: boolean): void {
  if (busy === next) return;
  busy = next;
  out({ type: next ? "turn_start" : "agent_settled" });
}

function sdk(record: Json): void {
  out({ ...record, session_id: sessionId, uuid: uuid() });
}

function assistant(content: Json[]): void {
  sdk({
    type: "assistant",
    message: {
      id: `msg-${ids + 1}`,
      role: "assistant",
      model,
      content,
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    parent_tool_use_id: null,
  });
}

function delta(delta: Json): void {
  sdk({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta },
    parent_tool_use_id: null,
  });
}

function result(text: string, subtype = "success"): void {
  sdk({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    duration_ms: 5,
    num_turns: 1,
    result: text,
    total_cost_usd: 0,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  setBusy(false);
}

function settle(id: string, decision: string, updatedInput?: Json): void {
  const resolve = pending.get(id);
  if (!resolve) return;
  pending.delete(id);
  // Told before the turn moves on, so a reader can drop a card nothing waits on any more.
  out({ type: "permission_settled", id, decision });
  resolve(decision, updatedInput);
}

function prompt(content: unknown): void {
  setBusy(true);
  // The CLI says `system/init` only once it holds a user record, so init follows the first
  // prompt, never precedes it.
  if (!initialized) {
    initialized = true;
    sdk({
      type: "system",
      subtype: "init",
      cwd,
      model,
      permissionMode: mode,
      tools: ["Bash", "Read", "Edit"],
      skills: [],
      slash_commands: [],
      apiKeySource: "none",
    });
  }
  const text = typeof content === "string" ? content : JSON.stringify(content);
  const ponder = text.includes("ponder");
  if (ponder) {
    for (const thinking of ["weighing ", "it up"]) delta({ type: "thinking_delta", thinking });
  }
  for (const piece of ["Hello ", "world"]) delta({ type: "text_delta", text: piece });
  assistant([
    ...(ponder ? [{ type: "thinking", thinking: "weighing it up", signature: "" }] : []),
    { type: "text", text: "Hello world" },
  ]);
  if (text.includes("ask")) {
    ask();
    return;
  }
  if (!text.includes("bash")) {
    result("Hello world");
    return;
  }
  const toolUseId = `toolu-${uuid().slice(-4)}`;
  const input = { command: "ls" };
  assistant([{ type: "tool_use", id: toolUseId, name: "Bash", input }]);
  permissions += 1;
  const permission = `perm-${permissions}`;
  pending.set(permission, (decision) => {
    if (decision === "cancelled") return;
    const allowed = decision === "allow" || decision === "allow-always";
    sdk({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolUseId,
            content: allowed ? "a.txt" : "Denied by the operator",
            is_error: !allowed,
          },
        ],
      },
      parent_tool_use_id: null,
    });
    assistant([{ type: "text", text: allowed ? "Listed." : "Not allowed." }]);
    result(allowed ? "Listed." : "Not allowed.");
  });
  out({
    type: "permission_request",
    id: permission,
    tool: "Bash",
    input,
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow" }],
  });
}

/**
 * An `AskUserQuestion` request: the same callback a permission goes through, so the translator has
 * to tell the two apart by the tool's own shape (ADR 0032). It echoes the answers frame it was
 * handed — index-keyed, `q0=o1` — because rewriting those into the question text is the real
 * companion's work and not the fake's; a caller can see which indexes travelled.
 */
function ask(): void {
  asks += 1;
  const id = `ask-${asks}`;
  const input = {
    questions: [
      {
        question: "Which way should this go?",
        header: "Route",
        options: [
          { label: "Through the hub", description: "The long way, and the one that holds." },
          { label: "Straight down", description: "Faster, and nothing to read afterwards." },
        ],
      },
      {
        question: "What should it keep?",
        header: "Notes",
        multiSelect: true,
        options: [{ label: "Nothing" }, { label: "One thing" }, { label: "Everything" }],
      },
      {
        // No options at all: a question only the operator's own words can answer.
        question: "Anything to add?",
        header: "Extra",
        options: [],
      },
    ],
  };
  const toolUseId = `toolu-${uuid().slice(-4)}`;
  assistant([{ type: "tool_use", id: toolUseId, name: "AskUserQuestion", input }]);
  pending.set(id, (decision, updatedInput) => {
    // Cancelling sends no answers at all: the turn goes on without one, which is what a denial
    // does to the tool at a desk too.
    const answers = (updatedInput?.answers ?? {}) as Json;
    const said = Object.entries(answers)
      .map(([question, answer]) => `${question}=${String(answer)}`)
      .join(", ");
    const words = said === "" || decision === "cancelled" ? "Not answered." : `Answered: ${said}`;
    sdk({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUseId, content: words }],
      },
      parent_tool_use_id: null,
    });
    assistant([{ type: "text", text: words }]);
    result(words);
  });
  out({ type: "permission_request", id, tool: "AskUserQuestion", input });
}

function request(frame: Json): void {
  const id = frame.id;
  const params = (frame.params ?? {}) as Json;
  const ok = (value: unknown = null): void =>
    out({ type: "response", id, ok: true, result: value });
  const fail = (error: string): void => out({ type: "response", id, ok: false, error });
  switch (frame.method) {
    case "interrupt":
      for (const key of [...pending.keys()]) settle(key, "cancelled");
      setBusy(false);
      ok();
      return;
    case "setModel":
      model = typeof params.value === "string" && params.value ? params.value : "fake-sonnet";
      ok();
      return;
    case "setPermissionMode":
      if (typeof params.mode !== "string" || params.mode.length === 0) {
        fail(`unknown permission mode: ${String(params.mode)}`);
        return;
      }
      mode = params.mode;
      ok();
      // The CLI reports a mode change itself too: the second writer a caller has to reconcile.
      sdk({ type: "system", subtype: "status", permissionMode: mode });
      return;
    case "models":
      ok([
        { value: "default", displayName: "Default", description: "The fake's default" },
        { value: "fake-opus", displayName: "Fake Opus", description: "A larger fake" },
      ]);
      return;
    case "commands":
      ok([{ name: "fake-skill", description: "A skill the fake knows", argumentHint: "" }]);
      return;
    case "context":
      ok({ totalTokens: 1200, maxTokens: 200000, percentage: 0.6 });
      return;
    case "limits":
      // Experimental in the SDK: absent, which a caller must handle.
      ok(null);
      return;
    default:
      fail(`unknown request: ${String(frame.method)}`);
  }
}

function handle(frame: Json): void {
  if (frame.type === "prompt") prompt(frame.content);
  else if (frame.type === "permission_response") {
    settle(
      String(frame.id),
      typeof frame.decision === "string" ? frame.decision : "deny",
      frame.updatedInput === undefined ? undefined : (frame.updatedInput as Json),
    );
  } else if (frame.type === "request") request(frame);
}

function end(): void {
  for (const key of [...pending.keys()]) settle(key, "cancelled");
  setBusy(false);
  out({ type: "host_exit" });
}

// The relay closes stdin, or signals, only when it is stopping the session.
// Exit only once the settling frames are written: stdout to a pipe can be asynchronous.
process.on("SIGTERM", () => {
  end();
  void exitAfterFlush(0);
});

runFake({ scriptEnv: FAKE_CLAUDE_ENV.script, handle, onEnd: end });
