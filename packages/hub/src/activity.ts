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

const THINKING: SessionActivity = { kind: "thinking", label: "thinking" };
const WRITING: SessionActivity = { kind: "writing", label: "writing" };
/** The kinds that mean the session is blocked on the operator, which a settled card clears. */
const CARDS = new Set<SessionActivity["kind"]>(["permission", "question", "desk"]);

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

/**
 * What the hint should say after this event, given what it said before. Returns `current` itself
 * when the event changes nothing, so a caller can publish only a real change.
 */
export function nextActivity(
  current: SessionActivity | undefined,
  event: SessionEvent,
): SessionActivity | undefined {
  switch (event.type) {
    case "status":
      // A status change starts or ends a turn: nothing is known to be happening yet. A status that
      // only carries a detail (a thinking level or name note) does not change the work.
      if (event.status === "running" || event.status === "starting") {
        return event.detail === undefined ? undefined : current;
      }
      return undefined;
    case "thinking":
      return THINKING;
    case "delta":
      return WRITING;
    case "message":
      return event.role === "assistant" ? WRITING : current;
    case "tool":
      return toolActivity(current, event.name, event.args, event.status);
    case "permission":
      return { kind: "permission", label: clipLine(`needs approval · ${event.title}`) };
    case "question": {
      const question = event.questions[0]?.question;
      return {
        kind: "question",
        label: clipLine(question ? `question · ${question}` : "question"),
      };
    }
    case "desk-prompt":
      return {
        kind: "desk",
        label: clipLine(event.title ? `at the desk · ${event.title}` : "waiting at the desk"),
      };
    case "permission-resolved":
    case "question-closed":
    case "desk-prompt-closed":
      // The card is gone; what happens next is the next event's news. A refused question closes
      // nothing and is left alone.
      return current && CARDS.has(current.kind) ? undefined : current;
    default:
      return current;
  }
}

/**
 * A tool call is announced with its arguments and then settled without them, and running updates
 * can drop them too. The label already on screen is the same call, so it stands rather than
 * blanking at the moment the call ended.
 */
function toolActivity(
  current: SessionActivity | undefined,
  name: string,
  args: unknown,
  status: "running" | "ok" | "error",
): SessionActivity | undefined {
  const hint = status === "running" ? argHint(args) : "";
  if (hint) return { kind: "tool", label: clipLine(`${name} · ${hint}`) };
  const sameTool =
    current?.kind === "tool" && (current.label === name || current.label.startsWith(`${name} · `));
  if (sameTool) return current;
  return status === "running" ? { kind: "tool", label: clipLine(name) } : current;
}

/**
 * What the log says the session is doing now. A restart holds no activity in memory, so the hint is
 * rebuilt from the last turn boundary instead of waiting for the next event.
 */
export function activityFromLog(
  db: DatabaseSync,
  sessionId: SessionId,
): SessionActivity | undefined {
  const statuses = db
    .prepare(
      "select seq, payload from event where session_id = ? and kind = 'status' order by seq desc",
    )
    .all(sessionId) as { seq: number; payload: string }[];
  let from = 0;
  for (const row of statuses) {
    const event = JSON.parse(row.payload) as SessionEvent;
    if (event.type !== "status") continue;
    // A status that only carries a detail leaves the work being done alone.
    if (event.detail !== undefined && (event.status === "running" || event.status === "starting")) {
      continue;
    }
    from = row.seq;
    break;
  }
  const rows = db
    .prepare("select payload from event where session_id = ? and seq >= ? order by seq")
    .all(sessionId, from) as { payload: string }[];
  let activity: SessionActivity | undefined;
  for (const row of rows) {
    activity = nextActivity(activity, JSON.parse(row.payload) as SessionEvent);
  }
  return activity;
}
