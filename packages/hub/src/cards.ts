// The cards a session has raised and not yet settled (ADR 0029, 0030): a permission, a question, a
// desk prompt. The hub keeps them as a map of id to kind, because a replayed event must not count
// twice and because an answer is only an answer for the kind of card it settles — a permission
// command carrying a question's id is a silent drop waiting to happen, not an answer.
//
// It is rebuilt from the log, because a restart empties memory while the agent is still blocked on
// the card it raised before it.

import type { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionId } from "@stigmergy-dev/protocol";

/** The card kinds the hub can track. A desk prompt is tracked and never answerable. */
export type CardKind = "permission" | "question" | "desk-prompt";

/** A card a session is waiting on. */
export interface OpenCard {
  kind: CardKind;
  /**
   * When the agent stops waiting, from the card's own `timeoutMs`. Absent means it waits for as long
   * as it takes. A timed-out card raises no settlement event — the harness simply gives up — so the
   * hub has to let it expire or it would approve answers the agent has long since abandoned.
   */
  expiresAt?: number;
}

/** The event kinds that raise a card, and the ones that settle it. */
export const CARD_RAISED = ["permission", "question", "desk-prompt"] as const;
export const CARD_SETTLED = [
  "permission-resolved",
  "question-closed",
  "desk-prompt-closed",
] as const;

/**
 * Apply one event to a map of open cards: a raised card is added, a settled one removed. Anything
 * else — a message, a status, a settlement arriving twice — changes nothing.
 */
export function trackCard(
  cards: Map<string, OpenCard>,
  event: SessionEvent & { ts: number },
): void {
  const id = "id" in event && typeof event.id === "string" ? event.id : undefined;
  if (id === undefined) return;
  switch (event.type) {
    case "permission":
    case "question":
    case "desk-prompt": {
      const timeoutMs = "timeoutMs" in event ? event.timeoutMs : undefined;
      cards.set(id, {
        kind: event.type,
        ...(typeof timeoutMs === "number" && timeoutMs > 0
          ? { expiresAt: event.ts + timeoutMs }
          : {}),
      });
      return;
    }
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
 * cards are a handful per turn, and the kind is folded in memory.
 */
export function openCards(db: DatabaseSync, sessionId: SessionId): Map<string, OpenCard> {
  const rows = db
    .prepare(
      "select ts, payload from event where session_id = ? and kind in (" +
        [...CARD_RAISED, ...CARD_SETTLED].map(() => "?").join(", ") +
        ") order by seq",
    )
    .all(sessionId, ...CARD_RAISED, ...CARD_SETTLED) as {
    ts: number;
    payload: string;
  }[];
  const cards = new Map<string, OpenCard>();
  for (const row of rows) {
    // The payload carries the event; `ts` comes from the row's own copy so a card's deadline is
    // measured from when it was raised, not from when the log was read.
    const event = JSON.parse(row.payload) as SessionEvent;
    trackCard(cards, { ...event, ts: row.ts } as SessionEvent & { ts: number });
  }
  return cards;
}

/** Drop the cards the agent has stopped waiting for, in place, so a stale card is not a state. */
export function pruneCards(cards: Map<string, OpenCard>, now: number): Map<string, OpenCard> {
  for (const [id, card] of cards) {
    if (card.expiresAt !== undefined && card.expiresAt <= now) cards.delete(id);
  }
  return cards;
}

/** Whether `id` is a live card of the kind an answer of `kind` settles. */
export function isOpen(
  cards: Map<string, OpenCard>,
  id: string,
  kind: CardKind,
  now: number,
): boolean {
  const card = pruneCards(cards, now).get(id);
  return card !== undefined && card.kind === kind;
}
