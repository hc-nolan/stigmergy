// The transcript as the screen shows it, folded from the events the client holds.
//
// Two events can be one line. A message arrives as `delta`/`thinking` rows first and then as the
// `message` they streamed into (ADR 0017), and a tool call arrives twice under one id: announced
// with its args, then settled with its status. And two events can close a third: a `permission`
// or `question` card is closed by the settlement that names it, and a repeating `notice` is shown
// once, at its newest `seq` (protocol `SessionEvent`). The fold is a pure function of the events,
// so what a page, a live frame and a replay hold all render the same way.

import {
  type DeskPromptKind,
  type ImageAttachment,
  type SessionEvent,
  type SessionStatus,
  type StoredEvent,
  summarizeArgs,
} from "@stigmergy-dev/protocol";

/** One line of the transcript: an event, or the events that belong together. */
export type Row =
  | {
      key: string;
      type: "message";
      role: "user" | "assistant";
      text: string;
      thinking?: string;
      thinkingMs?: number;
      images?: ImageAttachment[];
    }
  /** Text still streaming into a message that has not landed yet. */
  | { key: string; type: "streaming"; text: string; thinking: boolean }
  | {
      key: string;
      type: "tool";
      name: string;
      status: "running" | "ok" | "error";
      args?: string;
      result?: string;
      durationMs?: number;
    }
  | { key: string; type: "permission"; card: PermissionCardEvent; decision?: string }
  | {
      key: string;
      type: "question";
      card: QuestionCardEvent;
      /** The card has been settled, so its controls are gone; `decision` is the harness's word. */
      closed: boolean;
      decision?: string;
      /** The last `question-result` that refused an answer: still open, and the reason said. */
      refusal?: string;
    }
  | { key: string; type: "desk-prompt"; kind: DeskPromptKind; title?: string; closed: boolean }
  | { key: string; type: "notice"; level: "info" | "warning" | "error"; message: string }
  | { key: string; type: "status"; status: SessionStatus; detail?: string }
  | { key: string; type: "raw"; stream: "stdout" | "stderr"; text: string }
  | {
      key: string;
      type: "usage";
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      /** The estimated cost of this row, when the events held let it be worked out. */
      costUsd?: number;
      /** The session's estimated cost through this row, when the harness reports a running one. */
      sessionUsd?: number;
    }
  | { key: string; type: "context"; used: number; window: number }
  | { key: string; type: "limits"; provider: string };

/** A card's event, as `PermissionCard.svelte` reads it. */
export type PermissionCardEvent = Extract<SessionEvent, { type: "permission" }>;

/** A questionnaire's event, as `QuestionCard.svelte` reads it. */
export type QuestionCardEvent = Extract<SessionEvent, { type: "question" }>;

type ToolEvent = Extract<SessionEvent, { type: "tool" }>;

/**
 * The rows for a session's events, in `seq` order. Each event is placed as it arrives, so a card
 * that is resolved after it was shown has its decision patched in, and a streamed delta whose
 * message has landed is dropped.
 */
export function buildRows(events: readonly StoredEvent[]): Row[] {
  const rows: Row[] = [];
  /** The streaming rows of each message, by message id: its `message` replaces them. */
  const streaming = new Map<string, string[]>();
  /** The row of each tool call, by tool id: its second event settles the first. */
  const tools = new Map<string, number>();
  /** The open row of each permission card, by card id: a resolution closes the one it names. */
  const cards = new Map<string, number>();
  /**
   * The open row of each question card, by card id. A question can be settled two ways: the
   * harness said so in its own word (`permission-resolved`, what every harness in this build
   * sends for a settled card) or the protocol's own `question-closed`.
   */
  const questions = new Map<string, number>();
  /** The open row of each desk prompt, by id. */
  const desks = new Map<string, number>();
  /** The row shown for each repeating notice id: only the newest copy survives. */
  const notices = new Map<string, string>();
  const dropped = new Set<string>();
  /**
   * The newest cumulative cost a usage event reported, so the next one can say what it added. A
   * harness that reports a running total is differenced here rather than in its translator: the
   * translator holds no value across frames (ADR 0027), and this fold sees the events in `seq`
   * order whichever page they arrived on.
   */
  let sessionUsd: number | undefined;

  for (const event of events) {
    const key = String(event.seq);
    switch (event.type) {
      case "message": {
        for (const streamed of streaming.get(event.id) ?? []) dropped.add(streamed);
        streaming.delete(event.id);
        rows.push({
          key,
          type: "message",
          role: event.role,
          text: event.text,
          ...(event.thinking === undefined ? {} : { thinking: event.thinking }),
          ...(event.thinkingMs === undefined ? {} : { thinkingMs: event.thinkingMs }),
          ...(event.images === undefined ? {} : { images: event.images }),
        });
        break;
      }
      case "delta":
      case "thinking": {
        rows.push({
          key,
          type: "streaming",
          text: event.text,
          thinking: event.type === "thinking",
        });
        streaming.set(event.messageId, [...(streaming.get(event.messageId) ?? []), key]);
        break;
      }
      case "tool": {
        const index = tools.get(event.id);
        const held = index === undefined ? undefined : rows[index];
        if (index !== undefined && held?.type === "tool") {
          rows[index] = { ...held, ...toolFields(event) };
          break;
        }
        tools.set(event.id, rows.length);
        rows.push({ key, type: "tool", ...toolFields(event) });
        break;
      }
      case "permission": {
        cards.set(event.id, rows.length);
        rows.push({ key, type: "permission", card: event });
        break;
      }
      case "permission-resolved": {
        // The newest card under an id is the one alive: a harness reuses ids, and a card this
        // reader never saw (an older page it has not scrolled to) says nothing it could show.
        const index = cards.get(event.id);
        cards.delete(event.id);
        const held = index === undefined ? undefined : rows[index];
        if (index !== undefined && held?.type === "permission") {
          rows[index] = { ...held, decision: event.decision };
        }
        // A question is settled by the same word, because a harness hands a questionnaire to the
        // same callback a permission goes through. Its card closes here rather than waiting for a
        // `question-closed` no harness in this build sends.
        const asked = questions.get(event.id);
        questions.delete(event.id);
        const question = asked === undefined ? undefined : rows[asked];
        if (asked !== undefined && question?.type === "question") {
          rows[asked] = { ...question, closed: true, decision: event.decision };
        }
        break;
      }
      case "desk-prompt": {
        desks.set(event.id, rows.length);
        rows.push({
          key,
          type: "desk-prompt",
          kind: event.kind,
          closed: false,
          ...(event.title === undefined ? {} : { title: event.title }),
        });
        break;
      }
      case "desk-prompt-closed": {
        const index = desks.get(event.id);
        desks.delete(event.id);
        const held = index === undefined ? undefined : rows[index];
        if (index !== undefined && held?.type === "desk-prompt") {
          rows[index] = { ...held, closed: true };
        }
        break;
      }
      case "question": {
        questions.set(event.id, rows.length);
        rows.push({ key, type: "question", card: event, closed: false });
        break;
      }
      case "question-closed": {
        const index = questions.get(event.id);
        questions.delete(event.id);
        const held = index === undefined ? undefined : rows[index];
        if (index !== undefined && held?.type === "question") {
          rows[index] = { ...held, closed: true };
        }
        break;
      }
      case "question-result": {
        const index = questions.get(event.id);
        const held = index === undefined ? undefined : rows[index];
        if (index === undefined || held?.type !== "question") break;
        // A refusal leaves the card up, with the reason, so the operator can try again; an
        // acceptance says nothing the settlement is not about to say, so a refusal it had before
        // goes away with it. No harness in this build sends one yet — a refusal reaches the client
        // as an `error` reply, and the page says it — but the protocol has the event, so a reader
        // that ignored it would draw a card the agent has already refused.
        if (event.ok) {
          const { refusal: _refused, ...open } = held;
          rows[index] = open;
        } else {
          rows[index] = { ...held, refusal: event.reason ?? "no reason given" };
        }
        break;
      }
      case "notice": {
        if (event.id !== undefined) {
          const previous = notices.get(event.id);
          if (previous !== undefined) dropped.add(previous);
          notices.set(event.id, key);
        }
        rows.push({ key, type: "notice", level: event.level, message: event.message });
        break;
      }
      case "status": {
        rows.push({
          key,
          type: "status",
          status: event.status,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
        });
        break;
      }
      case "raw": {
        rows.push({ key, type: "raw", stream: event.stream, text: event.text });
        break;
      }
      case "usage": {
        const reported = event.sessionCostUsd;
        const costUsd =
          event.costUsd ??
          (reported === undefined || sessionUsd === undefined ? undefined : reported - sessionUsd);
        if (reported !== undefined) sessionUsd = reported;
        rows.push({
          key,
          type: "usage",
          ...(event.input === undefined ? {} : { input: event.input }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.cacheRead === undefined ? {} : { cacheRead: event.cacheRead }),
          ...(event.cacheWrite === undefined ? {} : { cacheWrite: event.cacheWrite }),
          // A negative difference is not a price: a harness that restarts its session reports a
          // lower total than the one before it.
          ...(costUsd === undefined || costUsd < 0 ? {} : { costUsd }),
          ...(reported === undefined ? {} : { sessionUsd: reported }),
        });
        break;
      }
      case "context": {
        rows.push({ key, type: "context", used: event.used, window: event.window });
        break;
      }
      case "limits": {
        rows.push({ key, type: "limits", provider: event.provider });
        break;
      }
      default:
        // Every other kind is a fact the transcript does not draw: a mode, a frame of the agent's
        // own stderr, a usage report with nothing to show.
        break;
    }
  }

  return rows.filter((row) => !dropped.has(row.key));
}

type UsageRow = Extract<Row, { type: "usage" }>;

/** The newest usage figures the agent reported, as the details rail shows them. */
export interface LatestUsage {
  /** The newest usage report: one turn's or one message's tokens, as the harness counts them. */
  last?: UsageRow;
  /** The session's running cost from the newest report that carried one. */
  sessionUsd?: number;
  /** The newest context window reading. */
  context?: { used: number; window: number };
}

/**
 * The newest of each usage figure among `rows`. Each is a value the agent reported, read as it
 * came: nothing is summed, because a client only holds the pages it has read.
 */
export function latestUsage(rows: readonly Row[]): LatestUsage {
  const found: LatestUsage = {};
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.type === "usage") {
      found.last ??= row;
      if (found.sessionUsd === undefined && row.sessionUsd !== undefined) {
        found.sessionUsd = row.sessionUsd;
      }
    } else if (row?.type === "context") {
      found.context ??= { used: row.used, window: row.window };
    }
    if (found.last !== undefined && found.sessionUsd !== undefined && found.context !== undefined) {
      break;
    }
  }
  return found;
}

/** What a tool event says about the call, without the fields its first event already carried. */
function toolFields(event: ToolEvent): {
  name: string;
  status: ToolEvent["status"];
  args?: string;
  result?: string;
  durationMs?: number;
} {
  return {
    name: event.name,
    status: event.status,
    ...(event.args === undefined ? {} : { args: summarizeArgs(event.args) }),
    ...(event.result === undefined ? {} : { result: event.result }),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
  };
}
