// A session's one-line hint of what the agent is doing, derived from its event stream.

import type { DatabaseSync } from "node:sqlite";
import {
  type SessionActivity,
  type SessionEvent,
  type SessionId,
  summarizeArgs,
} from "@stigmergy-dev/protocol";

/** One clipped line beside a name that is already clipped. */
const LABEL_LIMIT = 80;

/** How many recent events a restart replays to rebuild the hint. Bounded like every log read. */
const REPLAY_LIMIT = 200;

const THINKING: SessionActivity = { kind: "thinking", label: "thinking" };
const WRITING: SessionActivity = { kind: "writing", label: "writing" };

/**
 * Tool arguments worth showing, first match wins: a tool's own words beat its JSON. `bash` says
 * `command`, an editor `path`, a search `pattern`, `ask_user_question` a `question`, a ticket call
 * a `key`.
 */
const ARG_KEYS = [
  "command",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "query",
  "url",
  "description",
  "question",
  "subject",
  "key",
  "prompt",
  "task",
];

/** One tool call still running, by its event id. */
export interface ToolActivity {
  id: string;
  activity: SessionActivity;
}

/** One card the agent is waiting on, with the hint it shows while it is open. */
export interface ActivityCard {
  id: string;
  activity: SessionActivity;
  expiresAt?: number;
}

/**
 * The hint's state: the agent's own work, the tool calls still running, and the cards waiting on
 * the operator. A card puts the work aside instead of discarding it, so resolving the card
 * restores what was happening.
 */
export interface ActivityState {
  work?: SessionActivity;
  tools: readonly ToolActivity[];
  cards: readonly ActivityCard[];
}

const EMPTY: ActivityState = { tools: [], cards: [] };

export function emptyActivity(): ActivityState {
  return EMPTY;
}

/** Two hints read the same on screen, whatever objects they came from. */
export function sameActivity(
  a: SessionActivity | undefined,
  b: SessionActivity | undefined,
): boolean {
  if (a === b) return true;
  return a !== undefined && b !== undefined && a.kind === b.kind && a.label === b.label;
}

/** One clipped line: whitespace collapsed, cut here so every client says the same thing. */
export function clipLine(text: string, limit = LABEL_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** A tool's arguments as one short phrase, or "" when it has nothing worth showing. */
export function argHint(args: unknown): string {
  if (typeof args === "string") return clipLine(args);
  if (args === null || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of ARG_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return clipLine(value);
  }
  const json = summarizeArgs(args, LABEL_LIMIT);
  return json === "{}" || json === "[]" ? "" : clipLine(json);
}

function stateOf(
  work: SessionActivity | undefined,
  tools: readonly ToolActivity[],
  cards: readonly ActivityCard[],
): ActivityState {
  if (work === undefined && tools.length === 0 && cards.length === 0) return EMPTY;
  return { ...(work === undefined ? {} : { work }), tools, cards };
}

function build(
  state: ActivityState,
  work: SessionActivity | undefined,
  tools: readonly ToolActivity[],
  cards: readonly ActivityCard[],
): ActivityState {
  if (sameActivity(state.work, work) && state.tools === tools && state.cards === cards) {
    return state;
  }
  return stateOf(work, tools, cards);
}

/** What the session is doing now: the newest live card, the newest running tool, or the work. */
export function activityOf(
  state: ActivityState,
  now: number = Date.now(),
): SessionActivity | undefined {
  for (let index = state.cards.length - 1; index >= 0; index -= 1) {
    const card = state.cards[index];
    if (card === undefined) continue;
    if (card.expiresAt !== undefined && card.expiresAt <= now) continue;
    return card.activity;
  }
  const tool = state.tools.at(-1);
  if (tool !== undefined) return tool.activity;
  return state.work;
}

/** Remove cards whose timeout has passed, so a settled dialog is not reported as waiting. */
export function pruneActivity(state: ActivityState, now: number): ActivityState {
  if (state.cards.length === 0) return state;
  const cards = state.cards.filter((card) => card.expiresAt === undefined || card.expiresAt > now);
  if (cards.length === state.cards.length) return state;
  return build(state, state.work, state.tools, cards);
}

function withWork(state: ActivityState, work: SessionActivity): ActivityState {
  // Thinking or writing is the agent moving on; any tool call it was showing is no longer current.
  const tools = state.tools.length === 0 ? state.tools : [];
  return build(state, work, tools, state.cards);
}

function trackTool(
  tools: readonly ToolActivity[],
  id: string,
  name: string,
  args: unknown,
): readonly ToolActivity[] {
  const hint = argHint(args);
  const index = tools.findIndex((held) => held.id === id);
  if (index >= 0) {
    const held = tools[index];
    if (held === undefined || hint === "") return tools;
    const label = clipLine(`${name} · ${hint}`);
    if (held.activity.label === label) return tools;
    const next = tools.slice();
    next[index] = { id, activity: { kind: "tool", label } };
    return next;
  }
  const label = hint === "" ? clipLine(name) : clipLine(`${name} · ${hint}`);
  return [...tools, { id, activity: { kind: "tool", label } }];
}

function dropTool(tools: readonly ToolActivity[], id: string): readonly ToolActivity[] {
  const index = tools.findIndex((held) => held.id === id);
  if (index < 0) return tools;
  return tools.filter((held) => held.id !== id);
}

function trackCard(cards: readonly ActivityCard[], card: ActivityCard): readonly ActivityCard[] {
  const index = cards.findIndex((held) => held.id === card.id);
  if (index >= 0) {
    const held = cards[index];
    if (held === undefined) return cards;
    if (sameActivity(held.activity, card.activity) && held.expiresAt === card.expiresAt) {
      return cards;
    }
    const next = cards.slice();
    next[index] = {
      ...card,
      activity: sameActivity(held.activity, card.activity) ? held.activity : card.activity,
    };
    return next;
  }
  return [...cards, card];
}

function dropCard(cards: readonly ActivityCard[], id: string): readonly ActivityCard[] {
  const index = cards.findIndex((held) => held.id === id);
  if (index < 0) return cards;
  return cards.filter((held) => held.id !== id);
}

/**
 * What the hint's state is after this event, given the state before. Returns `state` itself when
 * the event changes nothing, so a caller can tell the two apart by identity.
 */
export function nextActivity(
  current: ActivityState,
  event: SessionEvent & { ts?: number },
): ActivityState {
  const state = event.ts === undefined ? current : pruneActivity(current, event.ts);
  switch (event.type) {
    case "status":
      // A status change starts or ends a turn: nothing is known to be happening yet. A status that
      // only carries a detail (a thinking level or name note) leaves a running turn's state alone.
      if (event.status === "running" || event.status === "starting") {
        if (event.detail !== undefined) return state;
        return state.cards.length === 0 && state.tools.length === 0 && state.work === undefined
          ? state
          : EMPTY;
      }
      return state.cards.length === 0 && state.tools.length === 0 && state.work === undefined
        ? state
        : EMPTY;
    case "thinking":
      return withWork(state, THINKING);
    case "delta":
      return withWork(state, WRITING);
    case "message":
      return event.role === "assistant" ? withWork(state, WRITING) : state;
    case "tool":
      if (event.status === "running") {
        return build(
          state,
          undefined,
          trackTool(state.tools, event.id, event.name, event.args),
          state.cards,
        );
      }
      return build(state, state.work, dropTool(state.tools, event.id), state.cards);
    case "permission": {
      const timeoutMs = "timeoutMs" in event ? event.timeoutMs : undefined;
      return build(
        state,
        state.work,
        state.tools,
        trackCard(state.cards, {
          id: event.id,
          activity: { kind: "permission", label: clipLine(`needs approval · ${event.title}`) },
          ...(typeof timeoutMs === "number" && timeoutMs > 0 && event.ts !== undefined
            ? { expiresAt: event.ts + timeoutMs }
            : {}),
        }),
      );
    }
    case "question": {
      const question = event.questions[0]?.question;
      return build(
        state,
        state.work,
        state.tools,
        trackCard(state.cards, {
          id: event.id,
          activity: {
            kind: "question",
            label: clipLine(question ? `question · ${question}` : "question"),
          },
        }),
      );
    }
    case "desk-prompt":
      return build(
        state,
        state.work,
        state.tools,
        trackCard(state.cards, {
          id: event.id,
          activity: {
            kind: "desk",
            label: clipLine(event.title ? `at the desk · ${event.title}` : "waiting at the desk"),
          },
        }),
      );
    case "permission-resolved":
    case "question-closed":
    case "desk-prompt-closed":
      // A card is settled by its id; a harness may close a question with permission-resolved. A
      // refused question leaves its card open and raises no settlement event.
      return build(state, state.work, state.tools, dropCard(state.cards, event.id));
    default:
      return state;
  }
}

/**
 * The hint's state from the log's tail. A restart holds no activity in memory, so the last few
 * hundred events are replayed, bounded like every other log read, instead of waiting for the next
 * event to arrive.
 */
export function activityFromLog(db: DatabaseSync, sessionId: SessionId): ActivityState {
  const rows = db
    .prepare("select ts, payload from event where session_id = ? order by seq desc limit ?")
    .all(sessionId, REPLAY_LIMIT) as { ts: number; payload: string }[];
  let state = emptyActivity();
  for (const row of rows.reverse()) {
    const event = { ...(JSON.parse(row.payload) as SessionEvent), ts: row.ts };
    state = nextActivity(state, event);
  }
  return state;
}
