// How a session reads in the list, as rules rather than markup (ADR 0029): one line of hint, and
// whether an unread answer is marked. Kept out of the component so a test holds what the operator
// sees, and so the four states are decided in one place rather than in a template.

import type { SessionInfo } from "@stigmergy-dev/protocol";

/**
 * Whether the row marks an unread answer. A turn that settled while nothing was following is the
 * one state the desk exists for, so it is shown even when the session is otherwise quiet.
 */
export function showsUnread(session: Pick<SessionInfo, "unread">): boolean {
  return session.unread === true;
}

/** The row's one line: what the session is doing, loudest state first. */
export function hint(session: Pick<SessionInfo, "busy" | "waiting" | "unread" | "status">): string {
  if (session.busy) return "working";
  if (session.waiting === true) return "waiting on you";
  if (showsUnread(session)) return "unread";
  return session.status;
}
