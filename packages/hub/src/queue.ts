// The console's queue: what the operator typed while the agent was busy (ADR 0029).
//
// It is live state rather than history — broadcast whole on every change and snapshotted on attach —
// but it is on disk, because a deploy must not eat words somebody typed. Order is the whole point,
// so `position` is a per-session counter rather than a list index: an item that is put back at the
// head (`restore`) takes a position below every other, and nothing has to be renumbered.
//
// The hub mints the id, so two clients editing at once are editing the same item. That id is never a
// harness's and never durable anywhere but here.

import { randomUUID } from "node:crypto";
import type { ImageAttachment, QueuedMessage, SessionId } from "@stigmergy-dev/protocol";
import { type Database, transaction } from "./db.ts";

/** One queued message as the hub holds it: the words, and the images that ride with them. */
export interface QueueItem {
  id: string;
  text: string;
  images?: ImageAttachment[];
  createdAt: number;
}

interface QueueRow {
  id: string;
  text: string;
  images: string | null;
  created_at: number;
}

/** The wire shape: the image data stays on the hub, and its count is what the client shows. */
export function toQueuedMessage(item: QueueItem): QueuedMessage {
  return {
    id: item.id,
    text: item.text,
    ...(item.images === undefined || item.images.length === 0
      ? {}
      : { images: item.images.length }),
  };
}

function toItem(row: QueueRow): QueueItem {
  return {
    id: row.id,
    text: row.text,
    createdAt: row.created_at,
    ...(row.images === null ? {} : { images: JSON.parse(row.images) as ImageAttachment[] }),
  };
}

/** Every queued message for a session, in the order it will be sent. */
export function listQueue(db: Database, sessionId: SessionId): QueueItem[] {
  const rows = db
    .prepare(
      "select id, text, images, created_at from queue_item where session_id = ? order by position asc",
    )
    .all(sessionId) as unknown as QueueRow[];
  return rows.map(toItem);
}

/** Add one at the end. The id is minted here, so an edit from any client names the same item. */
export function enqueue(
  db: Database,
  sessionId: SessionId,
  message: { text: string; images?: ImageAttachment[] },
  now: number = Date.now(),
): QueueItem {
  const item: QueueItem = {
    id: randomUUID(),
    text: message.text,
    createdAt: now,
    ...(message.images === undefined || message.images.length === 0
      ? {}
      : { images: message.images }),
  };
  transaction(db, () => {
    const row = db
      .prepare("select coalesce(max(position), 0) as last from queue_item where session_id = ?")
      .get(sessionId) as { last: number } | undefined;
    db.prepare(
      "insert into queue_item (session_id, id, position, text, images, created_at) values (?, ?, ?, ?, ?, ?)",
    ).run(
      sessionId,
      item.id,
      (row?.last ?? 0) + 1,
      item.text,
      item.images === undefined ? null : JSON.stringify(item.images),
      item.createdAt,
    );
  });
  return item;
}

/** Replace an item's words. `false` when it is no longer waiting — sent, or dropped elsewhere. */
export function editQueued(db: Database, sessionId: SessionId, id: string, text: string): boolean {
  const result = db
    .prepare("update queue_item set text = ? where session_id = ? and id = ?")
    .run(text, sessionId, id);
  return Number(result.changes) > 0;
}

/** Drop an item. `false` when it is no longer waiting. */
export function removeQueued(db: Database, sessionId: SessionId, id: string): boolean {
  const result = db
    .prepare("delete from queue_item where session_id = ? and id = ?")
    .run(sessionId, id);
  return Number(result.changes) > 0;
}

/** The message at the head, without taking it. */
export function headOfQueue(db: Database, sessionId: SessionId): QueueItem | undefined {
  const row = db
    .prepare(
      "select id, text, images, created_at from queue_item where session_id = ? order by position asc limit 1",
    )
    .get(sessionId) as QueueRow | undefined;
  return row === undefined ? undefined : toItem(row);
}

/**
 * Take an item out of the queue, which is what makes the send happen. The delete commits before the
 * caller writes the prompt, so a crash between the two can lose one message and can never send one
 * twice (ADR 0029).
 */
export function takeQueued(db: Database, sessionId: SessionId, id: string): QueueItem | undefined {
  return transaction(db, () => {
    const row = db
      .prepare(
        "select id, text, images, created_at from queue_item where session_id = ? and id = ?",
      )
      .get(sessionId, id) as QueueRow | undefined;
    if (row === undefined) return undefined;
    db.prepare("delete from queue_item where session_id = ? and id = ?").run(sessionId, id);
    return toItem(row);
  });
}

/** Put an item back at the head: what a send that the agent refused does, with a notice beside it. */
export function restoreQueued(
  db: Database,
  sessionId: SessionId,
  item: QueueItem,
  now: number = Date.now(),
): void {
  transaction(db, () => {
    const row = db
      .prepare("select coalesce(min(position), 1) as first from queue_item where session_id = ?")
      .get(sessionId) as { first: number } | undefined;
    db.prepare(
      "insert or replace into queue_item (session_id, id, position, text, images, created_at) values (?, ?, ?, ?, ?, ?)",
    ).run(
      sessionId,
      item.id,
      (row?.first ?? 1) - 1,
      item.text,
      item.images === undefined ? null : JSON.stringify(item.images),
      item.createdAt === 0 ? now : item.createdAt,
    );
  });
}
