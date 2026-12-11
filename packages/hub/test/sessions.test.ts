import { join } from "node:path";
import { isSessionId, parseSessionId, type SessionId } from "@stigmergy-dev/protocol";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import {
  createSession,
  getSession,
  listSessions,
  openDatabase,
  sessionInfoOf,
  setRawOffset,
  setSessionMode,
  setSessionStatus,
} from "../src/index.ts";

function fresh() {
  const isolation = useIsolation();
  return openDatabase(join(isolation.dir, "hub.db"));
}

describe("sessions", () => {
  it("mints the id from the host, and nothing else", () => {
    const db = fresh();
    const session = createSession(db, { host: "laptop", harness: "pi", cwd: "/work/repo" }, 1000);
    expect(isSessionId(session.id)).toBe(true);
    expect(parseSessionId(session.id)?.host).toBe("laptop");
    expect(session).toMatchObject({
      host: "laptop",
      harness: "pi",
      cwd: "/work/repo",
      status: "starting",
      createdAt: 1000,
      rawOffset: 0,
    });
    expect(getSession(db, session.id)).toEqual(session);
    db.close();
  });

  it("refuses a host name that is not one", () => {
    const db = fresh();
    expect(() => createSession(db, { host: "lap:top", harness: "pi", cwd: "/w" })).toThrow(
      /not a host name/,
    );
    db.close();
  });

  it("lists oldest first and answers for an unknown id with undefined", () => {
    const db = fresh();
    const later = createSession(db, { host: "box", harness: "pi", cwd: "/w" }, 2000);
    const earlier = createSession(db, { host: "box", harness: "pi", cwd: "/w" }, 1000);
    expect(listSessions(db).map((session) => session.id)).toEqual([earlier.id, later.id]);
    expect(getSession(db, "box:missing" as SessionId)).toBeUndefined();
    db.close();
  });

  it("moves the raw offset forward only", () => {
    const db = fresh();
    const session = createSession(db, { host: "box", harness: "pi", cwd: "/w" });
    setRawOffset(db, session.id, 512);
    expect(getSession(db, session.id)?.rawOffset).toBe(512);
    // A finished older batch cannot drag the hub back into re-translating.
    setRawOffset(db, session.id, 128);
    expect(getSession(db, session.id)?.rawOffset).toBe(512);
    expect(() => setRawOffset(db, session.id, -1)).toThrow(/non-negative/);
    expect(() => setRawOffset(db, "box:missing" as SessionId, 1)).toThrow(/no such session/);
    db.close();
  });

  it("keeps status on the row, not in the log", () => {
    const db = fresh();
    const session = createSession(db, { host: "box", harness: "pi", cwd: "/w" });
    setSessionStatus(db, session.id, "running");
    expect(getSession(db, session.id)?.status).toBe("running");
    expect(db.prepare("select count(*) as count from event").get()).toEqual({ count: 0 });
    db.close();
  });
});

describe("the mode on the row", () => {
  it("is live state, written and read back, and absent until something reports one", () => {
    const db = openDatabase(":memory:");
    const session = createSession(db, { host: "desk", harness: "claude", cwd: "/repo" });

    // Nothing has said what mode this session is in, so it says nothing rather than guessing a
    // harness's vocabulary (ADR 0032).
    expect(getSession(db, session.id)?.mode).toBeUndefined();

    setSessionMode(db, session.id, "plan");
    expect(getSession(db, session.id)?.mode).toBe("plan");

    setSessionMode(db, session.id, "acceptEdits");
    expect(getSession(db, session.id)?.mode).toBe("acceptEdits");
    db.close();
  });
});

describe("what a client is told about a session", () => {
  it("carries the mode the agent reported, once something reports one", () => {
    const db = openDatabase(":memory:");
    const session = createSession(db, { host: "desk", harness: "claude", cwd: "/repo" });
    setSessionMode(db, session.id, "plan");

    // The row is where the mode lives; the frame a client reads is built from it, so a chip attaches
    // mid-session with the value the transcript's last `mode` event reported (ADR 0032).
    const row = getSession(db, session.id);
    expect(row?.mode).toBe("plan");
    expect(sessionInfoOf(row as NonNullable<typeof row>, undefined).mode).toBe("plan");
    db.close();
  });
});
