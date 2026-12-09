// Adoption: giving every session that is still open a driver (ADR 0025).
//
// A hub start and a hub restart are the same code path here. On start the server dials hostd — or
// spawns it when none is live (ADR 0019) — and hands the connection to this module, which starts a
// driver for each session row that has not exited, at the offset the row carries. The driver's
// `follow` catches it up to live, and nothing is replayed, because the offset is only ever
// persisted at a frame boundary.
//
// A session whose harness this build does not carry is reported, not dropped: its row stays, its
// status becomes `error`, and the log gets one `notice` saying so. No driver starts for it.
//
// The connection is a parameter, not something this module dials: choosing a hostd, spawning it
// detached and reconnecting to it belongs to the server.

import type { SessionId } from "@stigmergy-dev/protocol";
import type { Database } from "./db.ts";
import { type CommitListener, Driver, type RelayReader } from "./driver.ts";
import type { EventLog } from "./events.ts";
import type { HarnessRegistry } from "./registry.ts";
import { listSessions, MAX_LIST, type SessionRecord, setSessionStatus } from "./sessions.ts";

export interface AdoptOptions {
  db: Database;
  log: EventLog;
  /** A connected hostd. Every session adopted here is read through it. */
  relay: RelayReader;
  registry: HarnessRegistry;
  /** The server's fanout: every batch any of the started drivers commits. */
  onCommit?: CommitListener;
  /**
   * The drivers already running, if the caller has any. A session in here is left alone: a second
   * reader for one raw log would commit the same frames twice (ADR 0025).
   */
  existing?: ReadonlyMap<SessionId, Driver>;
}

/**
 * Start a driver for every session row that has not exited, and return them by session id. The
 * caller owns the map and stops the drivers with it; this module holds no state of its own.
 */
export function adoptSessions(options: AdoptOptions): Map<SessionId, Driver> {
  const drivers = new Map<SessionId, Driver>();
  // Bounded, like every read on the hub's one connection: the session list's own cap, which holds
  // a few hundred rows rather than a scan (ADR 0018).
  for (const session of listSessions(options.db, MAX_LIST)) {
    // One live process per conversation: a session that already has a driver is not adopted again,
    // and a reader that exists is not replaced by a second one (ADR 0025).
    if (options.existing?.has(session.id) === true) continue;
    if (session.status === "exited") continue;
    const harness = options.registry.get(session.harness);
    if (harness === undefined) {
      report(options, session);
      continue;
    }
    drivers.set(session.id, startDriver({ ...options, session }));
  }
  return drivers;
}

/**
 * One driver for one session, started in the background. A spawn shares this with adoption, so the
 * construction of a driver stays in one place. The driver's loop reports its own end through
 * `start()`'s promise, which never rejects; a fault is on `driver.failure` (ADR 0025).
 */
export function startDriver(options: AdoptOptions & { session: SessionRecord }): Driver {
  const harness = options.registry.get(options.session.harness);
  if (harness === undefined) {
    throw new Error(`this hub has no harness named ${JSON.stringify(options.session.harness)}`);
  }
  const driver = new Driver({
    session: options.session,
    log: options.log,
    relay: options.relay,
    translator: harness.translator(),
    ...(options.onCommit === undefined ? {} : { onCommit: options.onCommit }),
  });
  void driver.start();
  return driver;
}

/**
 * A session this hub cannot drive. The row is marked so a client sees it rather than a session that
 * quietly never moves, and the log says why — once: a restart of the same hub finds the row already
 * `error` and does not append the notice again.
 */
function report(options: AdoptOptions, session: SessionRecord): void {
  setSessionStatus(options.db, session.id, "error");
  if (session.status === "error") return;
  const known = options.registry.names();
  options.log.append(session.id, {
    type: "notice",
    level: "error",
    message: `this hub has no harness named ${JSON.stringify(session.harness)}${
      known.length === 0 ? "" : `; it has ${known.join(", ")}`
    }`,
  });
}
