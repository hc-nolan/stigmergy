import type { SessionStatus } from "./session.ts";
import type {
  DeskPromptKind,
  ImageAttachment,
  LimitWindow,
  PermissionKind,
  PermissionOption,
  QuestionData,
  SubagentInfo,
  TodoItem,
} from "./shapes.ts";

/**
 * One event of a session's transcript: what a harness translator emits, and what the hub's event
 * log stores. A new kind means every translator and the client learn it.
 *
 * Live state the hub rewrites wholesale (the session row, the queue) and device notifications are
 * not events. They travel as their own frames (`HubFrame`) and are never stored, so a reader of the
 * log can never replay a stale one.
 */
export type SessionEvent =
  /** `since` (epoch ms) rides on `running`: when the turn began, not when a client saw it. */
  | { type: "status"; status: SessionStatus; detail?: string; since?: number }
  | {
      type: "message";
      id: string;
      role: "user" | "assistant";
      text: string;
      thinking?: string;
      thinkingMs?: number;
      /** What the operator pasted with their words, read back from the frame the agent got. */
      images?: ImageAttachment[];
    }
  /** `messageId` is the `id` of the `message` this streams into. */
  | { type: "delta"; messageId: string; text: string }
  | { type: "thinking"; messageId: string; text: string }
  /**
   * A tool call arrives at least twice under one `id`: announced with `args`, then settled with
   * a `status` and `result` and no `args`. A reader keeps the args it already has.
   */
  | {
      type: "tool";
      id: string;
      name: string;
      args?: unknown;
      status: "running" | "ok" | "error";
      result?: string;
      durationMs?: number;
      /** Set for a subagent call: what each child agent is doing. */
      subagents?: SubagentInfo[];
      /** Set for a to-do call: the agent's list as it stands now. */
      todos?: TodoItem[];
    }
  /**
   * The permission mode the harness reports the session is in. Its values belong to the harness, so
   * a reader shows them and never interprets them. Emitted from the frames that carry one, because
   * the mode has two writers — the client's command and the agent itself (ADR 0032):
   */
  | { type: "mode"; mode: string }
  | {
      type: "permission";
      id: string;
      kind: PermissionKind;
      title: string;
      message?: string;
      options?: PermissionOption[];
      placeholder?: string;
      prefill?: string;
      /** How long the agent waits for an answer before it gives up. */
      timeoutMs?: number;
    }
  | { type: "permission-resolved"; id: string; decision: string }
  /** The agent is waiting for the operator to answer these questions. */
  | { type: "question"; id: string; questions: QuestionData[] }
  | { type: "question-closed"; id: string }
  /** The verdict on an `answer` command; a refusal leaves the card up. */
  | { type: "question-result"; id: string; ok: boolean; reason?: string }
  /**
   * The agent is blocked on a dialog only the host's own screen can answer. Reported, not
   * answerable: the card says so instead of showing a turn that simply stops.
   */
  | { type: "desk-prompt"; id: string; kind: DeskPromptKind; title?: string }
  | { type: "desk-prompt-closed"; id: string }
  | { type: "raw"; stream: "stdout" | "stderr"; text: string }
  /**
   * What one turn, or one message, consumed, as the harness reported it. Nothing here is worked out
   * across frames: a reader sums tokens itself rather than reading a translator's sum, because a
   * translator's sum is a value a rebuilt translator could not recover (ADR 0027). A cumulative
   * figure a harness reports is a different thing — it spans the session and is the harness's own.
   *
   * `input` and `output` are the prompt and completion tokens; `cacheRead` and `cacheWrite` are the
   * prompt tokens served from, and written to, the provider's cache. The cached ones are most of a
   * long session's cost and are reported separately, so a row that showed only `input` would show
   * the cheap part. A harness that does not report them leaves them out.
   *
   * `costUsd` is the cost of what this event covers. `sessionCostUsd` is a running total for the
   * session, which a harness that reports one makes cumulative: a reader takes one row's cost by
   * subtracting the previous `sessionCostUsd` it holds, and shows no price for the earliest one it
   * holds. Both are the harness's own arithmetic over the usage it reported, not a bill — a proxy
   * between the harness and the provider can make the two differ — so a client shows them as
   * estimates.
   */
  | {
      type: "usage";
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      costUsd?: number;
      sessionCostUsd?: number;
    }
  /** Tokens in the model's context window right now, out of `window`. */
  | { type: "context"; used: number; window: number }
  /**
   * A metered plan's usage windows. They belong to the account, so a client keeps the newest
   * report (`at`, epoch ms) per `provider`, whichever session it came from. Empty `windows`:
   * this session no longer runs on a metered plan.
   */
  | { type: "limits"; provider: string; at: number; windows: LimitWindow[] }
  | {
      type: "notice";
      level: "info" | "warning" | "error";
      message: string;
      /**
       * A notice that may be sent again. Each send is its own stored event, so the log stays
       * append-only and a reindex reproduces every copy. A reader shows only the copy with the
       * highest `seq` per id, so a live stream, a page and a replay all converge on one line.
       */
      id?: string;
    }
  /**
   * One chunk of a terminal's output, in order, as text. A reader draws a terminal by feeding it
   * every chunk from the first one, because each byte depends on the screen the earlier ones left.
   */
  | { type: "terminal"; data: string }
  /** The grid, in character cells, that the terminal output after this event is drawn for. */
  | { type: "terminal-size"; cols: number; rows: number };

export type SessionEventType = SessionEvent["type"];

/** Every event kind, for storage and runtime checks. Tests keep it equal to the union. */
export const SESSION_EVENT_TYPES = [
  "status",
  "message",
  "delta",
  "thinking",
  "tool",
  "mode",
  "permission",
  "permission-resolved",
  "question",
  "question-closed",
  "question-result",
  "desk-prompt",
  "desk-prompt-closed",
  "raw",
  "usage",
  "context",
  "limits",
  "notice",
  "terminal",
  "terminal-size",
] as const satisfies readonly SessionEventType[];

export function isSessionEventType(value: unknown): value is SessionEventType {
  return typeof value === "string" && (SESSION_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * An event as the log holds it. `seq` is minted by the hub and is the only cursor a reader uses.
 * It starts at 1 and always rises, but it is a position and not a count: coalescing a turn deletes
 * its deltas, so gaps are legal and paging is strictly `seq > after` ([0022](../../../docs/decisions/0022-seq-is-a-cursor.md)).
 * `ts` is epoch ms.
 */
export type StoredEvent = SessionEvent & { seq: number; ts: number };

/** The id of the message an event belongs to: a `message`'s own id, or the `messageId` a delta
 * streams into. Every other kind belongs to no message, so the column holds one thing only and
 * `group by message_id` groups by message. */
export function messageIdOf(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "message":
      return event.id;
    case "delta":
    case "thinking":
      return event.messageId;
    default:
      return undefined;
  }
}
