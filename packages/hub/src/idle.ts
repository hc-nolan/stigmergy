// When the hub stops an agent that nobody is using, and never before (ADR 0029).
//
// The hub does not end a session itself, because the event log is the product and is never
// trimmed (G1). So "idle-close" means exactly one thing here: stop the relay. The row, the status
// and the transcript stay, and opening the session again spawns or resumes an agent for it.
//
// The window is off by default (`0`), so an exit-check week is measured with no agent killed under
// the operator. M3 gives hosts a configured window and turns it on.

import type { SessionRecord } from "./sessions.ts";

/** Minutes of quiet before an idle session's agent is stopped. `0` — the default — never is. */
export const DEFAULT_IDLE_CLOSE_MINUTES = 0;

/** What the hub knows that bears on closing a session, kept separate so the rule is a pure one. */
export interface IdleCandidate {
  session: SessionRecord;
  /** Clients following the session right now. One is enough to keep it. */
  followers: number;
  /** Cards waiting on the operator: a permission or a question with no answer yet. */
  pendingCards: number;
  /** Messages queued behind the turn, or a head that has been sent and has not started yet. */
  queued: number;
  /** The turn in flight, as the row's status reports it. */
  busy: boolean;
  /**
   * The session is a terminal. Closing one loses its live state — the shell's directory, a running
   * process, a login — which no reopening brings back.
   */
  terminal: boolean;
}

/**
 * Whether this session may be stopped. Every clause is something to lose: a turn in flight, a card
 * the agent is blocked on, words waiting to go, an answer nobody has opened, a client watching (a
 * session that vanishes under a reader reads as a crash), a terminal, or a window of `0`, which is
 * "never".
 */
export function idleForClose(candidate: IdleCandidate, now: number, windowMs: number): boolean {
  if (windowMs <= 0) return false;
  if (candidate.terminal) return false;
  if (candidate.followers > 0) return false;
  if (candidate.busy) return false;
  if (candidate.pendingCards > 0) return false;
  if (candidate.queued > 0) return false;
  if (candidate.session.unread) return false;
  if (candidate.session.status === "exited" || candidate.session.status === "error") return false;
  return now - candidate.session.lastActivity >= windowMs;
}
