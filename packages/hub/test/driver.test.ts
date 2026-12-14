import { join } from "node:path";
import { initialTranslateState, piArgv, translate } from "@stigmergy-dev/harness-pi";
import type { LivePatch, SessionEvent, SessionId, StoredEvent } from "@stigmergy-dev/protocol";
import {
  FakeHost,
  fakePiEnv,
  HostdClient,
  type Isolation,
  type Script,
  useIsolation,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CommitListener,
  createSession,
  type Database,
  Driver,
  EventLog,
  getSession,
  openDatabase,
  rewindRawOffset,
  type SessionRecord,
} from "../src/index.ts";

// The driver's contract (ADR 0025): one loop per session, translating the relay's raw log into the
// event log a batch at a time, persisting only frame boundaries. Everything here goes through the
// real relay and the fake pi, so a translation that only passes a unit test cannot pass this.

type Stored<T extends SessionEvent["type"]> = Extract<StoredEvent, { type: T }>;

/** The events of one kind, narrowed, so a test reads as one sentence. */
function kinds<T extends SessionEvent["type"]>(events: StoredEvent[], type: T): Stored<T>[] {
  return events.filter((event): event is Stored<T> => event.type === type);
}

/** What the server will subscribe to: every committed batch, in order. */
class Commits {
  readonly events: StoredEvent[] = [];
  readonly batches: StoredEvent[][] = [];
  /** What the same frames said about the session itself, batch by batch. */
  readonly lives: LivePatch[] = [];
  #waiters: (() => void)[] = [];

  readonly onCommit: CommitListener = (
    _sessionId: SessionId,
    events: StoredEvent[],
    live?: LivePatch,
  ): void => {
    this.batches.push(events);
    this.events.push(...events);
    if (live !== undefined) this.lives.push(live);
    for (const wake of this.#waiters.splice(0)) wake();
  };

  /** Resolve once `done` holds for everything committed so far. */
  async until(done: (events: StoredEvent[]) => boolean): Promise<void> {
    while (!done(this.events)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }
}

interface Fixture {
  iso: Isolation;
  host: FakeHost;
  client: HostdClient;
  db: Database;
  log: EventLog;
  session: SessionRecord;
}

let fixture: Fixture | undefined;
const drivers: Driver[] = [];

afterEach(async () => {
  await Promise.all(drivers.splice(0).map((driver) => driver.stop()));
  fixture?.client.close();
  await fixture?.host.close();
  fixture?.db.close();
  fixture = undefined;
});

/**
 * A session on the fake host: a session row, a spawned fake pi, and nowhere to drive it yet. A
 * script makes the fake emit frames of its own before it reads any input.
 */
async function spawn(script?: Script): Promise<Fixture> {
  const iso = useIsolation();
  const host = FakeHost.forIsolation(iso, { stopGraceMs: 200 });
  const client = await HostdClient.open(host.connect());
  const db = openDatabase(join(iso.dir, "hub.db"));
  const log = new EventLog(db);
  const session = createSession(db, { host: "box", harness: "pi", cwd: iso.home });
  await client.call("relay.spawn", {
    sessionId: session.id,
    argv: piArgv(),
    cwd: iso.home,
    env: fakePiEnv(iso.dir, script === undefined ? {} : { script }),
  });
  fixture = { iso, host, client, db, log, session };
  return fixture;
}

/** Wait for something the driver does in its own loop, and fail the test if it never does it. */
async function waitUntil(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the condition never held");
}

/** A driver over the session's row as it stands, started. */
function drive(opened: Fixture, onCommit: CommitListener): Driver {
  const session = getSession(opened.db, opened.session.id);
  if (session === undefined) throw new Error("the session row is gone");
  const driver = new Driver({
    session,
    log: opened.log,
    relay: opened.client,
    translator: { initial: initialTranslateState, translate },
    onCommit,
  });
  drivers.push(driver);
  void driver.start();
  return driver;
}

/** The frame the hub writes down the relay, logged before the agent reads it. */
function input(opened: Fixture, frame: unknown): Promise<{ offset: number }> {
  return opened.client.call("relay.input", {
    sessionId: opened.session.id,
    frame: JSON.stringify(frame),
  });
}

describe("a driver over a live session", () => {
  it("translates a turn into the event log, one batch at a time", async () => {
    const opened = await spawn();
    const commits = new Commits();
    const driver = drive(opened, commits.onCommit);

    await input(opened, { type: "prompt", message: "Hello world" });
    // The turn parks on a card: a message, a tool call and the dialog have all gone by.
    await commits.until((events) => kinds(events, "permission").length > 0);

    const messages = kinds(commits.events, "message");
    expect(messages.find((event) => event.role === "user")).toMatchObject({
      role: "user",
      text: "Hello world",
      // Minted from the `in` frame's offset, so a reindex mints the same one.
      id: expect.stringMatching(/^u\d+$/),
    });
    const assistant = messages.find((event) => event.role === "assistant");
    expect(assistant).toMatchObject({ role: "assistant", text: "Hello world" });
    expect(kinds(commits.events, "status")).toContainEqual(
      expect.objectContaining({ status: "running" }),
    );
    expect(kinds(commits.events, "tool")).toContainEqual(
      expect.objectContaining({
        id: "t1",
        name: "bash",
        status: "running",
        args: { command: "ls" },
      }),
    );
    expect(kinds(commits.events, "permission")).toContainEqual(
      expect.objectContaining({
        id: "ui1",
        kind: "select",
        title: "Allow dangerous command?",
        options: [
          { value: "Allow", label: "Allow" },
          { value: "Block", label: "Block" },
        ],
      }),
    );

    // The deltas streamed in earlier batches; the message that ended them replaced them, in one
    // transaction, so the log a client reads holds the message and no leftover delta.
    const stored = opened.log.page({ sessionId: opened.session.id }).events;
    expect(stored).toContainEqual(
      expect.objectContaining({ type: "message", role: "assistant", id: assistant?.id }),
    );
    expect(kinds(stored, "delta")).toHaveLength(0);
    // Several chunks reached the log, so the batches are per chunk rather than one lump.
    expect(commits.batches.length).toBeGreaterThan(1);
    // The offset the driver reached is the row's, so a restart resumes from there.
    expect(driver.committedOffset).toBeGreaterThan(0);
    expect(getSession(opened.db, opened.session.id)?.rawOffset).toBe(driver.committedOffset);
  }, 20_000);

  it("settles the turn when the operator answers the card it is blocked on", async () => {
    const opened = await spawn();
    const commits = new Commits();
    drive(opened, commits.onCommit);

    await input(opened, { type: "prompt", message: "Hello world" });
    await commits.until((events) => kinds(events, "permission").length > 0);

    await input(opened, { type: "extension_ui_response", id: "ui1", value: "Allow" });
    await commits.until((events) =>
      kinds(events, "status").some((event) => event.status === "idle"),
    );

    // The verdict is stored from the `in` frame, not from the agent's echo of it (ADR 0023).
    expect(kinds(commits.events, "permission-resolved")).toContainEqual(
      expect.objectContaining({ id: "ui1", decision: "Allow" }),
    );
    expect(kinds(commits.events, "tool")).toContainEqual(
      expect.objectContaining({ id: "t1", status: "ok", result: "a.txt" }),
    );
    const stored = opened.log.page({ sessionId: opened.session.id });
    expect(stored.events.at(-1)).toMatchObject({ type: "status", status: "idle" });
    expect(kinds(stored.events, "delta")).toHaveLength(0);
  }, 20_000);

  it("commits the offset of a chunk that produced no event, and fans nothing out", async () => {
    // A fire-and-forget dial the translator drops: the pane's editor text. The batch has no events,
    // but the offset still has to move, or the driver would re-read that frame for ever.
    const opened = await spawn({
      start: [
        { emit: { type: "extension_ui_request", id: "e1", method: "set_editor_text", text: "x" } },
      ],
    });
    const commits = new Commits();
    const driver = drive(opened, commits.onCommit);

    await waitUntil(() => driver.committedOffset > 0);
    // The whole raw log, which is that one frame: the offset reached its end with nothing to store.
    const bytes = opened.host.relay(opened.session.id)?.info().rawBytes ?? 0;
    expect(driver.committedOffset).toBe(bytes);
    expect(commits.batches).toEqual([]);
    expect(opened.log.page({ sessionId: opened.session.id }).events).toEqual([]);
    expect(getSession(opened.db, opened.session.id)?.rawOffset).toBe(bytes);
  }, 20_000);

  it("ends and says why when the connection goes away", async () => {
    const opened = await spawn();
    const commits = new Commits();
    const driver = drive(opened, commits.onCommit);
    await new Promise((resolve) => setImmediate(resolve));

    // hostd is gone: the read ends with the connection, and the driver stops rather than retrying.
    // Re-adopting a session is the server's decision, so the driver only has to say what happened.
    opened.client.close();
    await driver.stop();

    expect(driver.failure).toBeInstanceOf(Error);
    expect(commits.events).toEqual([]);
  }, 20_000);

  it("still reads when it is stopped before it is started", async () => {
    const opened = await spawn();
    const commits = new Commits();
    const session = getSession(opened.db, opened.session.id);
    if (session === undefined) throw new Error("the session row is gone");
    const driver = new Driver({
      session,
      log: opened.log,
      relay: opened.client,
      translator: { initial: initialTranslateState, translate },
      onCommit: commits.onCommit,
    });
    drivers.push(driver);

    // A server that tears a driver down before wiring it up must not leave it dead: stopping
    // something that never ran is a no-op, and a later start reads the log.
    await driver.stop();
    void driver.start();
    await input(opened, { type: "prompt", message: "Hello world" });
    await commits.until((events) => kinds(events, "permission").length > 0);
    expect(commits.events.length).toBeGreaterThan(0);
  }, 20_000);

  it("does not commit a chunk that only extends a frame in progress", async () => {
    const opened = await spawn();
    const commits = new Commits();
    const driver = drive(opened, commits.onCommit);
    // A frame that never ends: the translator holds it, so the offset must not move, and nothing
    // half a line long may reach the log.
    const held = await opened.client.call("relay.input", {
      sessionId: opened.session.id,
      frame: '{"type":"prompt"',
      more: true,
    });
    expect(held.offset).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(commits.batches).toEqual([]);
    expect(driver.committedOffset).toBe(0);
    expect(opened.log.page({ sessionId: opened.session.id }).events).toEqual([]);
  }, 20_000);
});

describe("a message that was still streaming when the driver stopped", () => {
  // A hub that dies mid-message rebuilds its translator from nothing. What it must not do is mint a
  // new id for the message the deltas already stream into, or leave those deltas orphaned: the
  // transcript a restart produces has to be the one a reindex from the raw log produces (ADR 0027).
  const script: Script = {
    rules: [
      {
        match: { type: "prompt" },
        steps: [
          { emit: { type: "turn_start" } },
          { emit: { type: "message_start", message: { role: "assistant", content: [] } } },
          {
            emit: {
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "half a sen" },
            },
          },
          // The window a crash lands in: the deltas are committed, the message is not.
          { delayMs: 400 },
          {
            emit: {
              type: "message_end",
              message: { role: "assistant", content: [{ type: "text", text: "half a sentence" }] },
            },
          },
          { emit: { type: "agent_settled" } },
        ],
      },
    ],
  };

  /** The events without the numbers a restart may renumber but must not change. */
  function payloads(events: StoredEvent[]): SessionEvent[] {
    return events.map(({ seq: _seq, ...event }) => event as SessionEvent);
  }

  it("drops the deltas past its checkpoint and derives the same message a reindex does", async () => {
    const opened = await spawn(script);
    const commits = new Commits();
    const driver = drive(opened, commits.onCommit);

    await input(opened, { type: "prompt", message: "stream at me" });
    await commits.until((events) => kinds(events, "delta").length > 0);
    const streaming = kinds(commits.events, "delta")[0];
    if (streaming === undefined) throw new Error("no delta was committed");
    // The checkpoint sits behind the message those deltas are streaming into.
    const checkpoint = getSession(opened.db, opened.session.id);
    expect(checkpoint?.rawSeq).toBeLessThan(streaming.seq);

    // The driver goes away in the middle of the message; the fake pi keeps writing the rest.
    await driver.stop();

    // A restarted hub: the same row, a translator starting from `initial()`.
    const resumed = new Commits();
    drive(opened, resumed.onCommit);
    await resumed.until((events) => kinds(events, "status").some((e) => e.status === "idle"));

    const whole = opened.log.page({ sessionId: opened.session.id }).events;
    expect(kinds(whole, "delta")).toHaveLength(0);
    const messages = kinds(whole, "message").filter((event) => event.role === "assistant");
    expect(messages).toHaveLength(1);
    // The message carries the id its deltas carried, so coalescing replaced them rather than
    // leaving a second, differently-named message behind.
    expect(messages[0]).toMatchObject({ id: streaming.messageId, text: "half a sentence" });

    // A reindex from nothing: the raw log translated again through the same function.
    const before = payloads(whole);
    opened.log.clear(opened.session.id);
    rewindRawOffset(opened.db, opened.session.id, 0);
    const reindexed = new Commits();
    drive(opened, reindexed.onCommit);
    await reindexed.until((events) => kinds(events, "status").some((e) => e.status === "idle"));

    expect(payloads(opened.log.page({ sessionId: opened.session.id }).events)).toEqual(before);
  }, 30_000);
});

describe("what the agent says about itself", () => {
  it("hands the hub a live patch for a batch that stores no event", async () => {
    // A picker's contents are not a transcript line: the answer to `get_available_models` reaches
    // the server as live state, and the log gains nothing from it (ADR 0037).
    const opened = await spawn();
    const commits = new Commits();
    drive(opened, commits.onCommit);

    await input(opened, { type: "get_available_models", id: "models" });
    await waitUntil(() => commits.lives.length > 0);

    expect(commits.lives[0]?.models).toEqual([
      { value: "fake/fake-model", label: "fake-model", provider: "fake" },
      { value: "fake/other-model", label: "other-model", provider: "fake" },
    ]);
    expect(commits.events).toEqual([]);
  });

  it("reports the model and level a running session is on, as the agent has them", async () => {
    const opened = await spawn();
    const commits = new Commits();
    drive(opened, commits.onCommit);

    await input(opened, { type: "get_state", id: "state" });
    await waitUntil(() => commits.lives.some((live) => live.model !== undefined));

    expect(commits.lives.at(-1)).toMatchObject({
      model: "fake/fake-model",
      thinkingLevel: "high",
    });
  });
});

describe("a live patch while the checkpoint is pinned", () => {
  it("delivers it without a commit, so an open dialog does not swallow it", async () => {
    // A desk prompt pins the checkpoint at the frame it started on, and nothing is stored past it
    // until the turn ends. The hub asks a session what it offers precisely when the operator opens
    // it, which can be mid-turn — so a patch that rode no event would be dropped for good if the
    // pinned path returned early (ADR 0038).
    const opened = await spawn({
      start: [
        {
          emit: {
            type: "extension_ui_request",
            id: "ui-desk",
            method: "user_editor",
            title: "Edit on the host's screen",
          },
        },
      ],
    });
    const commits = new Commits();
    const driver = drive(opened, commits.onCommit);
    await commits.until((events) => kinds(events, "desk-prompt").length > 0);
    const pinned = driver.committedOffset;

    await input(opened, { type: "get_available_models", id: "models" });
    await waitUntil(() => commits.lives.length > 0);

    expect(commits.lives[0]?.models).toHaveLength(2);
    // Nothing was stored for the answer, and the checkpoint did not move.
    expect(commits.events).toHaveLength(1);
    expect(driver.committedOffset).toBe(pinned);
  });
});
