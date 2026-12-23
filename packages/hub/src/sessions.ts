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
  /**
   * The last `seq` this session had when `rawOffset` became its checkpoint. Adoption drops the
   * events past it and translates the frames from `rawOffset` again, so a resume reproduces the
   * events it is about to replace instead of appending a second copy (ADR 0027).
   */
  rawSeq: number;
  /** The highest `seq` ever minted for this session, kept when rows are truncated or coalesced. */
  seqHigh: number;
  /**
   * A turn ended with nobody following the session and the operator has not opened the answer yet.
   * The desk sorts on it, and the idle sweep refuses to close a session that has one (ADR 0029).
   */
  unread: boolean;
  /** Epoch ms of the last real activity: a committed event or a command. Never an adoption. */
  lastActivity: number;
  /** The harness's own session id, when it has one. Resume takes it; nothing durable is keyed by it. */
  agentSessionId?: string;
  /**
   * The permission mode the harness last reported. Its values belong to the harness, so nothing
   * here interprets them; the transcript's `mode` events are where the reports themselves live
   * (ADR 0032).
   */
  mode?: string;
  /**
   * The model the agent reports it is running. The header shows this rather than what was asked for:
   * a harness may resolve an alias to another model, or refuse the switch (ADR 0037).
   */
  model?: string;
  /** The thinking level the agent reports it is at. Read from the agent, never assumed. */
  thinkingLevel?: string;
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
  raw_seq: number;
  seq_high: number;
  unread: number;
  last_activity: number;
  agent_session_id: string | null;
  mode: string | null;
  model: string | null;
  thinking_level: string | null;
}

const COLUMNS =
  "id, host, harness, cwd, status, created_at, raw_offset, raw_seq, seq_high, unread, last_activity, agent_session_id, mode, model, thinking_level";

function toRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id as SessionId,
    host: row.host,
    harness: row.harness,
    cwd: row.cwd,
    status: row.status as SessionStatus,
    createdAt: row.created_at,
    rawOffset: row.raw_offset,
    rawSeq: row.raw_seq,
    seqHigh: row.seq_high,
    unread: row.unread === 1,
    lastActivity: row.last_activity,
    ...(row.agent_session_id === null ? {} : { agentSessionId: row.agent_session_id }),
    ...(row.mode === null ? {} : { mode: row.mode }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.thinking_level === null ? {} : { thinkingLevel: row.thinking_level }),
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
    rawSeq: 0,
    seqHigh: 0,
    unread: false,
    lastActivity: now,
  };
  db.prepare(
    "insert into session (id, host, harness, cwd, status, created_at, raw_offset, raw_seq, seq_high, unread, last_activity) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    record.id,
    record.host,
    record.harness,
    record.cwd,
    record.status,
    record.createdAt,
    record.rawOffset,
    record.rawSeq,
    record.seqHigh,
    0,
    record.lastActivity,
  );
  return record;
}

export function getSession(db: Database, id: SessionId): SessionRecord | undefined {
  const row = db.prepare(`select ${COLUMNS} from session where id = ?`).get(id) as
    | SessionRow
    | undefined;
  return row === undefined ? undefined : toRecord(row);
}

/**
 * Remove a session row for good. Foreign keys cascade its queue and events, and the event's delete
 * trigger removes its search entries in the same statement.
 */
export function deleteSession(db: Database, id: SessionId): boolean {
  const result = db.prepare("delete from session where id = ?").run(id);
  return Number(result.changes) > 0;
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

/**
 * Move the checkpoint: the offset a driver may resume at, and the last `seq` the frames before it
 * produced. They move together or not at all, because adoption truncates the log to the second and
 * reads from the first (ADR 0027).
 */
export function setCheckpoint(db: Database, id: SessionId, offset: number, seq: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError(`raw offset must be a non-negative integer: ${offset}`);
  }
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new TypeError(`a checkpoint's seq must be a non-negative integer: ${seq}`);
  }
  const result = db
    .prepare(
      "update session set raw_offset = max(raw_offset, ?), raw_seq = ?, seq_high = max(seq_high, ?) where id = ?",
    )
    .run(offset, seq, seq, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/**
 * Raise a session's high-water mark without moving its checkpoint: an event the hub wrote itself,
 * or one a batch tacked on after the frames it came from (ADR 0022).
 */
export function setSeqHigh(db: Database, id: SessionId, seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new TypeError(`a high-water seq must be a non-negative integer: ${seq}`);
  }
  const result = db
    .prepare("update session set seq_high = max(seq_high, ?) where id = ?")
    .run(seq, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/** Set a session's status. The session row is live state: it is broadcast, never written as an event. */
export function setSessionStatus(db: Database, id: SessionId, status: SessionStatus): void {
  const result = db.prepare("update session set status = ? where id = ?").run(status, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/**
 * Set a session's permission mode. Like the status, it is live state: the client shows it on the
 * session, and the transcript keeps the `mode` event that put it there.
 */
export function setSessionMode(db: Database, id: SessionId, mode: string): void {
  const result = db.prepare("update session set mode = ? where id = ?").run(mode, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/**
 * Set the model, the level, or both, as the agent last reported them. Live state the header reads,
 * written down so it survives the hub (ADR 0037). A report that says nothing new writes nothing, so
 * a frame repeating the same model does not churn the row.
 */
export function setSessionModel(
  db: Database,
  id: SessionId,
  model: string | undefined,
  thinkingLevel: string | undefined,
): void {
  if (model === undefined && thinkingLevel === undefined) return;
  const assignments: string[] = [];
  const values: string[] = [];
  if (model !== undefined) {
    assignments.push("model = ?");
    values.push(model);
  }
  if (thinkingLevel !== undefined) {
    assignments.push("thinking_level = ?");
    values.push(thinkingLevel);
  }
  const result = db
    .prepare(`update session set ${assignments.join(", ")} where id = ?`)
    .run(...values, id);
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
  // The checkpoint pair goes back together: nothing is stored from `offset` on, so nothing in the
  // log may be treated as translation of it either.
  const result = db
    .prepare("update session set raw_offset = ?, raw_seq = 0 where id = ?")
    .run(offset, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/** Mark a session read or unread. Following a session is the read (ADR 0029). */
export function setUnread(db: Database, id: SessionId, unread: boolean): void {
  const result = db.prepare("update session set unread = ? where id = ?").run(unread ? 1 : 0, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/**
 * Move the session's clock: a committed event, a command, a spawn. Monotonic, so a batch that lands
 * out of order cannot drag it back — and adoption never calls it, because a redeploy must not hand
 * every parked session a fresh window (ADR 0029).
 */
export function touchSession(db: Database, id: SessionId, now: number = Date.now()): void {
  const result = db
    .prepare("update session set last_activity = max(last_activity, ?) where id = ?")
    .run(now, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}

/** Remember the harness's own session id, for a resume the harness can do later. */
export function setAgentSessionId(db: Database, id: SessionId, agentSessionId: string): void {
  const result = db
    .prepare("update session set agent_session_id = ? where id = ?")
    .run(agentSessionId, id);
  if (result.changes === 0) throw new Error(`no such session: ${id}`);
}
