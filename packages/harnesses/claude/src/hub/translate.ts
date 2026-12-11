// A claude session's frames into `SessionEvent`s: a pure function of the raw log (ADR 0023, 0032).
//
// No clock, no I/O, no session, no hub: records in, events and the next state out. Everything it
// needs is in the frames, so a reindex replays the whole log through this same function and gets the
// same events, the same ids and the same coalescing (ADR 0022). Ids the frames carry — a permission
// card's uuid, a tool call's `toolu_…`, a message's `msg_…` — are used as they are, which is what
// makes a reindex reproduce them; ids no frame carries are minted from the record's offset.
//
// The vocabulary is the SDK's, forwarded by the companion (ADR 0032): `system`, `stream_event`,
// `assistant`, `user`, `result`, `rate_limit_event`, plus the companion's own `turn_start`,
// `agent_settled`, `permission_request`, `permission_settled`, `skill`, `response`, `host_error` and
// `host_exit`. A record this build does not know becomes one named notice — reported, not invented.

import {
  type LimitWindow,
  type PermissionOption,
  type QuestionData,
  type RawChunk,
  type SessionEvent,
  type SessionStatus,
  summarizeArgs,
  type TranslatedEvent,
} from "@stigmergy-dev/protocol";
import {
  EMPTY_FRAMES,
  type Frame,
  type FramesState,
  flushFrames,
  pushRecord,
  waitingOffset,
} from "./frames.ts";

export type { TranslatedEvent };

type Json = Record<string, unknown>;

const DECISION_ALLOW = "allow";
const DECISION_ALLOW_ALWAYS = "allow-always";
const DECISION_DENY = "deny";

export interface TranslateState {
  /** The frame in progress, per direction. Nothing else about the agent is remembered. */
  frames: FramesState;
  status: SessionStatus;
  /** The assistant message being streamed: the id its deltas carry. */
  message?: string;
  /**
   * The offset the open message started at, which is where the checkpoint has to stay while it
   * streams: its id is minted from that offset when no frame names one, and nothing in a later
   * frame carries it (ADR 0027).
   */
  messageAt?: number;
  /** The tool each call id names, so its result can settle the card with a name (SDK results do
   * not repeat it). */
  tools?: Readonly<Record<string, string>>;
  /** The mode last reported, so the same one is not stored twice. */
  mode?: string;
  /** The account's usage windows so far, keyed by label: one `rate_limit_event` names one window,
   * and a `limits` event carries the set. */
  limits?: Readonly<Record<string, LimitWindow>>;
  /** The record types this build could not bridge, so each is reported once. */
  unbridged?: readonly string[];
}

export function initialTranslateState(): TranslateState {
  return { frames: EMPTY_FRAMES, status: "starting" };
}

export interface Translation {
  state: TranslateState;
  events: TranslatedEvent[];
  /** Message ids whose streaming rows these events replace (ADR 0024). */
  coalesce?: readonly string[];
  /** Where a restart may begin: the frames before this offset are whole, and emitted. */
  safeOffset: number;
}

/** One chunk of the raw log, translated. */
export function translate(state: TranslateState, chunk: RawChunk): Translation {
  const { state: frames, frames: ready } = pushRecord(state.frames, chunk.record, chunk.offset);
  const draft: Draft = {
    events: [],
    coalesce: [],
    status: state.status,
    ...(state.message === undefined ? {} : { message: state.message }),
    ...(state.messageAt === undefined ? {} : { messageAt: state.messageAt }),
    tools: { ...state.tools },
    ...(state.mode === undefined ? {} : { mode: state.mode }),
    limits: { ...state.limits },
    unbridged: [...(state.unbridged ?? [])],
  };

  const ended = "dir" in chunk.record && chunk.record.dir === "err";
  if (ended) {
    // A console line is the agent's stderr: searchable, and the only place a failing extension or
    // MCP server says why.
    const text = "dir" in chunk.record ? String(chunk.record.data) : "";
    if (text.length > 0)
      draft.events.push({ ts: chunk.record.ts, event: { type: "raw", stream: "stderr", text } });
  }
  for (const frame of ready) onFrame(draft, frame);

  return {
    state: {
      frames,
      status: draft.status,
      ...(draft.message === undefined ? {} : { message: draft.message }),
      ...(draft.messageAt === undefined ? {} : { messageAt: draft.messageAt }),
      ...(Object.keys(draft.tools).length === 0 ? {} : { tools: draft.tools }),
      ...(draft.mode === undefined ? {} : { mode: draft.mode }),
      ...(Object.keys(draft.limits).length === 0 ? {} : { limits: draft.limits }),
      ...(draft.unbridged.length === 0 ? {} : { unbridged: draft.unbridged }),
    },
    events: draft.events,
    ...(draft.coalesce.length === 0 ? {} : { coalesce: draft.coalesce }),
    // The pinned pair: an open message, or a frame that is not whole, keeps the checkpoint where a
    // resume can still mint the same ids and finish the same frame (ADR 0027).
    safeOffset: Math.min(
      chunk.next,
      waitingOffset(frames) ?? chunk.next,
      draft.messageAt ?? chunk.next,
    ),
  };
}

/** An `exit` record ends the log: nothing can follow it, and anything half-written is not a frame. */
export function translateEnd(state: TranslateState, chunk: RawChunk): Translation {
  const { state: frames, frames: ready } = flushFrames(state.frames);
  const draft: Draft = {
    events: [],
    coalesce: [],
    status: state.status,
    ...(state.message === undefined ? {} : { message: state.message }),
    ...(state.messageAt === undefined ? {} : { messageAt: state.messageAt }),
    tools: { ...state.tools },
    ...(state.mode === undefined ? {} : { mode: state.mode }),
    limits: { ...state.limits },
    unbridged: [...(state.unbridged ?? [])],
  };
  for (const frame of ready) onFrame(draft, frame);
  draft.events.push({ ts: chunk.record.ts, event: { type: "status", status: "exited" } });
  return {
    state: {
      frames,
      status: "exited",
      ...(Object.keys(draft.tools).length === 0 ? {} : { tools: draft.tools }),
      ...(draft.mode === undefined ? {} : { mode: draft.mode }),
      ...(Object.keys(draft.limits).length === 0 ? {} : { limits: draft.limits }),
      ...(draft.unbridged.length === 0 ? {} : { unbridged: draft.unbridged }),
    },
    events: draft.events,
    ...(draft.coalesce.length === 0 ? {} : { coalesce: draft.coalesce }),
    safeOffset: chunk.next,
  };
}

interface Draft {
  events: TranslatedEvent[];
  coalesce: string[];
  status: SessionStatus;
  message?: string;
  messageAt?: number;
  tools: Record<string, string>;
  mode?: string;
  limits: Record<string, LimitWindow>;
  unbridged: string[];
}

/** A status event, written only when it says something new. */
function setStatus(draft: Draft, status: SessionStatus, ts: number, detail?: string): void {
  if (draft.status === status) return;
  draft.status = status;
  draft.events.push({
    ts,
    event: {
      type: "status",
      status,
      ...(detail === undefined ? {} : { detail }),
      ...(status === "running" ? { since: ts } : {}),
    },
  });
}

function onFrame(draft: Draft, frame: Frame): void {
  let record: Json;
  try {
    record = JSON.parse(frame.text) as Json;
  } catch {
    // A line that is not JSON is not a frame the companion wrote; the raw log still has it, and a
    // `raw` record is the honest way to show it.
    draft.events.push({
      ts: frame.ts,
      event: { type: "raw", stream: frame.dir === "in" ? "stdout" : "stdout", text: frame.text },
    });
    return;
  }
  if (record === null || typeof record !== "object") return;
  const ts = frame.ts;
  const type = str(record.type);

  switch (type) {
    case "turn_start":
      setStatus(draft, "running", ts);
      return;

    case "agent_settled":
      setStatus(draft, "idle", ts);
      return;

    case "permission_request": {
      const id = str(record.id);
      if (id === undefined) return;
      // A question is a card with its own shape, not a permission with a JSON blob in it: the SDK
      // hands `AskUserQuestion` to the same callback, and the operator answers it by choosing.
      const questions = questionsOf(record);
      if (questions !== undefined) {
        draft.events.push({ ts, event: { type: "question", id, questions } });
        return;
      }
      draft.events.push({
        ts,
        event: {
          type: "permission",
          id,
          kind: "select",
          title: `Allow ${str(record.tool) ?? "tool"}?`,
          message: summarizeArgs(record.input ?? {}, 400),
          options: permissionOptions(record),
        },
      });
      return;
    }

    case "permission_settled": {
      const id = str(record.id);
      if (id === undefined) return;
      const decision = str(record.decision) ?? "aborted";
      // A question's answer is not a permission verdict: the card closes, and the choice is in the
      // answer the hub sent, which the log holds as an `in` frame.
      draft.events.push({
        ts,
        event: { type: "permission-resolved", id, decision },
      });
      return;
    }

    case "skill": {
      const text = str(record.text);
      if (text === undefined || text.trim().length === 0) return;
      // What the model actually read for a `/skill args` prompt: the SKILL.md the CLI expanded it
      // into. Shown as the operator's own turn, the way pi shows its `<skill>` expansion.
      draft.events.push({
        ts,
        event: { type: "message", id: `s${frame.offset}`, role: "user", text },
      });
      return;
    }

    case "system":
      onSystem(draft, record, ts, frame.offset);
      return;

    case "stream_event":
      onStreamEvent(draft, record.event as Json | undefined, ts, frame.offset);
      return;

    case "assistant":
      onAssistant(draft, record, ts, frame.offset);
      return;

    case "user":
      // The CLI's echo of a prompt the hub already stored from its own `in` frame.
      if (record.isReplay === true) return;
      onUser(draft, record, ts);
      return;

    case "result":
      onResult(draft, record, ts);
      return;

    case "rate_limit_event":
      onRateLimit(draft, record, ts);
      return;

    case "host_error": {
      const message = str(record.message) ?? "unknown error";
      draft.events.push({
        ts,
        event: { type: "notice", level: "error", message: `claude: ${message}` },
      });
      setStatus(draft, "error", ts, message);
      return;
    }

    case "host_exit":
      // The companion's last frame; the relay's own `exit` record follows and ends the log.
      setStatus(draft, "idle", ts);
      return;

    case "response":
      // The answer to a control the hub sent (models, commands, context). Nothing is drawn from it
      // yet: the pickers are a slice of their own, and inventing a shape now would fix one twice.
      return;

    default:
      if (type !== undefined) unbridged(draft, type, ts);
      return;
  }
}

function onSystem(draft: Draft, record: Json, ts: number, offset: number): void {
  // The CLI reports the mode it really started in (an org policy or a resume can differ from what
  // was asked), and a later status record reports a change made behind the client's back (ADR 0032).
  const mode = str(record.permissionMode);
  if (mode !== undefined && mode !== draft.mode) {
    draft.mode = mode;
    draft.events.push({ ts, event: { type: "mode", mode } });
  }
  if (record.subtype === "init") {
    // The turn already in flight is the truth about whether this session is busy; `init` only says
    // the agent is up.
    if (draft.status === "starting") setStatus(draft, "idle", ts);
    return;
  }
  if (typeof record.subtype === "string" && record.subtype.includes("compact")) {
    draft.events.push({
      ts,
      event: { type: "notice", level: "info", message: "context compacted" },
    });
  }
  // `system/status` carries nothing else this build reads.
  void offset;
}

function onStreamEvent(draft: Draft, event: Json | undefined, ts: number, offset: number): void {
  if (event === undefined) return;
  const type = str(event.type);
  if (type === "message_start") {
    // A new assistant message: its id, if the SDK named one (the `assistant` record repeats it), or
    // the offset, which a replay mints the same way.
    const message = event.message as Json | undefined;
    const named = str(message?.id);
    draft.message = named ?? `m${offset}`;
    draft.messageAt = offset;
    draft.events.push({
      ts,
      event: { type: "message", id: draft.message, role: "assistant", text: "" },
    });
    return;
  }
  if (type === "content_block_start") {
    const block = event.content_block as Json | undefined;
    if (block?.type !== "tool_use") return;
    const id = str(block.id) ?? `t${offset}`;
    const name = str(block.name) ?? "tool";
    draft.tools[id] = name;
    draft.events.push({
      ts,
      event: toolCard(id, name, block.input),
    });
    return;
  }
  if (type === "content_block_delta") {
    const messageId = draft.message;
    if (messageId === undefined) return;
    const delta = event.delta as Json | undefined;
    const kind = str(delta?.type);
    if (kind === "text_delta" && typeof delta?.text === "string") {
      draft.events.push({ ts, event: { type: "delta", messageId, text: delta.text } });
    } else if (kind === "thinking_delta" && typeof delta?.thinking === "string") {
      draft.events.push({ ts, event: { type: "thinking", messageId, text: delta.thinking } });
    }
  }
}

function onAssistant(draft: Draft, record: Json, ts: number, offset: number): void {
  const payload = record.message as Json | undefined;
  if (payload === undefined) return;
  const id = draft.message ?? str(payload.id) ?? `m${offset}`;
  const { text, thinking } = blocksToText(payload.content);
  // A message that says nothing is not shown — a tool call's message has no text — but its deltas
  // still go, so they do not outlive their row.
  if (text !== "" || thinking !== "") {
    draft.events.push({
      ts,
      event: {
        type: "message",
        id,
        role: "assistant",
        text,
        ...(thinking === "" ? {} : { thinking }),
      },
    });
  }
  // A message is coalesced when it ends, not when the turn does (ADR 0024): a turn with a tool call
  // in it finishes more than one assistant message.
  draft.coalesce.push(id);
  delete draft.message;
  delete draft.messageAt;

  const usage = usageOf(payload.usage) ?? usageOf(record.usage);
  if (usage !== undefined) draft.events.push({ ts, event: usage });

  // The finished message is the first place a tool call's full input exists (it streams in as JSON
  // deltas), so the card is written again with its arguments.
  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const value = block as Json;
      if (value.type !== "tool_use") continue;
      const toolId = str(value.id) ?? `t${offset}`;
      const name = str(value.name) ?? "tool";
      draft.tools[toolId] = name;
      draft.events.push({ ts, event: toolCard(toolId, name, value.input) });
    }
  }
}

function onUser(draft: Draft, record: Json, ts: number): void {
  const payload = record.message as Json | undefined;
  const content = payload?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    const value = block as Json;
    if (value.type !== "tool_result") continue;
    const id = str(value.tool_use_id) ?? "";
    const name = draft.tools[id] ?? "tool";
    delete draft.tools[id];
    draft.events.push({
      ts,
      event: {
        type: "tool",
        id,
        name,
        status: value.is_error === true ? "error" : "ok",
        result: blocksToText(value.content).text,
      },
    });
  }
}

function onResult(draft: Draft, record: Json, ts: number): void {
  const usage = record.usage as Json | undefined;
  const input = typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined;
  const output = typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined;
  const cost = typeof record.total_cost_usd === "number" ? record.total_cost_usd : undefined;
  if (input !== undefined || output !== undefined || cost !== undefined) {
    draft.events.push({
      ts,
      event: {
        type: "usage",
        ...(input === undefined ? {} : { input }),
        ...(output === undefined ? {} : { output }),
        ...(cost === undefined ? {} : { costUsd: cost }),
      },
    });
  }
  const subtype = str(record.subtype);
  if (subtype !== undefined && subtype !== "success") {
    draft.events.push({
      ts,
      event: { type: "notice", level: "warning", message: `turn ended: ${subtype}` },
    });
  }
  // The turn is over. `agent_settled` follows from the companion, and a status that repeats itself
  // is not stored twice.
  setStatus(draft, "idle", ts);
}

/**
 * The account's usage windows. `rate_limit_event` names one window at a time, and the protocol's
 * `limits` event carries the set a client keeps, so the translator keeps the set — state a replay
 * rebuilds identically from the same frames.
 */
function onRateLimit(draft: Draft, record: Json, ts: number): void {
  const info = record.rate_limit_info as Json | undefined;
  const label = info === undefined ? undefined : LIMIT_LABELS[str(info.rateLimitType) ?? ""];
  const utilization = info?.utilization;
  if (label === undefined || typeof utilization !== "number") return;
  draft.limits[label] = {
    label,
    percent: Math.max(0, Math.min(100, utilization * (utilization <= 1 ? 100 : 1))),
    ...(typeof info?.resetsAt === "number"
      ? { resetsAt: new Date(info.resetsAt * 1000).toISOString() }
      : {}),
  };
  draft.events.push({
    ts,
    event: { type: "limits", provider: "claude", at: ts, windows: sortLimits(draft.limits) },
  });
}

const LIMIT_LABELS: Record<string, string> = {
  five_hour: "5h",
  seven_day: "week",
  seven_day_opus: "week · opus",
  seven_day_sonnet: "week · sonnet",
  seven_day_overage_included: "week",
};

function sortLimits(limits: Readonly<Record<string, LimitWindow>>): LimitWindow[] {
  return Object.values(limits).sort((left, right) => {
    if (left.label === "5h" && right.label !== "5h") return -1;
    if (right.label === "5h" && left.label !== "5h") return 1;
    return left.label.localeCompare(right.label);
  });
}

/** A tool call announced, with its arguments when they exist and a to-do list when it is one. */
function toolCard(id: string, name: string, input: unknown): SessionEvent {
  const todos = todosOf(name, input);
  return {
    type: "tool",
    id,
    name,
    status: "running",
    ...(input === undefined ? {} : { args: input }),
    ...(todos === undefined ? {} : { todos }),
  };
}

/** The card's choices: a "don't ask again" only when the CLI offered rules for it. */
function permissionOptions(record: Json): PermissionOption[] {
  const suggestions = record.suggestions;
  const canAlways = Array.isArray(suggestions) && suggestions.length > 0;
  return [
    { value: DECISION_ALLOW, label: "Allow once" },
    ...(canAlways ? [{ value: DECISION_ALLOW_ALWAYS, label: "Always allow" }] : []),
    { value: DECISION_DENY, label: "Deny" },
  ];
}

/** The questions in an `AskUserQuestion` request, or `undefined` when this is a plain tool. */
function questionsOf(record: Json): QuestionData[] | undefined {
  if (record.tool !== "AskUserQuestion") return undefined;
  const input = record.input as Json | undefined;
  const questions = input?.questions;
  if (!Array.isArray(questions)) return undefined;
  const out: QuestionData[] = [];
  for (const item of questions) {
    const value = item as Json;
    const question = str(value.question);
    if (question === undefined) continue;
    const options: { label: string; description?: string; preview?: string }[] = [];
    if (Array.isArray(value.options)) {
      for (const option of value.options) {
        const row = option as Json;
        const label = str(row.label);
        if (label === undefined) continue;
        const description = str(row.description);
        const preview = str(row.preview);
        options.push({
          label,
          ...(description === undefined ? {} : { description }),
          ...(preview === undefined ? {} : { preview }),
        });
      }
    }
    const header = str(value.header);
    out.push({
      question,
      ...(header === undefined ? {} : { header }),
      ...(value.multiSelect === true ? { multiSelect: true } : {}),
      options,
    });
  }
  return out.length === 0 ? undefined : out;
}

/** A record type this build cannot draw: said once, and the raw log keeps the record itself. */
function unbridged(draft: Draft, type: string, ts: number): void {
  if (draft.unbridged.includes(type)) return;
  draft.unbridged.push(type);
  draft.events.push({
    ts,
    event: {
      type: "notice",
      level: "info",
      message: `the agent sent a "${type}" record this build cannot show`,
      id: `claude-unbridged:${type}`,
    },
  });
}

/** A tool's own to-do list, which the client shows as the agent's list (pi's shape, one vocabulary). */
function todosOf(
  name: string,
  input: unknown,
): { subject: string; status: TodoStatus }[] | undefined {
  if (name !== "TodoWrite") return undefined;
  const items = (input as Json | undefined)?.todos;
  if (!Array.isArray(items)) return undefined;
  const out: { subject: string; status: TodoStatus }[] = [];
  for (const item of items) {
    const row = item as Json;
    const subject = str(row.content) ?? str(row.subject);
    const status = str(row.status);
    if (subject === undefined || status === undefined) continue;
    out.push({
      subject,
      status:
        status === "completed" ? "completed" : status === "in_progress" ? "in_progress" : "pending",
    });
  }
  return out.length === 0 ? undefined : out;
}

type TodoStatus = "pending" | "in_progress" | "completed";

/** A message's token counts, which is all a per-message usage event carries. */
type Usage = { type: "usage"; input?: number; output?: number };

function usageOf(value: unknown): Usage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const row = value as Json;
  const input = typeof row.input_tokens === "number" ? row.input_tokens : undefined;
  const output = typeof row.output_tokens === "number" ? row.output_tokens : undefined;
  if (input === undefined && output === undefined) return undefined;
  return {
    type: "usage",
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
  };
}

/** Anthropic content blocks into plain text plus thinking, which is all the transcript shows. */
function blocksToText(content: unknown): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  const text: string[] = [];
  const thinking: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      const value = block as Json;
      if (value.type === "text" && typeof value.text === "string") text.push(value.text);
      else if (value.type === "thinking" && typeof value.thinking === "string") {
        thinking.push(value.thinking);
      } else if (value.type === "tool_result" && typeof value.content === "string") {
        text.push(value.content);
      }
    }
  }
  return { text: text.join("\n"), thinking: thinking.join("\n") };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
