// The cards a session has raised and not yet settled (ADR 0029, 0030): a permission, a question, a
// desk prompt. The hub keeps this as a set of ids rather than a count, because a replayed event must
// not count twice — and it rebuilds the set from the log, because a restart empties memory while the
// agent is still blocked on the card it raised before it.

import type { DatabaseSync } from "node:sqlite";
import type { SessionId, StoredEvent } from "@stigmergy-dev/protocol";

/** The event kinds that raise a card, and the ones that settle it. */
export const CARD_RAISED = ["permission", "question", "desk-prompt"] as const;
export const CARD_SETTLED = [
  "permission-resolved",
  "question-closed",
  "desk-prompt-closed",
] as const;

/**
 * Apply one event to a set of open cards: a raised card is added, a settled one removed. Anything
 * else — a message, a status, the card's own settlement arriving twice — changes nothing.
 */
export function trackCard(cards: Set<string>, event: StoredEvent): void {
  const id = "id" in event && typeof event.id === "string" ? event.id : undefined;
  if (id === undefined) return;
  switch (event.type) {
    case "permission":
    case "question":
    case "desk-prompt":
      cards.add(id);
      return;
    case "permission-resolved":
    case "question-closed":
    case "desk-prompt-closed":
      cards.delete(id);
      return;
    default:
      return;
  }
}

/**
 * The cards a session has open, read back from the log. This is what adoption and a restart need:
 * the agent is still blocked on a card it raised before the hub came back, so an answer that
 * arrives now must not be refused as an unknown id.
 *
 * The query is bounded by the number of cards a session has ever raised, not by its events: the
 * cards are a handful per turn and the index is on `(session_id, seq)` with the kind folded in
 * memory. A session with none costs one scan of its own rows.
 */
export function openCards(db: DatabaseSync, sessionId: SessionId): Set<string> {
  const rows = db
    .prepare(
      "select kind, payload from event where session_id = ? and kind in (" +
        [...CARD_RAISED, ...CARD_SETTLED].map(() => "?").join(", ") +
        ") order by seq",
    )
    .all(sessionId, ...CARD_RAISED, ...CARD_SETTLED) as {
    kind: string;
    payload: string;
  }[];
  const cards = new Set<string>();
  for (const row of rows) trackCard(cards, JSON.parse(row.payload) as StoredEvent);
  return cards;
}
