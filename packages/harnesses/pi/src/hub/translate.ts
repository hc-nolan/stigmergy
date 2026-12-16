// pi's frames into `SessionEvent`s: a pure function of the raw log (ADR 0023).
//
// No clock, no I/O, no session, no hub: records in, events and the next state out. Everything it
// needs is in the frames, so a reindex replays the whole log through this same function and gets the
// same events, the same ids and the same coalescing (ADR 0022). Ids that a frame does not carry are
// minted from the record's offset, never from a random source, for exactly that reason.
//
// A message is coalesced when it ends rather than when the turn does (ADR 0024), because a turn with
// a tool call in it finishes more than one assistant message.

import {
  type CommandInfo,
  type ImageAttachment,
  isThinkingLevel,
  type LivePatch,
  type ModelInfo,
  type RawChunk,
  type SessionEvent,
  type SessionStatus,
  type SubagentInfo,
  summarizeArgs,
  THINKING_LEVELS,
  type TodoItem,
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

export interface TranslateState {
  /** The frame in progress, per direction. Nothing else about the agent is remembered. */
  frames: FramesState;
  status: SessionStatus;
  /** The assistant message being streamed: the id its deltas carry. */
  message?: string;
  /**
   * The offset the open message started at, which is where the checkpoint has to stay while it
   * streams: its id is minted from that offset, and nothing in a later frame carries it, so a trial
   * resume from inside the message could not mint the same id (ADR 0027).
   */
  messageAt?: number;
  /** The last subagent snapshot written per tool id, so a repeated one is not stored again. */
  subagents?: Readonly<Record<string, string>>;
  /**
   * The ids of desk prompts raised and not settled, and the offset the first of them came from.
   *
   * A desk prompt is a dialog only the host's own screen can answer, and the agent is blocked on it,
   * so nothing else arrives while one is open. That is why the checkpoint may be pinned there: it
   * costs no re-reading, and it keeps the ids, which no later frame mentions. Without the pin a
   * restart would forget which id was a desk prompt and report its settlement as a permission that
   * never existed (ADR 0027, 0031).
   */
  desk?: readonly string[];
  deskAt?: number;
  /**
   * What the hub asked for on the way in, held until the reply says the agent took it. The reply
   * carries pi's own view of the model, but a level it already had in force is reported by no frame
   * at all — so the ask is remembered here rather than guessed from a silence (see `onInput`).
   */
  requestedModel?: string;
  requestedLevel?: string;
}

export interface Translation {
  state: TranslateState;
  events: TranslatedEvent[];
  /** Message ids whose deltas the hub deletes with the events above (ADR 0024). */
  coalesce?: string[];
  /** What the frames said about the session right now: its model, its level, what it offers. */
  live?: LivePatch;
  /**
   * The raw offset a driver may persist for this chunk. Never inside a frame: when a part has
   * arrived and its frame has not, this is the offset that frame started at, so storing it here
   * re-reads the frame whole instead of decoding half a line (see `frames.ts`). Never inside a
   * message either, for the same reason one level up: a resume from there cannot mint the id its
   * deltas are already stored under (ADR 0027).
   */
  safeOffset: number;
}

/** A single stderr line longer than this is not a line; the rest is in the raw log on the host. */
export const MAX_RAW_CHARS = 4096;

export function initialTranslateState(): TranslateState {
  return { frames: EMPTY_FRAMES, status: "starting" };
}

type Json = Record<string, unknown>;

export function translate(state: TranslateState, chunk: RawChunk): Translation {
  const draft: Draft = {
    frames: state.frames,
    status: state.status,
    message: state.message,
    messageAt: state.messageAt,
    subagents: { ...state.subagents },
    desk: [...(state.desk ?? [])],
    deskAt: state.deskAt,
    requestedModel: state.requestedModel,
    requestedLevel: state.requestedLevel,
    live: {},
    events: [],
    coalesce: [],
    safeOffset: chunk.next,
  };

  const record = chunk.record;
  if ("exit" in record) {
    // The agent is gone, so the frame in progress will never complete; the frames it blocked are
    // whole and still belong in the log.
    const flushed = flushFrames(state.frames);
    draft.frames = flushed.state;
    for (const frame of flushed.frames) onFrame(draft, frame);
    closeDesk(draft, record.ts);
    draft.status = "exited";
    draft.events.push({
      ts: record.ts,
      event: { type: "status", status: "exited" },
    });
    const { code, signal } = record.exit;
    if (signal !== null || (code !== null && code !== 0)) {
      draft.events.push({
        ts: record.ts,
        event: {
          type: "notice",
          level: "error",
          message:
            signal !== null
              ? `the agent was killed by ${signal}`
              : `the agent exited with code ${code}`,
        },
      });
    }
    return finish(draft);
  }

  const joined = pushRecord(state.frames, record, chunk.offset);
  draft.frames = joined.state;
  // The offset stops at the first frame not yet emitted: a resume from inside one decodes half a
  // line, and emitting past it would leave a hole a resume translates twice.
  const waiting = waitingOffset(joined.state);
  if (waiting !== undefined) draft.safeOffset = waiting;
  for (const frame of joined.frames) onFrame(draft, frame);
  return finish(draft);
}

interface Draft {
  frames: FramesState;
  status: SessionStatus;
  message?: string | undefined;
  messageAt?: number | undefined;
  subagents: Record<string, string>;
  desk: string[];
  deskAt?: number | undefined;
  requestedModel?: string | undefined;
  requestedLevel?: string | undefined;
  live: LivePatch;
  events: TranslatedEvent[];
  coalesce: string[];
  safeOffset: number;
}

function finish(draft: Draft): Translation {
  const state: TranslateState = {
    frames: draft.frames,
    status: draft.status,
    ...(draft.message === undefined ? {} : { message: draft.message }),
    ...(draft.messageAt === undefined ? {} : { messageAt: draft.messageAt }),
    ...(Object.keys(draft.subagents).length === 0 ? {} : { subagents: draft.subagents }),
    ...(draft.desk.length === 0 ? {} : { desk: draft.desk }),
    ...(draft.deskAt === undefined ? {} : { deskAt: draft.deskAt }),
    ...(draft.requestedModel === undefined ? {} : { requestedModel: draft.requestedModel }),
    ...(draft.requestedLevel === undefined ? {} : { requestedLevel: draft.requestedLevel }),
  };
  return {
    state,
    events: draft.events,
    ...(Object.keys(draft.live).length === 0 ? {} : { live: draft.live }),
    // An open message or an open desk prompt pins the checkpoint to where it started: everything the
    // driver stored from there on is what a resume is about to translate again (ADR 0027).
    safeOffset: Math.min(
      draft.safeOffset,
      draft.messageAt ?? draft.safeOffset,
      draft.deskAt ?? draft.safeOffset,
    ),
    ...(draft.coalesce.length === 0 ? {} : { coalesce: draft.coalesce }),
  };
}

/**
 * One frame. `in` is what the hub wrote to the agent, logged before it was written, so a prompt or
 * an answer is in the log even though the agent's own echo may never be. `err` is pi's own stderr:
 * one `raw` event, indexed but never a `notice` per line.
 */
function onFrame(draft: Draft, frame: Frame): void {
  const line = frame.text.trim();
  if (line === "") return;

  if (frame.dir === "err") {
    draft.events.push({ ts: frame.ts, event: { type: "raw", stream: "stderr", text: clip(line) } });
    return;
  }

  const record = parse(line);
  if (record === undefined) {
    // Not a JSON frame. A harness that prints to stdout is showing it to a person, so keep it.
    if (frame.dir === "out") {
      draft.events.push({
        ts: frame.ts,
        event: { type: "raw", stream: "stdout", text: clip(line) },
      });
    }
    return;
  }

  if (frame.dir === "in") onInput(draft, record, frame.ts, frame.offset);
  else onOut(draft, record, frame.ts, frame.offset);
}

/** Operator input, echoed because a reindex must reproduce it and the agent's echo is not enough. */
function onInput(draft: Draft, record: Json, ts: number, offset: number): void {
  const type = str(record.type);

  // A prompt, a steer and a follow-up all put a message into the conversation.
  if (type === "prompt" || type === "steer" || type === "follow_up") {
    const text = str(record.message) ?? str((record.message as Json | undefined)?.text) ?? "";
    const images = imagesOf(record.images);
    if (text !== "" || images.length > 0) {
      draft.events.push({
        ts,
        event: {
          type: "message",
          id: `u${offset}`,
          role: "user",
          text,
          ...(images.length === 0 ? {} : { images }),
        },
      });
    }
    return;
  }

  // A control the hub asked for: remembered until the reply, because pi records only a change.
  if (type === "set_model") {
    const modelId = str(record.modelId);
    const provider = str(record.provider);
    if (modelId !== undefined) {
      draft.requestedModel = provider === undefined ? modelId : `${provider}/${modelId}`;
    }
    return;
  }
  if (type === "set_thinking_level") {
    draft.requestedLevel = str(record.level);
    return;
  }

  // An answer to a card. The verdict is the operator's, so it is stored from here, not from the
  // agent's echo of it.
  if (type === "extension_ui_response") {
    const id = str(record.id);
    if (id === undefined) return;
    // A response for an id this translator raised as a desk prompt settles a desk prompt. Reporting
    // it as a resolved permission would name a card that never existed, and leave the desk prompt
    // open in the transcript for the rest of the session.
    if (draft.desk.includes(id)) {
      draft.desk = draft.desk.filter((held) => held !== id);
      if (draft.desk.length === 0) draft.deskAt = undefined;
      draft.events.push({ ts, event: { type: "desk-prompt-closed", id } });
      return;
    }
    draft.events.push({
      ts,
      event: { type: "permission-resolved", id, decision: decisionOf(record) },
    });
  }
}

/**
 * Settle every desk prompt the turn had open. It is not an answer — the hub never learns what the
 * operator chose on the host's screen — only that the dialog is gone and the turn moved on.
 */
function closeDesk(draft: Draft, ts: number): void {
  for (const id of draft.desk) draft.events.push({ ts, event: { type: "desk-prompt-closed", id } });
  draft.desk = [];
  draft.deskAt = undefined;
}

function decisionOf(record: Json): string {
  if (record.cancelled === true) return "cancelled";
  const value = record.value;
  if (typeof value === "string") return value;
  if (record.confirmed === true) return "confirmed";
  if (record.confirmed === false) return "declined";
  return "answered";
}

/** What pi emitted. */
function onOut(draft: Draft, record: Json, ts: number, offset: number): void {
  const type = str(record.type);
  switch (type) {
    case "turn_start":
    case "agent_start": {
      // pi emits both at the start of a run, and each event is a permanent transcript row.
      if (draft.status === "running") return;
      draft.status = "running";
      draft.events.push({ ts, event: { type: "status", status: "running", since: ts } });
      return;
    }

    case "message_start": {
      const name = str((record.message as Json | undefined)?.role);
      if (name === "assistant") {
        draft.message = `m${offset}`;
        draft.messageAt = offset;
      }
      return;
    }

    case "message_update": {
      const update = record.assistantMessageEvent as Json | undefined;
      const delta = str(update?.delta);
      if (update === undefined || delta === undefined) return;
      // If `message_start` never arrived, the first delta opens the message: the id must not be
      // the delta's own offset, or `message_end` would write a different message than the one the
      // deltas stream into and coalescing would find nothing to delete. The offset the message
      // opened at is also the checkpoint it pins (ADR 0027).
      if (draft.message === undefined) {
        draft.message = `m${offset}`;
        draft.messageAt ??= offset;
      }
      const messageId = draft.message;
      if (update.type === "thinking_delta") {
        draft.events.push({ ts, event: { type: "thinking", messageId, text: delta } });
      } else if (update.type === "text_delta") {
        draft.events.push({ ts, event: { type: "delta", messageId, text: delta } });
      }
      return;
    }

    case "message_end": {
      const message = record.message as Json | undefined;
      if (message === undefined) return;
      // The agent echoes the operator's message too; it is already stored from the `in` frame.
      if (str(message.role) !== "assistant") return;
      const { text, thinking } = contentOf(message.content);
      const id = draft.message ?? `m${offset}`;
      // A message that says nothing is not shown: a tool call's message has no text, and a reply
      // that failed has none either. Its deltas still go, so they do not outlive their message.
      if (text !== "" || thinking !== undefined) {
        draft.events.push({
          ts,
          event: {
            type: "message",
            id,
            role: "assistant",
            text,
            ...(thinking === undefined ? {} : { thinking }),
          },
        });
      }
      draft.coalesce.push(id);
      delete draft.message;
      delete draft.messageAt;
      // Usage is written per message rather than summed over the turn: a number that spans frames,
      // like a sum, is state a rebuilt translator cannot recover, and the checkpoint could not
      // then move between two messages of one turn (ADR 0027). A turn's cost is the sum of the
      // usage events in it, which is a read the hub or a client can do.
      const usage = usageOf(message.usage) ?? usageOf(record.usage);
      if (usage !== undefined) draft.events.push({ ts, event: usage });
      const stop = str(message.stopReason);
      const failure = str(message.errorMessage);
      if (stop === "error") {
        draft.events.push({
          ts,
          event: { type: "notice", level: "error", message: failure ?? "the turn failed" },
        });
      } else if (stop === "length") {
        draft.events.push({
          ts,
          event: {
            type: "notice",
            level: "warning",
            message: "the reply was cut off at the limit",
          },
        });
      }
      return;
    }

    case "tool_execution_start": {
      const id = str(record.toolCallId);
      if (id === undefined) return;
      draft.events.push({
        ts,
        event: {
          type: "tool",
          id,
          name: str(record.toolName) ?? "tool",
          status: "running",
          ...(record.args === undefined ? {} : { args: record.args }),
        },
      });
      return;
    }

    case "tool_execution_update": {
      const id = str(record.toolCallId);
      if (id === undefined) return;
      const progress = subagentsOf(record.partialResult);
      if (progress === undefined) return;
      // A subagent extension sends the same snapshot several times a second; store one.
      const serialized = JSON.stringify(progress);
      if (draft.subagents[id] === serialized) return;
      draft.subagents[id] = serialized;
      draft.events.push({
        ts,
        event: {
          type: "tool",
          id,
          name: str(record.toolName) ?? "tool",
          status: "running",
          subagents: progress,
        },
      });
      return;
    }

    case "tool_execution_end": {
      const id = str(record.toolCallId);
      if (id === undefined) return;
      delete draft.subagents[id];
      const name = str(record.toolName) ?? "tool";
      const subagents = subagentsOf(record.result);
      const todos = todosOf(name, record.result);
      draft.events.push({
        ts,
        event: {
          type: "tool",
          id,
          name,
          status: record.isError === true ? "error" : "ok",
          result: contentOf(resultContent(record.result)).text,
          ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
          ...(subagents === undefined ? {} : { subagents }),
          ...(todos === undefined ? {} : { todos }),
        },
      });
      return;
    }

    case "extension_ui_request": {
      onDialog(draft, record, ts, offset);
      return;
    }

    case "agent_end": {
      // pi's own docs: a low-level run ending is not the turn ending. Retries, overflow recovery,
      // compaction, steering and follow-up work can all continue, so `idle` here would tell a
      // client the session takes input when pi will refuse it.
      if (record.willRetry !== true) return;
      draft.events.push({
        ts,
        event: { type: "notice", level: "warning", message: "the run ended and will be retried" },
      });
      return;
    }

    case "agent_settled": {
      // The turn is over, so any dialog it had open is gone: a desk prompt is answered on the host's
      // own screen, which tells the hub nothing, and the turn ending is the only signal there is.
      closeDesk(draft, ts);
      if (record.aborted === true) {
        draft.events.push({
          ts,
          event: { type: "notice", level: "info", message: "the turn was aborted" },
        });
      }
      if (draft.status === "idle") return;
      draft.status = "idle";
      draft.events.push({ ts, event: { type: "status", status: "idle" } });
      return;
    }

    case "auto_retry_start": {
      const reason = str(record.errorMessage) ?? str(record.reason);
      draft.events.push({
        ts,
        event: {
          type: "notice",
          level: "warning",
          message: reason === undefined ? "the agent is retrying the run" : `retrying: ${reason}`,
        },
      });
      return;
    }

    case "auto_retry_end": {
      const error = str(record.finalError);
      if (error === undefined) return;
      draft.events.push({ ts, event: { type: "notice", level: "error", message: error } });
      return;
    }

    case "thinking_level_changed": {
      const level = str(record.level);
      if (level === undefined) return;
      draft.live.thinkingLevel = level;
      draft.events.push({
        ts,
        event: { type: "status", status: draft.status, detail: `thinking level ${level}` },
      });
      return;
    }

    case "session_info_changed": {
      const name = str(record.name);
      if (name === undefined) return;
      draft.events.push({
        ts,
        event: { type: "status", status: draft.status, detail: `named ${name}` },
      });
      return;
    }

    case "response": {
      // A refused command: the input is in the log, so the refusal has to be too, or the transcript
      // shows an operator message the agent never took.
      if (record.success === false) {
        draft.requestedModel = undefined;
        draft.requestedLevel = undefined;
        const error = str(record.error) ?? "the agent refused that";
        draft.events.push({ ts, event: { type: "notice", level: "warning", message: error } });
        return;
      }
      const data = record.data as Json | undefined;
      switch (record.command) {
        // `get_session_stats` is the one reply that is part of the transcript: context pressure.
        case "get_session_stats": {
          const used = data?.contextUsage as Json | undefined;
          const tokens = num(used?.tokens);
          const window = num(used?.contextWindow);
          if (tokens === undefined || window === undefined) return;
          draft.events.push({ ts, event: { type: "context", used: tokens, window } });
          return;
        }
        // The rest say what the session is and what it can be: live state, not transcript rows.
        case "get_available_models": {
          const items = modelList(data?.models);
          if (items.length > 0) draft.live.models = items;
          return;
        }
        case "get_available_thinking_levels": {
          const levels = levelList(data?.levels);
          if (levels.length > 0) draft.live.thinkingLevels = levels;
          return;
        }
        case "get_commands": {
          if (Array.isArray(data?.commands)) draft.live.commands = commandList(data.commands);
          return;
        }
        case "get_state": {
          const model = str((data?.model as Json | undefined)?.id);
          const provider = str((data?.model as Json | undefined)?.provider);
          if (model !== undefined) {
            draft.live.model = provider === undefined ? model : `${provider}/${model}`;
          }
          const level = str(data?.thinkingLevel);
          if (level !== undefined) draft.live.thinkingLevel = level;
          return;
        }
        case "set_model": {
          // pi's own answer names the model it is on, which is the one that runs even when it is
          // not the one asked for.
          const model = str((data as Json | undefined)?.id);
          const provider = str((data as Json | undefined)?.provider);
          const reported =
            model === undefined
              ? undefined
              : provider === undefined
                ? model
                : `${provider}/${model}`;
          const settled = reported ?? draft.requestedModel;
          if (settled !== undefined) draft.live.model = settled;
          draft.requestedModel = undefined;
          return;
        }
        case "set_thinking_level": {
          // No frame carries a level that was already in force, so the ask is the report.
          if (draft.requestedLevel !== undefined) draft.live.thinkingLevel = draft.requestedLevel;
          draft.requestedLevel = undefined;
          return;
        }
        default:
          return;
      }
    }

    default:
      return;
  }
}

/**
 * `extension_ui_request`. The four dialog methods are cards the console can answer, because pi
 * accepts a value or `cancelled` for each of them (ADR 0023). `notify` is a notice; the
 * fire-and-forget setters are live state the hub shows elsewhere, so they are not events.
 */
function onDialog(draft: Draft, record: Json, ts: number, offset: number): void {
  const method = str(record.method);
  const id = str(record.id);
  if (method === undefined || id === undefined) return;

  if (method === "notify") {
    const level = str(record.notifyType);
    draft.events.push({
      ts,
      event: {
        type: "notice",
        level: level === "warning" || level === "error" ? level : "info",
        message: str(record.message) ?? "",
      },
    });
    return;
  }

  // Fire-and-forget: live state the hub shows elsewhere (composer, footer, title), or nothing.
  if (
    method === "setStatus" ||
    method === "setWidget" ||
    method === "setTitle" ||
    method === "set_editor_text"
  ) {
    return;
  }

  if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") {
    // A method this build does not know: reported, not answerable, which is the honest state.
    const unknownTitle = str(record.title);
    if (!draft.desk.includes(id)) draft.desk.push(id);
    draft.deskAt ??= offset;
    draft.events.push({
      ts,
      event: {
        type: "desk-prompt",
        id,
        kind: "custom",
        ...(unknownTitle === undefined ? {} : { title: unknownTitle }),
      },
    });
    return;
  }

  const options = Array.isArray(record.options)
    ? record.options.map((option) => ({ value: String(option), label: String(option) }))
    : undefined;
  const timeoutMs = num(record.timeout);
  const placeholder = str(record.placeholder);
  const prefill = str(record.prefill);
  const message = str(record.message);
  const title = str(record.title);

  draft.events.push({
    ts,
    event: {
      type: "permission",
      id,
      kind: method,
      title: title ?? method,
      ...(message === undefined ? {} : { message }),
      ...(options === undefined ? {} : { options }),
      ...(placeholder === undefined ? {} : { placeholder }),
      ...(prefill === undefined ? {} : { prefill }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
  });
}

/** The text and reasoning of a finished message, in the order pi put them. */
function contentOf(content: unknown): { text: string; thinking?: string } {
  if (typeof content === "string") return { text: content };
  if (!Array.isArray(content)) return { text: "" };
  const text: string[] = [];
  const thinking: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      text.push(block);
      continue;
    }
    if (typeof block !== "object" || block === null) continue;
    const typed = block as Json;
    if (typed.type === "text" && typeof typed.text === "string") text.push(typed.text);
    if (typed.type === "thinking" && typeof typed.thinking === "string") {
      thinking.push(typed.thinking);
    }
  }
  return {
    text: text.join("\n"),
    ...(thinking.length === 0 ? {} : { thinking: thinking.join("\n") }),
  };
}

/** What a tool printed: its result's text blocks, not its details. */
function resultContent(result: unknown): unknown {
  if (typeof result !== "object" || result === null) return result;
  return (result as Json).content;
}

/**
 * The subagents a call is running, from a subagent extension's `details.progress`. Absent when the
 * result carries no progress at all, so a normal tool call is not given an empty list.
 */
function subagentsOf(result: unknown): SubagentInfo[] | undefined {
  const details = detailsOf(result);
  const progress = details?.progress;
  if (!Array.isArray(progress)) return undefined;
  return progress.map((entry) => {
    const item = (typeof entry === "object" && entry !== null ? entry : {}) as Json;
    const info: SubagentInfo = {
      agent: str(item.agent) ?? "agent",
      status: str(item.status) ?? "running",
    };
    const tool = str(item.currentTool);
    if (tool !== undefined) info.tool = tool;
    if (item.currentToolArgs !== undefined) info.toolArgs = summarizeArgs(item.currentToolArgs);
    const toolCount = num(item.toolCount);
    if (toolCount !== undefined) info.toolCount = toolCount;
    const tokens = num(item.tokens);
    if (tokens !== undefined) info.tokens = tokens;
    const durationMs = num(item.durationMs);
    if (durationMs !== undefined) info.durationMs = durationMs;
    const output = Array.isArray(item.recentOutput)
      ? item.recentOutput.filter((line): line is string => typeof line === "string").join("\n")
      : undefined;
    if (output !== undefined && output !== "") info.output = output;
    const activity = str(item.activity);
    if (activity !== undefined) info.activity = activity;
    return info;
  });
}

/**
 * The agent's to-do list, from the `todo` tool's `details.tasks`. Only that tool: another tool can
 * carry a `tasks` field that is not a list a person edits, and an empty one would clear the card.
 */
function todosOf(toolName: string, result: unknown): TodoItem[] | undefined {
  if (toolName !== "todo") return undefined;
  const tasks = detailsOf(result)?.tasks;
  if (!Array.isArray(tasks)) return undefined;
  const todos: TodoItem[] = [];
  for (const entry of tasks) {
    const item = (typeof entry === "object" && entry !== null ? entry : {}) as Json;
    const subject = str(item.subject);
    const status = str(item.status);
    if (subject === undefined || status === undefined || status === "deleted") continue;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") continue;
    todos.push({ subject, status });
  }
  return todos;
}

function detailsOf(result: unknown): Json | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const details = (result as Json).details;
  return typeof details === "object" && details !== null ? (details as Json) : undefined;
}

function usageOf(value: unknown): Extract<SessionEvent, { type: "usage" }> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const usage = value as Json;
  const input = num(usage.input);
  const output = num(usage.output);
  // The cached prompt tokens, which pi reports separately: on a long session they are most of what
  // was spent.
  const cacheRead = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const cost = usage.cost as Json | undefined;
  const costUsd = num(cost?.total);
  return {
    type: "usage",
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
    // pi's per-message cost, not a session total: it is what this message's own frame said.
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

function parse(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The images a prompt frame carried. Logs written before the hub typed each block hold them without
 * `type`, so a block is read by its data and MIME type alone.
 */
function imagesOf(value: unknown): ImageAttachment[] {
  if (!Array.isArray(value)) return [];
  const images: ImageAttachment[] = [];
  for (const block of value) {
    const data = str((block as Json | undefined)?.data);
    const mimeType = str((block as Json | undefined)?.mimeType);
    if (data !== undefined && data !== "" && mimeType !== undefined)
      images.push({ data, mimeType });
  }
  return images;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The models pi offers, as the picker reads them: `provider/id` is what `--model` takes and what
 * the agent's `set_model` splits, so it is the value. Asking again is free, so an entry with no id
 * is dropped rather than shown as a choice that cannot be made.
 */
function modelList(raw: unknown): ModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelInfo[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const model = entry as Json;
    const id = str(model.id);
    const provider = str(model.provider);
    if (id === undefined || provider === undefined) continue;
    out.push({
      value: `${provider}/${id}`,
      label: str(model.name) ?? id,
      provider,
    });
  }
  return out;
}

/**
 * pi's command entries as the composer completes them: its extension commands, prompt templates
 * and skills, with `source` saying which. A name is stored without its slash.
 */
function commandList(raw: readonly unknown[]): CommandInfo[] {
  const out: CommandInfo[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const command = entry as Json;
    const name = str(command.name)?.replace(/^\//, "");
    if (name === undefined || name.length === 0) continue;
    const description = str(command.description);
    const source = str(command.source);
    out.push({
      name,
      ...(description === undefined || description === "" ? {} : { description }),
      ...(source === undefined || source === "" ? {} : { source }),
    });
  }
  return out;
}

/**
 * The levels this model has, in the order the client offers them. A level outside the shared list
 * is dropped: it is one this build would have no way to show or to send back.
 */
function levelList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const offered = new Set(raw.filter((level): level is string => isThinkingLevel(level)));
  return THINKING_LEVELS.filter((level) => offered.has(level));
}

function clip(text: string): string {
  return text.length <= MAX_RAW_CHARS ? text : `${text.slice(0, MAX_RAW_CHARS)}…`;
}
