import { join } from "node:path";
import type { SessionEvent } from "@stigmergy-dev/protocol";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import {
  createSession,
  EventLog,
  openDatabase,
  REDACTED,
  redactEvent,
  redactText,
} from "../src/index.ts";

// What the log may never hold: a token, a password, or the hub's own credential. Everything is
// checked on the way in (docs/architecture.md § Safety), so the index cannot be searched for a
// secret even by someone who already knows it.

function fresh(secrets: readonly string[] = []) {
  const isolation = useIsolation();
  const db = openDatabase(join(isolation.dir, "hub.db"));
  const log = new EventLog(db, () => 1000, secrets);
  const session = createSession(db, { host: "box", harness: "pi", cwd: "/work" }, 500);
  return { log, session, db };
}

describe("redacting an event", () => {
  it("drops the token shapes a tool prints", () => {
    const text = [
      "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
      "ghp_" + "a".repeat(36),
      "sk-" + "b".repeat(32),
      "xoxb-123456789012-abcdefghij",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    ].join(" and ");

    const redacted = redactText(text);
    expect(redacted).not.toMatch(/AKIAIOSFODNN7EXAMPLE|ghp_|sk-bbb|xoxb-123|eyJhbGci|MIIEow/);
    expect(redacted.match(new RegExp(REDACTED, "g"))?.length).toBeGreaterThanOrEqual(6);
  });

  it("redacts a private key block, and everything after a truncated one", () => {
    const block = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----";
    expect(redactText(`before ${block} after`)).toBe(`before ${REDACTED} after`);
    // A key cut off mid-block is still a key: the tail goes rather than leaking.
    expect(redactText(`before ${block.slice(0, 40)} tail`)).toBe(`before ${REDACTED}`);
  });

  it("stays linear on a hostile string", () => {
    // The shape a quadratic scan would choke on: thousands of unterminated headers.
    expect(redactText("-----BEGIN PRIVATE KEY-----".repeat(5000))).toBe(REDACTED);
    // A long line of nothing in particular is left alone.
    const ordinary = "a".repeat(200_000);
    expect(redactText(ordinary)).toBe(ordinary);
  });

  it("keeps the name of a secret and drops its value", () => {
    expect(redactText("GITHUB_TOKEN=abc123def456 and api_key: 'shhh'")).toBe(
      `GITHUB_TOKEN=${REDACTED} and api_key: ${REDACTED}`,
    );
  });

  it("leaves ordinary text alone, including a word that only looks like a prefix", () => {
    const text = "the task is a sk of work; ask_gpt answered; nothing secret here";
    expect(redactText(text)).toBe(text);
  });

  it("airbrushes a credential it is handed verbatim, even a short one", () => {
    expect(redactText("connected with hunter2hunter2 ok", ["hunter2hunter2"])).toBe(
      `connected with ${REDACTED} ok`,
    );
    // Too short to be a credential: replacing it would shred words that contain it.
    expect(redactText("a b c", ["a"])).toBe("a b c");
  });

  it("reaches into tool args and questions, which are arbitrary JSON", () => {
    const event: SessionEvent = {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "curl -H 'Authorization: Bearer sk-" + "c".repeat(24) + "'" },
      status: "ok",
      result: "PASSWORD=hunter2 passed",
    };
    const redacted = redactEvent(event) as Extract<SessionEvent, { type: "tool" }>;
    expect(JSON.stringify(redacted)).not.toMatch(/cccccc|hunter2/);
    expect(redacted.name).toBe("bash");
    expect(redacted.status).toBe("ok");
  });
});

describe("redaction at the write path", () => {
  it("stores and indexes no secret, and hands the redacted event back", () => {
    const { log, session, db } = fresh();
    const secret = "hub-own-token-ffff";
    const event: SessionEvent = {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "deploy --token ghp_" + "d".repeat(36) },
      status: "ok",
      result: `registry accepted ${secret} and AWS AKIAIOSFODNN7EXAMPLE`,
    };
    const log2 = new EventLog(db, () => 1000, [secret]);
    const stored = log2.append(session.id, event) as Extract<SessionEvent, { type: "tool" }>;

    expect(JSON.stringify(stored)).not.toMatch(/ghp_|AKIAIOSFODNN7EXAMPLE|hub-own-token/);
    expect(stored.result).toMatch(/registry accepted/);
    // The index is over the redacted text, so knowing the secret does not find the row.
    expect(log.search(session.id, "AKIAIOSFODNN7EXAMPLE")).toEqual([]);
    expect(log2.search(session.id, "registry")).toHaveLength(1);
    // And what was stored is what comes back out of the log, whole and parseable.
    const page = log.page({ sessionId: session.id });
    expect((page.events[0] as Extract<SessionEvent, { type: "tool" }>).result).toBe(stored.result);
    db.close();
  });
});
