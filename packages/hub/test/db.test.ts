import { join } from "node:path";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import { openDatabase, SCHEMA_VERSION, schemaVersion, transaction } from "../src/index.ts";

// The binding's own contract (ADR 0018): FTS5 is there, the file is at the version this build
// expects, and a rollback leaves nothing behind.

describe("the hub's database", () => {
  it("has FTS5, so a search cannot be a runtime surprise", () => {
    const isolation = useIsolation();
    const db = openDatabase(join(isolation.dir, "hub.db"));
    db.exec("create virtual table probe using fts5(text)");
    db.prepare("insert into probe (text) values (?)").run("coalesced turn");
    const hit = db.prepare("select text from probe where probe match ?").get('"coalesced"');
    expect(hit).toEqual({ text: "coalesced turn" });
    db.close();
  });

  it("is at the newest schema version, in WAL, with foreign keys on", () => {
    const isolation = useIsolation();
    const db = openDatabase(join(isolation.dir, "hub.db"));
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("pragma journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("pragma foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  it("reopens without migrating again and keeps what it held", () => {
    const isolation = useIsolation();
    const file = join(isolation.dir, "hub.db");
    const first = openDatabase(file);
    first
      .prepare(
        "insert into session (id, host, harness, cwd, status, created_at) values (?, ?, ?, ?, ?, ?)",
      )
      .run("box:one", "box", "pi", "/tmp", "idle", 1);
    first.close();

    const second = openDatabase(file);
    expect(schemaVersion(second)).toBe(SCHEMA_VERSION);
    expect(second.prepare("select id from session").all()).toEqual([{ id: "box:one" }]);
    second.close();
  });

  it("rolls a failed transaction back whole", () => {
    const isolation = useIsolation();
    const db = openDatabase(join(isolation.dir, "hub.db"));
    expect(() =>
      transaction(db, () => {
        db.prepare(
          "insert into session (id, host, harness, cwd, status, created_at) values (?, ?, ?, ?, ?, ?)",
        ).run("box:one", "box", "pi", "/tmp", "idle", 1);
        throw new Error("half way");
      }),
    ).toThrow("half way");
    expect(db.prepare("select count(*) as count from session").get()).toEqual({ count: 0 });
    db.close();
  });

  it("refuses a file from a newer build rather than guessing", () => {
    const isolation = useIsolation();
    const file = join(isolation.dir, "hub.db");
    const db = openDatabase(file);
    db.exec(`pragma user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openDatabase(file)).toThrow(/newer than this hub/);
  });
});
