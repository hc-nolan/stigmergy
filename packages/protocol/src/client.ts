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
  /** In `seq` order. */
  events: StoredEvent[];
  /** The session's newest `seq` when the page was read; 0 for an empty log. */
  tail: number;
  /** Older events exist before the first one on this page. */
  more: boolean;
}

/** What the hub sends a client. Only `event` is part of a transcript. */
export type HubFrame =
  | { type: "event"; sessionId: SessionId; event: StoredEvent }
  /** The session's row, whole. Live state: broadcast on change, never stored. */
  | { type: "session"; session: SessionInfo }
  /** The whole queue, not a delta, so a client never reconciles an edit. Never stored. */
  | { type: "queue"; sessionId: SessionId; items: QueuedMessage[] }
  /** Show this on the device. About an event, not part of the transcript. */
  | { type: "notify"; id: string; title: string; body: string; tag: string };
