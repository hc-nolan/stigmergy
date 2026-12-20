// The hub's SQLite file, and the only module that names the binding (ADR 0018).
//
// Everything else in the hub asks this module for a connection and the tables it understands.
// Nothing here knows what an event means: the schema stores what `events.ts` writes and reads, and
// a migration knows the layout, not the semantics.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Database = DatabaseSync;

/** The schema version this build expects. A file at a lower version is migrated on open. */
export const SCHEMA_VERSION = 10;

/**
 * One migration per version, applied in order. Each runs in its own transaction, so a failed
 * migration leaves the file at the version it started at rather than half-way through.
 *
 * `event.message_id` and `event.search_text` are derived from the payload at write time rather than
 * read back out of it: coalescing finds a turn's deltas by `message_id`, and the FTS trigger below
 * needs the text as a value. The design calls the table a sketch, not a migration; these are the
 * two columns the reads turned out to need.
 */
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `create table session (
       id text primary key,
       host text not null,
       harness text not null,
       cwd text not null,
       status text not null,
       created_at integer not null,
       raw_offset integer not null default 0
     ) strict`,
    `create table event (
       session_id text not null references session (id) on delete cascade,
       seq integer not null,
       ts integer not null,
       kind text not null,
       message_id text,
       search_text text,
       payload text not null,
       primary key (session_id, seq)
     ) strict`,
    // Coalescing deletes a turn's deltas by the message they streamed into.
    `create index event_message on event (session_id, message_id)`,
    `create virtual table event_fts using fts5 (
       session_id unindexed,
       text
     )`,
    // The index follows the table, so a delete — coalescing a turn, or pruning a closed session —
    // cannot leave a search hit pointing at a row that is gone. A cascaded delete fires these too.
    `create trigger event_fts_insert after insert on event
       when new.search_text is not null begin
         insert into event_fts (rowid, session_id, text)
           values (new.rowid, new.session_id, new.search_text);
       end`,
    `create trigger event_fts_delete after delete on event begin
       delete from event_fts where rowid = old.rowid;
     end`,
  ],
  [
    // A checkpoint is a pair: the offset in the raw log, and the last `seq` minted from the frames
    // before it. Translation is not finished at every frame boundary — an assistant message spans
    // several — so adoption drops the events past that `seq` and reads those frames again rather
    // than resuming a translator that has lost half its state (ADR 0027).
    `alter table session add column raw_seq integer not null default 0`,
    // `seq` is minted from a high-water mark, not from the table's tail: adoption truncates a tail,
    // and a number a client has already used as a cursor must never be handed out twice (ADR 0022).
    `alter table session add column seq_high integer not null default 0`,
    // A file written before this version has no checkpoint pair. Treat its tail as consistent with
    // the offset it holds: that is exactly the assumption the old code made.
    `update session set
       raw_seq = (select coalesce(max(seq), 0) from event where event.session_id = session.id),
       seq_high = (select coalesce(max(seq), 0) from event where event.session_id = session.id)`,
  ],
  [
    // The console's live state that has to outlive a restart (ADR 0029): whether an answer landed
    // with nobody watching, when anything last happened, and the agent's own session id for resume.
    `alter table session add column unread integer not null default 0`,
    `alter table session add column last_activity integer not null default 0`,
    `alter table session add column agent_session_id text`,
    // Rows written before the clock existed have only their creation time to count from.
    `update session set last_activity = created_at`,
    // What the operator typed while a turn was in flight. Live state rather than events (G3), but on
    // disk: a deploy must not eat words somebody typed, and nothing about them is history.
    `create table queue_item (
       session_id text not null references session (id) on delete cascade,
       id text not null,
       position integer not null,
       text text not null,
       images text,
       created_at integer not null,
       primary key (session_id, id)
     ) strict`,
    // Read in order, every time: the queue is small and its order is the whole point.
    `create index queue_item_order on queue_item (session_id, position)`,
  ],
  [
    // The mode the harness reports the session is in (ADR 0032). Live state on the row, so a client
    // that attaches mid-session sees the chip the transcript's `mode` events last reported, and a
    // restart does not lose it.
    `alter table session add column mode text`,
  ],
  [
    // What the agent says it is running: the model it resolved to, and the thinking level it is at.
    // Live state on the row, for the same reason as the mode — the header says what runs, not what
    // was asked for, and a client that attaches after a restart still sees it (ADR 0037).
    `alter table session add column model text`,
    `alter table session add column thinking_level text`,
    // The models a harness last reported, for the new-session sheet, which opens before there is a
    // session to ask. One list per harness, rewritten whole when the harness reports again: a
    // slightly stale catalog beats no choice at all, and it is not history (G3).
    `create table harness_model (
       harness text not null,
       position integer not null,
       value text not null,
       label text not null,
       provider text,
       resolved_model text,
       primary key (harness, value)
     ) strict`,
  ],
  [
    // Signing in through an OIDC provider (oidc.ts). A sign-in waiting on the provider, keyed by
    // the state it sent, and a signed-in browser, keyed by the hash of its cookie: both outlive a
    // restart, and neither holds a token a reader of this file could present.
    `create table auth_login (
       state text primary key,
       verifier text not null,
       nonce text not null,
       next text not null,
       expires_at integer not null
     ) strict`,
    `create table auth_session (
       token_hash text primary key,
       subject text not null,
       created_at integer not null,
       expires_at integer not null
     ) strict`,
  ],
  [
    // Browsers that asked to be told when a session needs the operator. An endpoint is a capability
    // to send to that device, so the row keeps it on the hub and the client is only ever told which
    // labels are registered.
    `create table push_device (
       endpoint text primary key,
       p256dh text not null,
       auth text not null,
       label text,
       added_at integer not null
     ) strict`,
  ],
  [
    // Events the hub wrote itself — a notice, a card, an injected line — are not the translation of
    // a raw frame, so re-deriving a tail must keep them; only translated rows are dropped.
    `alter table event add column hub_authored integer not null default 0`,
  ],
  [
    // The per-host checklist of config recipes, and the last install or update steps that finished.
    // Durable so which recipes a host has, what its last check found and where a run got to all
    // survive a hub restart.
    `create table host_recipe (
       host text not null,
       recipe_id text not null,
       status text not null default 'unknown',
       local_output text,
       remote_output text,
       checked_at integer,
       primary key (host, recipe_id)
     ) strict`,
    `create table host_recipe_step (
       host text not null,
       recipe_id text not null,
       action text not null,
       position integer not null,
       command text not null,
       state text not null,
       exit_code integer,
       finished_at integer not null,
       primary key (host, recipe_id, action, position),
       foreign key (host, recipe_id) references host_recipe (host, recipe_id) on delete cascade
     ) strict`,
  ],
  [
    // A session's usage totals are read on every session frame it broadcasts, so the fold finds
    // the session's usage rows by kind instead of scanning its whole transcript.
    `create index event_kind on event (session_id, kind, seq)`,
  ],
];

/**
 * Open the hub's database, creating it and its directory if they are missing.
 *
 * WAL so a reader and the writer do not block each other; `foreign_keys` on, so an event for a
 * session that does not exist is an error rather than an orphan. Access is synchronous, so every
 * query in the hub has to be a bounded one (ADR 0018).
 */
export function openDatabase(file: string): Database {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("pragma journal_mode = wal");
  db.exec("pragma foreign_keys = on");
  db.exec("pragma synchronous = normal");
  migrate(db);
  return db;
}

/** Run `fn` in one transaction, rolling back if it throws. Nothing else may be in flight: the hub
 * is one process with one connection. */
export function transaction<T>(db: Database, fn: () => T): T {
  db.exec("begin immediate");
  try {
    const result = fn();
    db.exec("commit");
    return result;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

/**
 * A query's bound: the fallback when the caller gave none, refused when it is nonsense, clamped to
 * `max` when it is too large. Every read has one, because a synchronous query that reads everything
 * blocks the event loop the hub serves every session from (ADR 0018).
 */
export function boundedLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`bad limit: ${value}`);
  return Math.min(value, max);
}

/** The file's schema version. Exported for the test that checks a fresh file is at the newest. */
export function schemaVersion(db: Database): number {
  const row = db.prepare("pragma user_version").get() as { user_version?: number } | undefined;
  return row?.user_version ?? 0;
}

function migrate(db: Database): void {
  const from = schemaVersion(db);
  if (from > SCHEMA_VERSION) {
    throw new Error(`database schema ${from} is newer than this hub (${SCHEMA_VERSION})`);
  }
  for (let version = from; version < SCHEMA_VERSION; version += 1) {
    const statements = MIGRATIONS[version];
    if (!statements) throw new Error(`no migration to schema ${version + 1}`);
    transaction(db, () => {
      for (const statement of statements) db.exec(statement);
      db.exec(`pragma user_version = ${version + 1}`);
    });
  }
}
