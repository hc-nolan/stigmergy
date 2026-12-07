// Between the hub and its clients.

import type { StoredEvent } from "./events.ts";
import type { SessionInfo } from "./session.ts";
import type { SessionId } from "./session-id.ts";
import type { ImageAttachment, QuestionAnswer, QueuedMessage } from "./shapes.ts";

/** What a client asks a session to do. */
export type ClientCommand =
  | { type: "prompt"; text: string; images?: ImageAttachment[] }
  | { type: "steer"; text: string }
  | { type: "followUp"; text: string; images?: ImageAttachment[] }
  /** Rewrite a message still waiting behind the turn, keeping its images. */
  | { type: "queueEdit"; id: string; text: string }
  | { type: "queueRemove"; id: string }
  /**
   * Send a waiting message now instead of after the turn. It leaves the queue and goes down as a
   * `prompt`, which interrupts the turn in flight; with no turn in flight it is simply the next one.
   */
  | { type: "queueSteer"; id: string }
  | { type: "abort" }
  | { type: "permission"; id: string; value?: string; confirmed?: boolean; cancelled?: boolean }
  /** Answer a `question` event: every question, or `cancel` to decline it. */
  | { type: "answer"; id: string; answers?: QuestionAnswer[]; cancel?: boolean }
  /** Switch permission mode mid-session, to a value from the harness's own list. */
  | { type: "mode"; mode: string }
  | { type: "input"; text: string }
  | { type: "key"; key: string }
  /** Terminal only: the client's grid changed size. */
  | { type: "resize"; cols: number; rows: number }
  /**
   * Whether the page showing this session is visible and focused, so the hub keeps notifications
   * quiet while the operator is looking. Per connection: a phone in a pocket is connected too.
   */
  | { type: "visibility"; visible: boolean; focused: boolean };

/**
 * A page of a session's transcript: the one read every client uses. With neither cursor it is the
 * tail; `after` reads forward (reattach, live catch-up), `before` reads back (scrolling up).
 */
export type EventsQuery = { sessionId: SessionId; limit?: number } & (
  | { after?: undefined; before?: undefined }
  | { after: number; before?: undefined }
  | { before: number; after?: undefined }
);

export interface EventPage {
  sessionId: SessionId;
  /** In `seq` order, contiguous. */
  events: StoredEvent[];
  /** The session's newest `seq` when the page was read; 0 for an empty log. */
  tail: number;
  /** Events exist before the first one on this page. */
  older: boolean;
  /** Events exist after the last one on this page (it ended before `tail`). */
  newer: boolean;
}

// Envelope ----------------------------------------------------------------------------------

/**
 * What a client sends the hub. `id` is the client's own, unique per connection, and the hub
 * answers each message with exactly one reply carrying it. See docs/decisions/0010.
 */
export type ClientMessage =
  /**
   * Accepted (`ok`) means the hub took the command, not that the agent did it: a refusal the
   * agent reports later arrives as an event (a `notice`, a `question-result`) in the transcript.
   */
  | { type: "command"; id: number; sessionId: SessionId; command: ClientCommand }
  /** Read a page. Answered with a `page` reply. */
  | { type: "events"; id: number; query: EventsQuery }
  /**
   * Follow a session live from `after`. The hub sends every event with a higher `seq`, catching
   * up from the log first, in order and with no gaps, then the session's `session` and `queue`
   * frames. Following again replaces the earlier follow.
   */
  | { type: "follow"; id: number; sessionId: SessionId; after: number }
  | { type: "unfollow"; id: number; sessionId: SessionId };

export type ClientErrorCode =
  | "unauthorized"
  | "not-found"
  | "bad-request"
  /** The session's harness has no capability for this command: reported, not answerable. */
  | "unsupported"
  | "failed";

export interface ClientError {
  code: ClientErrorCode;
  message: string;
}

export type ClientReply =
  | { type: "ok"; id: number }
  | { type: "page"; id: number; page: EventPage }
  | { type: "error"; id: number; error: ClientError };

/** What the hub sends a client: replies, and frames. Only `event` is part of a transcript. */
export type HubFrame =
  | ClientReply
  /** One event of a followed session. */
  | { type: "event"; sessionId: SessionId; event: StoredEvent }
  /** The session's row, whole. Live state: broadcast on change, never stored. */
  | { type: "session"; session: SessionInfo }
  /** The whole queue, not a delta, so a client never reconciles an edit. Never stored. */
  | { type: "queue"; sessionId: SessionId; items: QueuedMessage[] }
  /** Show this on the device. About an event, not part of the transcript. */
  | { type: "notify"; id: string; title: string; body: string; tag: string };

/**
 * What a client does with a followed session's event, given the last `seq` it applied:
 * `apply` the next one, `skip` one it already has (a page and the follow overlapped), or `gap`
 * when one is missing, in which case it follows again from `last`. `seq` is contiguous per
 * session, so this is the whole ordering rule.
 */
export function placeEvent(last: number, seq: number): "apply" | "skip" | "gap" {
  if (seq === last + 1) return "apply";
  return seq <= last ? "skip" : "gap";
}
