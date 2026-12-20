import type { Capability } from "./capability.ts";
import type { SessionId } from "./session-id.ts";
import type { ImageAttachment } from "./shapes.ts";

/**
 * A harness's name (`pi`, `claude`, `pty`, …). Deliberately an open string: the protocol holds
 * no list of harnesses, and the client never branches on one.
 */
export type HarnessName = string;

export type SessionStatus = "starting" | "running" | "idle" | "exited" | "error";

/** What a live session is doing right now, for a one-line hint. */
export interface SessionActivity {
  /** Decides how the hint reads: a tool is quiet, a card is the loud one. */
  kind: "tool" | "thinking" | "writing" | "permission" | "question" | "desk";
  /** One clipped line: `bash · git status`, `needs approval · Allow Bash?`. */
  label: string;
}

/**
 * A session's usage over the whole log, folded by the hub from its `usage` events. A field no
 * report carried is absent, and the cost is the harness's own estimate rather than a bill.
 */
export interface SessionUsage {
  /** Prompt tokens, summed over the log. */
  input?: number;
  /** Completion tokens, summed over the log. */
  output?: number;
  /** Prompt tokens served from the provider's cache, summed over the log. */
  cacheRead?: number;
  /** Prompt tokens written to the provider's cache, summed over the log. */
  cacheWrite?: number;
  /**
   * Estimated cost in USD: the newest running total a harness reported plus the totals a restart
   * superseded, or the sum of per-event costs when the harness reports no running total.
   */
  costUsd?: number;
}

/**
 * A session as the client sees it. This is live state the hub rewrites wholesale, so it travels
 * as a `session` frame and is never stored as an event.
 */
export interface SessionInfo {
  id: SessionId;
  /** The host it runs on; also the first half of `id`. */
  host: string;
  harness: HarnessName;
  /** What the client may offer for this session. */
  capabilities: Capability[];
  cwd: string;
  title: string;
  /** Epoch ms. */
  createdAt: number;
  status: SessionStatus;
  model?: string;
  /** The reasoning level the agent reports it is at. Read from the agent, never assumed. */
  thinkingLevel?: string;
  /** The permission mode the agent reports it is in. Its values belong to the harness. */
  mode?: string;
  /** The command a terminal session runs. */
  command?: string;
  /** Set when the session was resumed from a stored agent session. */
  resumedFrom?: string;
  /** Set when the session is a fork of a stored agent session. */
  forkedFrom?: string;
  /** The harness's own session id, which resume and fork take. Never a key for anything durable. */
  agentSessionId?: string;
  /** The cwd's checked-out git branch, when it is a repository. */
  branch?: string;
  /** The agent process, when the session owns one. */
  pid?: number;
  busy: boolean;
  /** When the current turn began (epoch ms); set only while `busy`. */
  busySince?: number;
  /** A card (question or permission) is waiting on the operator. */
  waiting?: boolean;
  /** The last turn ended with nobody watching, and the operator has not opened the answer yet. */
  unread?: boolean;
  /** Detached subagents still working after the turn ended. */
  background?: number;
  /** When the last turn ended (epoch ms). */
  idleSince?: number;
  /** The tool, reply or card it is on right now; absent while idle. Derived from the events. */
  activity?: SessionActivity;
  /** Totals over the whole transcript; absent until the harness has reported usage. */
  usage?: SessionUsage;
}

export interface CreateSessionRequest {
  /** The host to spawn on. The hub mints the session id from it. */
  host: string;
  harness: HarnessName;
  cwd: string;
  prompt?: string;
  /** Inline images for the first prompt. */
  images?: ImageAttachment[];
  /** A stored agent session to resume. */
  resume?: string;
  /** With `resume`: start a new agent session branched from that one. */
  fork?: boolean;
  /** The command a terminal session runs. */
  command?: string;
  name?: string;
  /** The permission mode to start in, from the harness's own list. */
  mode?: string;
  /** The model to start on, named the way the harness's model list names it. Absent: its default. */
  model?: string;
  /** A terminal's grid at start, from the view that will draw it. */
  cols?: number;
  rows?: number;
}
