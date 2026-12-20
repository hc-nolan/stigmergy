// Between the hub and its clients.

import type { Capability } from "./capability.ts";
import type { StoredEvent } from "./events.ts";
import type { HarnessName, SessionInfo } from "./session.ts";
import type { SessionId } from "./session-id.ts";
import type {
  CommandInfo,
  ImageAttachment,
  ModelInfo,
  QuestionAnswer,
  QueuedMessage,
} from "./shapes.ts";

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
   * `steer`, the one command both harnesses implement as an interrupt (ADR 0029).
   */
  | { type: "queueSteer"; id: string }
  | { type: "abort" }
  /**
   * Stop the session's agent. Hub-owned, so every session takes it; the row and transcript stay and
   * the status becomes `exited` with one notice saying why.
   */
  | { type: "close" }
  /**
   * Remove the session for good: stop any live agent, delete the host's raw log and erase the row,
   * its events and its search entries. Hub-owned, like `close`; the client confirms first.
   */
  | { type: "delete" }
  | { type: "permission"; id: string; value?: string; confirmed?: boolean; cancelled?: boolean }
  /** Answer a `question` event: every question, or `cancel` to decline it. */
  | { type: "answer"; id: string; answers?: QuestionAnswer[]; cancel?: boolean }
  /** Switch permission mode mid-session, to a value from the harness's own list. */
  | { type: "mode"; mode: string }
  /** Switch model mid-session, to a `value` from the harness's own list. */
  | { type: "model"; value: string }
  /** Switch reasoning level, to one the harness reported this session's model offers. */
  | { type: "thinking"; level: string }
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
  /**
   * In `seq` order. Not contiguous: a coalesced turn leaves gaps (ADR 0022). An empty page — a
   * cursor past the tail, or before the first event — is not an error, and has both flags false.
   */
  events: StoredEvent[];
  /** The session's newest `seq` when the page was read; 0 for an empty log. */
  tail: number;
  /** Events exist before the first one on this page. */
  older: boolean;
  /** Events exist after the last one on this page (it ended before `tail`). */
  newer: boolean;
}

// Envelope ----------------------------------------------------------------------------------

/** One harness the host can run, as the client sees it before it picks one to spawn. */
export interface HarnessInfo {
  name: HarnessName;
  capabilities: readonly Capability[];
  /**
   * This session can be started here: the host has the CLI hostd probes for, and the hub carries
   * whatever else the harness needs to run (for one with a companion, its bundle). A client offers a
   * harness on this and nothing else, so it is the hub's answer to "may I spawn this", not to "is the
   * CLI on that machine".
   */
  installed: boolean;
  /**
   * The version hostd's probe reported, when it answered at all. It can be present while `installed`
   * is false: a host with the CLI and a hub whose companion was never built knows the version and
   * still cannot run a session.
   */
  version?: string;
}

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
   * up from the log first, in order, then the session's `session` and `queue` frames. Following
   * again replaces the earlier follow.
   */
  | { type: "follow"; id: number; sessionId: SessionId; after: number }
  | { type: "unfollow"; id: number; sessionId: SessionId }
  /**
   * The models a harness offers, for the new-session sheet — which opens before there is a session
   * to ask. Answered with what that harness last reported, so it can be empty: a harness nothing
   * has run yet is offered on its own default, which is the one it would have run anyway.
   */
  | { type: "models"; id: number; harness: HarnessName }
  /** Start a new session. M1 carries the harness and a cwd; the rest is accepted but may be refused. */
  | {
      type: "spawn";
      id: number;
      harness: HarnessName;
      cwd: string;
      model?: string;
      mode?: string;
      resume?: string;
      fork?: boolean;
      /** The command a terminal session runs. Absent: the host user's login shell. */
      command?: string;
      /** A terminal's grid at start, from the view that will draw it. */
      cols?: number;
      rows?: number;
    };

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
  | { type: "spawned"; id: number; sessionId: SessionId }
  | { type: "models"; id: number; items: ModelInfo[] }
  | { type: "error"; id: number; error: ClientError };

/** What the hub sends a client: replies, and frames. Only `event` is part of a transcript. */
export type HubFrame =
  | ClientReply
  /** One event of a followed session. */
  | { type: "event"; sessionId: SessionId; event: StoredEvent }
  /** The session's row, whole. Live state: broadcast on change, never stored. */
  | { type: "session"; session: SessionInfo }
  /** The session is gone: drop its card, tab and cached state. Broadcast to every connection. */
  | { type: "removed"; sessionId: SessionId }
  /** The harnesses this hub may spawn, from hostd's inventory. Sent after `hello`. */
  | { type: "harnesses"; items: HarnessInfo[] }
  /** The whole queue, not a delta, so a client never reconciles an edit. Never stored. */
  | { type: "queue"; sessionId: SessionId; items: QueuedMessage[] }
  /**
   * What this session's agent says it offers: the models it can switch to, the thinking levels this
   * model has, and the slash commands it takes. Live state, so it is rewritten wholesale and
   * snapshotted per attach (G3) and never appended to the transcript — a picker's contents are not a
   * line of it. Empty means the agent has not answered yet, which a client shows rather than
   * guessing a list.
   */
  | {
      type: "options";
      sessionId: SessionId;
      models: ModelInfo[];
      thinkingLevels: string[];
      commands: CommandInfo[];
    }
  /** Show this on the device. About an event, not part of the transcript. */
  | { type: "notify"; id: string; title: string; body: string; tag: string };

/**
 * What a client does with a followed session's event, given the last `seq` it applied: `apply` a
 * newer one, `skip` one it already has (a page and the follow overlapped). A jump is not a gap: the
 * hub streams from the log in order, and coalescing leaves legal holes, so a client cannot tell a
 * lost frame from a deleted delta and must not try (ADR 0022).
 */
export function placeEvent(last: number, seq: number): "apply" | "skip" {
  return seq > last ? "apply" : "skip";
}
