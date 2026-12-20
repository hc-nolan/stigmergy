// The hub's event log: the only transcript there is.
//
// Append-only, never trimmed, paged by `seq` in both directions. A finished turn's deltas are
// coalesced into their message and deleted in the same transaction as that message (ADR 0017), so
// `seq` has holes and is a cursor rather than a count (ADR 0022). Nothing here translates a harness:
// the translator hands this module finished `SessionEvent`s.

import {
  type EventPage,
  type EventsQuery,
  messageIdOf,
  type SessionEvent,
  type SessionId,
  type SessionUsage,
  type StoredEvent,
  summarizeArgs,
} from "@stigmergy-dev/protocol";
import { boundedLimit, type Database, transaction } from "./db.ts";
import { redactEvent } from "./redact.ts";
import { getSession, type SessionRecord, setCheckpoint, setSeqHigh } from "./sessions.ts";

/** What a client gets when it asks for a page without saying how big. */
export const DEFAULT_PAGE = 100;

/** A page is one request's worth of transcript, not a scrollback dump. */
export const MAX_PAGE = 1000;

/** How much of a `raw` line the search index keeps; the event itself holds the whole line. */
export const MAX_INDEXED_RAW = 2000;

interface EventRow {
  seq: number;
  ts: number;
  payload: string;
}

const EVENT_COLUMNS = "seq, ts, payload";

/**
 * The event log over a hub database. One instance per process, alongside the one connection: every
 * method is synchronous and bounded (ADR 0018).
 */
export class EventLog {
  readonly db: Database;
  readonly now: () => number;
  /** The hub's own credentials, which are scrubbed verbatim wherever they appear in an event. */
  readonly secrets: readonly string[];

  constructor(db: Database, now: () => number = Date.now, secrets: readonly string[] = []) {
    this.db = db;
    this.now = now;
    this.secrets = secrets;
  }

  /** A session's newest `seq`, or 0 when it has no events. */
  tail(sessionId: SessionId): number {
    const row = this.db
      .prepare("select coalesce(max(seq), 0) as tail from event where session_id = ?")
      .get(sessionId) as { tail: number } | undefined;
    return row?.tail ?? 0;
  }

  /**
   * Store one event and return it as the log holds it: a new `seq` for this session, and `ts`
   * stamped now unless the caller has the real time (a user message the relay logged earlier).
   *
   * Throws when the session does not exist, rather than writing an orphan.
   */
  append(sessionId: SessionId, event: SessionEvent, ts: number = this.now()): StoredEvent {
    return this.commit(sessionId, [{ event, ts }], { hubAuthored: true })[0] as StoredEvent;
  }

  /**
   * One translated batch, atomically: the events a run of raw frames produced, the raw offset they
   * reach, and — when a turn ends in this batch — the message that closes it.
   *
   * The offset, the events and the checkpoint's `seq` are written in one transaction, so a crash
   * cannot leave the hub having stored events it will translate again from an offset that did not
   * move (or the reverse).
   */
  commit(
    sessionId: SessionId,
    entries: readonly EventEntry[],
    options: CommitOptions = {},
  ): StoredEvent[] {
    return transaction(this.db, () => {
      const session = this.session(sessionId);
      // Events are appended in raw order or not at all: the offset never moves backwards. It need
      // not move at all, though. While a group of frames is half translated — an assistant message
      // still streaming — the translator holds the checkpoint at the start of that group, and the
      // deltas it emits meanwhile are stored against it, so a resume re-derives them (ADR 0027).
      if (options.rawOffset !== undefined && options.rawOffset < session.rawOffset) {
        throw new Error(
          `raw offset must not move backwards: ${options.rawOffset} < ${session.rawOffset}`,
        );
      }
      // One read of the high-water mark for the whole batch: the write lock is held, so nothing
      // else moves it. It is not the table's tail, because a truncated tail must leave a hole
      // rather than hand a number a client has already used as a cursor back out (ADR 0022).
      let seq = Math.max(session.seqHigh, this.tail(sessionId));
      let stored = entries.map((entry) => {
        seq += 1;
        return this.insert(
          sessionId,
          entry.event,
          entry.ts ?? this.now(),
          seq,
          options.hubAuthored === true,
        );
      });
      if (options.coalesce !== undefined) {
        const coalesce =
          typeof options.coalesce === "string" ? [options.coalesce] : options.coalesce;
        for (const messageId of coalesce) this.deleteDeltas(sessionId, messageId);
        // A batch can stream the deltas it now closes. They are gone, so they are not reported as
        // stored: no follower will ever find those `seq`s in the log.
        stored = stored.filter(
          (event) =>
            (event.type !== "delta" && event.type !== "thinking") ||
            !coalesce.includes(event.messageId),
        );
      }
      if (options.rawOffset === undefined) {
        // An event the hub wrote itself — a notice, a card, a prompt echo — is not the translation
        // of a frame, so it moves nothing but the high-water mark.
        setSeqHigh(this.db, sessionId, seq);
      } else if (options.rawOffset > session.rawOffset) {
        // The checkpoint moved, so everything stored up to here is the translation of the frames
        // before it: this is the `seq` a later adoption truncates back to (ADR 0027).
        setCheckpoint(this.db, sessionId, options.rawOffset, seq);
      } else {
        // Events stored against a checkpoint that did not move — the deltas of a message still
        // streaming — are what a resume re-derives, so the checkpoint's `seq` stays where it was.
        setSeqHigh(this.db, sessionId, seq);
      }
      return stored;
    });
  }

  /**
   * Close a turn: write the coalesced `message` and delete the deltas and thinking rows that
   * streamed into it, in one transaction. The message carries the same `id` its deltas did, so a
   * client swaps the content by id rather than by position.
   */
  endTurn(
    sessionId: SessionId,
    message: Extract<SessionEvent, { type: "message" }>,
    options: EndTurnOptions = {},
  ): StoredEvent {
    return this.commit(sessionId, [{ event: message, ts: options.ts ?? this.now() }], {
      coalesce: message.id,
      ...(options.rawOffset === undefined ? {} : { rawOffset: options.rawOffset }),
    })[0] as StoredEvent;
  }

  /**
   * Remove every event of a session, for `reindex`: the raw log on the host is the source, so the
   * hub translates it again from the start. The search index goes with the rows, and the sequence
   * is minted from 1 again, exactly as the first index did (ADR 0022).
   */
  clear(sessionId: SessionId): void {
    transaction(this.db, () => {
      this.db.prepare("delete from event where session_id = ?").run(sessionId);
      // A reindex mints from 1 again, exactly as the first index did: translation is a pure
      // function of the raw log. Truncation, which re-derives a tail, does not reset it (ADR 0027).
      this.db.prepare("update session set seq_high = 0 where id = ?").run(sessionId);
    });
  }

  /**
   * Drop a session's events after `keepThrough` and return how many went. Adoption does this before
   * it reads: a translator that is rebuilt from nothing resumes at its checkpoint, and the frames
   * between that checkpoint and the tail are translated again, so what they produced last time is
   * dropped rather than kept beside its replacement (ADR 0027).
   */
  truncate(sessionId: SessionId, keepThrough: number): number {
    this.session(sessionId);
    // A hub-authored row is not the translation of a frame, so it is not inside the window this
    // drops and goes with the rows beside it.
    const result = this.db
      .prepare("delete from event where session_id = ? and seq > ? and hub_authored = 0")
      .run(sessionId, keepThrough);
    return Number(result.changes);
  }

  /**
   * One page of a session's transcript: the tail with no cursor, forward from `after`, or back from
   * `before`. Strictly `seq >` / `seq <`, never arithmetic on the cursor (ADR 0022).
   */
  page(query: EventsQuery): EventPage {
    this.session(query.sessionId);
    const limit = boundedLimit(query.limit, DEFAULT_PAGE, MAX_PAGE);
    const sessionId = query.sessionId;
    const tail = this.tail(sessionId);

    let rows: EventRow[];
    if (query.after !== undefined) {
      rows = this.select("seq > ? order by seq asc limit ?", sessionId, query.after, limit);
    } else if (query.before !== undefined) {
      rows = this.select(
        "seq < ? order by seq desc limit ?",
        sessionId,
        query.before,
        limit,
      ).reverse();
    } else {
      rows = this.select("1 = 1 order by seq desc limit ?", sessionId, limit).reverse();
    }

    const events = rows.map(toStored);
    const first = events[0]?.seq;
    const last = events[events.length - 1]?.seq;
    return {
      sessionId,
      events,
      tail,
      older: first !== undefined && this.existsBefore(sessionId, first),
      newer: last !== undefined && last < tail,
    };
  }

  /**
   * A session's usage totals over the whole log, folded from its `usage` events in `seq` order.
   * Tokens are summed wherever a report carried them. The cost is the newest running total a
   * harness reported, plus the running totals a restart superseded, or the sum of per-event costs
   * for a harness that reports no running total. `undefined` until the log holds a usage event.
   */
  usageTotals(sessionId: SessionId): SessionUsage | undefined {
    const rows = this.db
      .prepare("select payload from event where session_id = ? and kind = 'usage' order by seq")
      .all(sessionId) as unknown as { payload: string }[];
    type Usage = Extract<SessionEvent, { type: "usage" }>;
    let seen = false;
    let input: number | undefined;
    let output: number | undefined;
    let cacheRead: number | undefined;
    let cacheWrite: number | undefined;
    let costSum: number | undefined;
    let runningCost: number | undefined;
    /** Running totals from earlier harness processes, kept whole when a restart lowers the total. */
    let carried = 0;
    for (const row of rows) {
      const event = JSON.parse(row.payload) as Usage;
      seen = true;
      input = sum(input, event.input);
      output = sum(output, event.output);
      cacheRead = sum(cacheRead, event.cacheRead);
      cacheWrite = sum(cacheWrite, event.cacheWrite);
      costSum = sum(costSum, event.costUsd);
      if (event.sessionCostUsd !== undefined) {
        // A running total covers only the process that reported it, so a drop means the harness
        // restarted its session and the earlier total belongs to a finished process.
        if (runningCost !== undefined && event.sessionCostUsd < runningCost) {
          carried += runningCost;
        }
        runningCost = event.sessionCostUsd;
      }
    }
    if (!seen) return undefined;
    // A harness that reports a running total spans the whole session, so the sum of any per-event
    // figures beside it would count the same turn twice.
    const costUsd = runningCost === undefined ? costSum : carried + runningCost;
    return {
      ...(input === undefined ? {} : { input }),
      ...(output === undefined ? {} : { output }),
      ...(cacheRead === undefined ? {} : { cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWrite }),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  }

  /**
   * Full-text search over one session's transcript, newest first. Deltas are indexed while they
   * live and go when they coalesce, so a finished turn is found by its message, once.
   */
  search(sessionId: SessionId, text: string, limit: number = DEFAULT_PAGE): StoredEvent[] {
    this.session(sessionId);
    const match = ftsQuery(text);
    if (match === undefined) return [];
    const rows = this.db
      .prepare(
        `select event.seq, event.ts, event.payload
           from event_fts join event on event.rowid = event_fts.rowid
          where event_fts.session_id = ? and event_fts match ?
          order by event.seq desc limit ?`,
      )
      .all(sessionId, match, boundedLimit(limit, DEFAULT_PAGE, MAX_PAGE)) as unknown as EventRow[];
    return rows.map(toStored);
  }

  private insert(
    sessionId: SessionId,
    event: SessionEvent,
    ts: number,
    seq: number,
    hubAuthored: boolean,
  ): StoredEvent {
    // Redact before anything is written or indexed: what the log holds is what a follower gets back.
    const safe = redactEvent(event, this.secrets);
    this.db
      .prepare(
        "insert into event (session_id, seq, ts, kind, message_id, search_text, payload, hub_authored) values (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        sessionId,
        seq,
        ts,
        safe.type,
        messageIdOf(safe) ?? null,
        searchTextOf(safe) ?? null,
        JSON.stringify(safe),
        hubAuthored ? 1 : 0,
      );
    return { ...safe, seq, ts };
  }

  private deleteDeltas(sessionId: SessionId, messageId: string): void {
    this.db
      .prepare(
        "delete from event where session_id = ? and message_id = ? and kind in ('delta', 'thinking')",
      )
      .run(sessionId, messageId);
  }

  private select(where: string, ...params: (string | number)[]): EventRow[] {
    return this.db
      .prepare(`select ${EVENT_COLUMNS} from event where session_id = ? and ${where}`)
      .all(...params) as unknown as EventRow[];
  }

  private existsBefore(sessionId: SessionId, seq: number): boolean {
    return (
      this.db
        .prepare("select 1 as found from event where session_id = ? and seq < ? limit 1")
        .get(sessionId, seq) !== undefined
    );
  }

  private session(sessionId: SessionId): SessionRecord {
    const session = getSession(this.db, sessionId);
    if (session === undefined) throw new Error(`no such session: ${sessionId}`);
    return session;
  }
}

function toStored(row: EventRow): StoredEvent {
  return { ...(JSON.parse(row.payload) as SessionEvent), seq: row.seq, ts: row.ts };
}

/** One event of a batch, with the time the raw frame carried when it has one. */
export interface EventEntry {
  event: SessionEvent;
  ts?: number;
}

export interface CommitOptions {
  /**
   * Message ids whose deltas and thinking rows this batch replaces: every message that ended in it.
   * A translator batch can hold more than one if a driver batches records.
   */
  coalesce?: string | readonly string[];
  /** The byte offset in the relay's raw log these events were translated from. */
  rawOffset?: number;
  /** True for an event the hub wrote itself rather than translated from a raw frame. */
  hubAuthored?: boolean;
}

export interface EndTurnOptions {
  /** The time the frame carried; now when absent. */
  ts?: number;
  /** The byte offset in the relay's raw log this message was translated from. */
  rawOffset?: number;
}

/**
 * What a search can find in an event, or `undefined` for the kinds that have nothing to read. This
 * is the whole of the index: text a person typed, a tool printed, or the agent's stderr said.
 */
export function searchTextOf(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "message":
      return join([event.text, event.thinking]);
    case "delta":
    case "thinking":
      return event.text;
    case "notice":
      return event.message;
    case "raw":
      // A console line is searchable too: it is where a failing extension or MCP server says why.
      // Clipped, because a line of build output can be megabytes of nothing in particular.
      return event.text.length <= MAX_INDEXED_RAW
        ? event.text
        : event.text.slice(0, MAX_INDEXED_RAW);
    case "tool":
      return join([
        event.name,
        event.args === undefined ? undefined : summarizeArgs(event.args),
        event.result,
      ]);
    default:
      return undefined;
  }
}

function sum(total: number | undefined, value: number | undefined): number | undefined {
  if (value === undefined) return total;
  return (total ?? 0) + value;
}

function join(parts: (string | undefined)[]): string | undefined {
  const kept = parts.filter((part): part is string => part !== undefined && part !== "");
  return kept.length === 0 ? undefined : kept.join("\n");
}

/**
 * A user's words as an FTS5 query: every token quoted, so punctuation is a search term and not an
 * operator, and all of them required. A token with no letter or digit in it is dropped, because
 * FTS5's tokenizer would reduce it to nothing and a phrase of no tokens is an error, not a miss.
 * `undefined` when there is nothing left to search for.
 */
export function ftsQuery(text: string): string | undefined {
  const tokens = text
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .map((token) => `"${token.replaceAll('"', '""')}"`);
  if (tokens.length === 0) return undefined;
  // Uppercase: FTS5's operators are AND/OR/NOT. A lowercase `and` is a search term, so a query
  // for two words quietly required the word "and" as well.
  return tokens.join(" AND ");
}
