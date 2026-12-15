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
  type CommandInfo,
  type ImageAttachment,
  type LimitWindow,
  type LivePatch,
  type ModelInfo,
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
/** As much of a console line as is worth storing (pi's limit, because a reader's is the same). */
const MAX_RAW_CHARS = 4096;

/** A deterministic request id, shared with the frames `harness.ts` writes: the log holds both. */
export const MODELS_REQUEST = "models";
export const COMMANDS_REQUEST = "commands";
export const MODEL_REQUEST = "model";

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
  /**
   * The model the hub asked for, held until the SDK's reply says it took it. The reply carries no
   * value, and the session reports its model at `init`.
   */
  requestedModel?: string;
  /**
   * The model this translator last reported. The CLI names the wire id while an ask names the alias,
   * so without this a session would report a "change" every time the two meet — and each one costs
   * the hub a discovery round trip.
   */
  model?: string;
}

export function initialTranslateState(): TranslateState {
  return { frames: EMPTY_FRAMES, status: "starting" };
}

export interface Translation {
  state: TranslateState;
  events: TranslatedEvent[];
  /** Message ids whose streaming rows these events replace (ADR 0024). */
  coalesce?: readonly string[];
  /** What the frames said about the session right now: the model it says it is on, what it offers. */
  live?: LivePatch;
  /** Where a restart may begin: the frames before this offset are whole, and emitted. */
  safeOffset: number;
}

/** One chunk of the raw log, translated. */
export function translate(state: TranslateState, chunk: RawChunk): Translation {
  const draft = draftOf(state, chunk.next);
  const record = chunk.record;

  if ("exit" in record) {
    // The agent is gone, so the frame in progress never completes; the frames it was holding are
    // whole and still belong in the log. This is the branch the driver reaches on an `exit` record,
    // and the only place a session is reported exited from the frames themselves.
    const flushed = flushFrames(state.frames);
    draft.frames = flushed.state;
    for (const frame of flushed.frames) onFrame(draft, frame);
    draft.status = "exited";
    draft.events.push({ ts: record.ts, event: { type: "status", status: "exited" } });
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

function draftOf(state: TranslateState, next: number): Draft {
  return {
    frames: state.frames,
    events: [],
    coalesce: [],
    status: state.status,
    ...(state.message === undefined ? {} : { message: state.message }),
    ...(state.messageAt === undefined ? {} : { messageAt: state.messageAt }),
    tools: { ...state.tools },
    ...(state.mode === undefined ? {} : { mode: state.mode }),
    limits: { ...state.limits },
    unbridged: [...(state.unbridged ?? [])],
    ...(state.requestedModel === undefined ? {} : { requestedModel: state.requestedModel }),
    ...(state.model === undefined ? {} : { model: state.model }),
    live: {},
    safeOffset: next,
  };
}

function finish(draft: Draft): Translation {
  return {
    state: {
      frames: draft.frames,
      status: draft.status,
      ...(draft.message === undefined ? {} : { message: draft.message }),
      ...(draft.messageAt === undefined ? {} : { messageAt: draft.messageAt }),
      ...(Object.keys(draft.tools).length === 0 ? {} : { tools: draft.tools }),
      ...(draft.mode === undefined ? {} : { mode: draft.mode }),
      ...(Object.keys(draft.limits).length === 0 ? {} : { limits: draft.limits }),
      ...(draft.unbridged.length === 0 ? {} : { unbridged: draft.unbridged }),
      ...(draft.requestedModel === undefined ? {} : { requestedModel: draft.requestedModel }),
      ...(draft.model === undefined ? {} : { model: draft.model }),
    },
    events: draft.events,
    ...(Object.keys(draft.live).length === 0 ? {} : { live: draft.live }),
    // An open message pins the checkpoint to where it started: everything the driver stored from
    // there on is what a resume translates again (ADR 0027).
    safeOffset: Math.min(draft.safeOffset, draft.messageAt ?? draft.safeOffset),
    ...(draft.coalesce.length === 0 ? {} : { coalesce: draft.coalesce }),
  };
}

interface Draft {
  frames: FramesState;
  events: TranslatedEvent[];
  /** Where a restart may begin, as this chunk's translation saw it. */
  safeOffset: number;
  coalesce: string[];
  status: SessionStatus;
  message?: string;
  messageAt?: number;
  tools: Record<string, string>;
  mode?: string;
  limits: Record<string, LimitWindow>;
  unbridged: string[];
  requestedModel?: string | undefined;
  model?: string | undefined;
  live: LivePatch;
}

/**
 * What the companion answered. A switch is confirmed by the ask it is answering — the reply carries
 * no model — and a list is the SDK's own, which is the only place a picker's entries can come from.
 */
function onReply(draft: Draft, record: Json): void {
  if (record.id === MODELS_REQUEST) {
    const items = modelList(record.result);
    if (items.length > 0) draft.live.models = items;
    return;
  }
  if (record.id === COMMANDS_REQUEST) {
    if (Array.isArray(record.result)) draft.live.commands = commandList(record.result);
    return;
  }
  if (record.id === MODEL_REQUEST) {
    if (draft.requestedModel !== undefined) reportModel(draft, draft.requestedModel);
    draft.requestedModel = undefined;
  }
}

/** Say what the session is on, once: a repeat of the same model is not news (see `model`). */
function reportModel(draft: Draft, model: string): void {
  if (draft.model === model) return;
  draft.model = model;
  draft.live.model = model;
}

/**
 * The SDK's command entries as the composer completes them. A name is stored without its slash,
 * because the composer adds one; a blank description or hint is left out.
 */
function commandList(raw: readonly unknown[]): CommandInfo[] {
  const out: CommandInfo[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const command = entry as Json;
    const name = str(command.name)?.replace(/^\//, "");
    if (name === undefined || name.length === 0) continue;
    const description = str(command.description);
    const hint = str(command.argumentHint);
    out.push({
      name,
      ...(description === undefined || description === "" ? {} : { description }),
      ...(hint === undefined || hint === "" ? {} : { argumentHint: hint }),
    });
  }
  return out;
}

/**
 * The SDK's model entries as a picker reads them: `value` is the alias its `setModel` takes,
 * `displayName` is what a person calls it, and `resolvedModel` is the wire id the session reports —
 * which is how a client can tell which entry is the one running.
 */
function modelList(raw: unknown): ModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelInfo[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const model = entry as Json;
    const value = str(model.value);
    if (value === undefined || value.length === 0) continue;
    const resolved = str(model.resolvedModel);
    out.push({
      value,
      label: str(model.displayName) ?? value,
      ...(resolved === undefined ? {} : { resolvedModel: resolved }),
    });
  }
  return out;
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
  const line = frame.text.trim();
  if (line === "") return;

  // The agent's own stderr: one `raw` event, indexed and clipped, and never a JSON frame whatever it
  // happens to look like. Calling it stdout would be the one thing this log must not do.
  if (frame.dir === "err") {
    draft.events.push({ ts: frame.ts, event: { type: "raw", stream: "stderr", text: clip(line) } });
    return;
  }

  let record: Json;
  try {
    record = JSON.parse(frame.text) as Json;
  } catch {
    // Not a JSON frame. On stdout the companion is saying something to a person, so keep it.
    if (frame.dir === "out") {
      draft.events.push({
        ts: frame.ts,
        event: { type: "raw", stream: "stdout", text: clip(line) },
      });
    }
    return;
  }
  if (record === null || typeof record !== "object") return;

  // The hub's own frames are in the log too, and one of them is the operator's turn. Without this
  // branch a prompt is an unknown record: it shows as "cannot show" noise and the words the operator
  // typed never reach the transcript at all.
  if (frame.dir === "in") {
    onInput(draft, record, frame.ts, frame.offset);
    return;
  }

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
      // The companion's last frame; the relay's own `exit` record follows and ends the log. A turn
      // still running here was cut off: the agent ended without finishing it, which is a row a
      // reader can see rather than a status that quietly turns idle (ADR 0032).
      if (draft.status === "running") {
        draft.events.push({
          ts,
          event: {
            type: "notice",
            level: "warning",
            message: "the agent ended without finishing its turn",
          },
        });
      }
      setStatus(draft, "idle", ts);
      return;

    case "response":
      // The answer to a control the hub sent (a mode switch, an interrupt). A success draws nothing
      // — the pickers are a slice of their own — but a refusal means the operator's control did
      // nothing, and silence about that is the one thing a transcript may not do (G13).
      if (record.ok === false) {
        draft.requestedModel = undefined;
        draft.events.push({
          ts,
          event: {
            type: "notice",
            level: "warning",
            message: `claude refused a control: ${str(record.error) ?? "no reason given"}`,
          },
        });
        return;
      }
      onReply(draft, record);
      return;

    default:
      if (type !== undefined) unbridged(draft, type, ts);
      return;
  }
}

function onSystem(draft: Draft, record: Json, ts: number, offset: number): void {
  // The model the CLI resolved: a spawn asks for an alias the org may redirect, so this is the only
  // frame that names the model this session runs.
  const model = str(record.model);
  if (model !== undefined) reportModel(draft, model);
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

/**
 * Operator input, kept because a reindex has to reproduce it and the CLI's own echo is not enough
 * (ADR 0023): the companion's input stream is where the words the operator typed actually are.
 */
function onInput(draft: Draft, record: Json, ts: number, offset: number): void {
  // `permission_response` and `request` are commands, not rows. What the agent did with one is its
  // own settlement frame — drawing a second row from the command would say it twice, and a notice
  // would be worse: it would report this build cannot show something it simply chose not to. The
  // one request worth remembering is a model switch, whose reply names no model at all.
  if (str(record.type) !== "prompt") {
    if (record.type === "request" && record.method === "setModel") {
      const value = str((record.params as Json | undefined)?.value);
      if (value !== undefined) draft.requestedModel = value;
    }
    return;
  }

  const content = record.content;
  const { text } = blocksToText(content);
  const images = imagesOf(content);
  // A prompt of nothing but a pasted image is still a message: the image is what it says.
  if (text.trim() === "" && images.length === 0) return;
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

/** The base64 image blocks of a prompt, which is how a pasted screenshot arrives. */
function imagesOf(content: unknown): ImageAttachment[] {
  if (!Array.isArray(content)) return [];
  const images: ImageAttachment[] = [];
  for (const block of content) {
    const source = (block as Json | undefined)?.source as Json | undefined;
    if ((block as Json | undefined)?.type !== "image" || source?.type !== "base64") continue;
    const data = str(source.data);
    const mimeType = str(source.media_type);
    if (data !== undefined && mimeType !== undefined) images.push({ data, mimeType });
  }
  return images;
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

  // No usage from this frame. The SDK reports an assistant message's usage as it streams, so it
  // arrives partial, and there is one per message. The `result` frame counts the turn once, cache
  // included, and carries the session's running cost with it.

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
  const tokens = tokensOf(record.usage);
  // `total_cost_usd` is the session's running cost, not this turn's: the client differences two of
  // them, so the event carries what the frame said and nothing the translator worked out (ADR
  // 0027).
  const cost = num(record.total_cost_usd);
  if (tokens !== undefined || cost !== undefined) {
    draft.events.push({
      ts,
      event: {
        type: "usage",
        ...(tokens ?? {}),
        ...(cost === undefined ? {} : { sessionCostUsd: cost }),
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
  // `utilization` is a share (1 = the window is spent). A value past 1 is over quota, which a meter
  // should show as full rather than as nearly empty.
  const percent = utilization <= 1 ? utilization * 100 : utilization;
  draft.limits[label] = {
    label,
    percent: Math.max(0, Math.min(100, percent)),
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

/**
 * A usage report's token counts under this protocol's names, without the ones it left out. The SDK
 * spells the cached counts differently from the plain ones; on a long session they are most of the
 * cost.
 */
function tokensOf(
  usage: unknown,
): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined {
  if (usage === null || typeof usage !== "object") return undefined;
  const row = usage as Json;
  const input = num(row.input_tokens);
  const output = num(row.output_tokens);
  const cacheRead = num(row.cache_read_input_tokens);
  const cacheWrite = num(row.cache_creation_input_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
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

/** A console line as much as a reader can use: a build log can be megabytes of nothing. */
function clip(text: string): string {
  return text.length <= MAX_RAW_CHARS ? text : `${text.slice(0, MAX_RAW_CHARS)}…`;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
