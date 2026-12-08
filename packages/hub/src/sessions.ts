// A session row: what the hub knows about something it spawned, including how far it has read the
// relay's raw log.
//
// The hub mints the id (`<host>:<uuid>`) and nothing durable is keyed by anything else. This module
// only owns the row's existence and the raw offset; the live half of a session (status, model, the
// agent's own id) is rewritten wholesale as the session runs and belongs to the session manager.

import {
  type HarnessName,
  mintSessionId,
  type SessionId,
  type SessionStatus,
} from "@stigmergy-dev/protocol";
import { boundedLimit, type Database } from "./db.ts";

export interface SessionRecord {
  id: SessionId;
  /** The host it runs on; the first half of `id`. */
  host: string;
  harness: HarnessName;
  cwd: string;
  status: SessionStatus;
  /** Epoch ms. */
  createdAt: number;
  /**
   * The byte offset in the relay's raw log that the hub has translated up to. Durable, because a
   * hub that restarts resumes reading the log from here instead of reindexing the session.
   */
  rawOffset: number;
}

export interface NewSession {
  host: string;
  harness: HarnessName;
  cwd: string;
  /** Defaults to `starting`: the row exists before the relay does. */
  status?: SessionStatus;
}

interface SessionRow {
  id: string;
  host: string;
  harness: string;
  cwd: string;
  status: string;
  created_at: number;
  raw_offset: number;
}

const COLUMNS = "id, host, harness, cwd, status, created_at, raw_offset";

function toRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id as SessionId,
    host: row.host,
    harness: row.harness,
    cwd: row.cwd,
    status: row.status as SessionStatus,
    createdAt: row.created_at,
    rawOffset: row.raw_offset,
  };
}

/** A session's id is minted here, from the host, and never taken from a harness or a host's own id. */
export function createSession(
  db: Database,
  session: NewSession,
  now: number = Date.now(),
): SessionRecord {
  const record: SessionRecord = {
    id: mintSessionId(session.host),
    host: session.host,
    harness: session.harness,
    cwd: session.cwd,
    status: session.status ?? "starting",
    createdAt: now,
    rawOffset: 0,
  };
  db.prepare(
    "insert into session (id, host, harness, cwd, status, created_at, raw_offset) values (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    record.id,
    record.host,
    record.harness,
    record.cwd,
    record.status,
    record.createdAt,
    record.rawOffset,
  );
  return record;
}

export function getSession(db: Database, id: SessionId): SessionRecord | undefined {
  const row = db.prepare(`select ${COLUMNS} from session where id = ?`).get(id) as
    | SessionRow
    | undefined;
  return row === undefined ? undefined : toRecord(row);
}

/** How many sessions a list returns when the caller says nothing, and the most it may ask for. */
export const LIST_LIMIT = 500;
export const MAX_LIST = 1000;

/** Every session, oldest first. Bounded: the hub's session list is a few hundred rows, not a scan. */
export function listSessions(db: Database, limit?: number): SessionRecord[] {
  const rows = db
    .prepare(`select ${COLUMNS} from session order by created_at asc, id asc limit ?`)
    .all(boundedLimit(limit, LIST_LIMIT, MAX_LIST)) as unknown as SessionRow[];
  return rows.map(toRecord);
}

/**
 * Move the hub's position in the relay's raw log. Monotonic: a translator that finishes an older
 * batch after a newer one must not drag the offset back and make the hub re-translate.
 */
export function setRawOffset(db: Database, id: SessionId, offset: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError(`raw offset must be a non-negative integer: ${offset}`);
  }
  const result = db
    .prepare("update session set raw_offset = max(raw_offset, ?) where id = ?")
    .run(offset, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/** Set a session's status. The session row is live state: it is broadcast, never written as an event. */
export function setSessionStatus(db: Database, id: SessionId, status: SessionStatus): void {
  const result = db.prepare("update session set status = ? where id = ?").run(status, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/**
 * Move the hub's position in the relay's raw log *back*, for `reindex`: the log is the source, so
 * translating it again from `offset` reproduces the session's events. This is the only way the
 * offset goes down; everything else uses `setRawOffset`, which will not drag it backwards.
 */
export function rewindRawOffset(db: Database, id: SessionId, offset = 0): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError(`raw offset must be a non-negative integer: ${offset}`);
  }
  const result = db.prepare("update session set raw_offset = ? where id = ?").run(offset, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}
