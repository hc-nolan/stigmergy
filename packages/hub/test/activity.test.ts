import { join } from "node:path";
import type { SessionActivity, SessionEvent } from "@stigmergy-dev/protocol";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import {
  type ActivityState,
  activityFromLog,
  activityOf,
  argHint,
  clipLine,
  emptyActivity,
  nextActivity,
} from "../src/activity.ts";
import { createSession, EventLog, openDatabase } from "../src/index.ts";

type Event = SessionEvent & { ts?: number };

function run(events: Event[], state: ActivityState = emptyActivity()): ActivityState {
  let current = state;
  for (const event of events) current = nextActivity(current, event);
  return current;
}

function step(current: ActivityState, event: Event): SessionActivity | undefined {
  return activityOf(nextActivity(current, event));
}

describe("nextActivity", () => {
  it("a tool call says its name and what it is doing while it runs, and settles cleanly", () => {
    const running = nextActivity(emptyActivity(), {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "git status --short" },
      status: "running",
    });
    expect(activityOf(running)).toEqual({ kind: "tool", label: "bash · git status --short" });
    const settled = nextActivity(running, { type: "tool", id: "t1", name: "bash", status: "ok" });
    expect(activityOf(settled)).toBe(undefined);
  });

  it("a running update without args keeps the call it is updating, and the same call is not a change", () => {
    const running = nextActivity(emptyActivity(), {
      type: "tool",
      id: "t1",
      name: "subagent",
      args: { description: "review this diff" },
      status: "running",
    });
    const updated = nextActivity(running, {
      type: "tool",
      id: "t1",
      name: "subagent",
      status: "running",
    });
    expect(activityOf(updated)).toEqual({ kind: "tool", label: "subagent · review this diff" });
    expect(
      nextActivity(updated, {
        type: "tool",
        id: "t1",
        name: "subagent",
        args: { description: "review this diff" },
        status: "running",
      }),
    ).toBe(updated);
  });

  it("a different tool with no args replaces the previous tool's hint", () => {
    const bash = nextActivity(emptyActivity(), {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "ls" },
      status: "running",
    });
    expect(step(bash, { type: "tool", id: "t2", name: "weather", status: "running" })).toEqual({
      kind: "tool",
      label: "weather",
    });
  });

  it("parallel calls to the same tool settle by call id, not by tool name", () => {
    const reading = run([
      { type: "status", status: "running" },
      { type: "tool", id: "t1", name: "read", args: { path: "a.ts" }, status: "running" },
      { type: "tool", id: "t2", name: "read", args: { path: "b.ts" }, status: "running" },
    ]);
    expect(activityOf(reading)).toEqual({ kind: "tool", label: "read · b.ts" });
    const firstDone = nextActivity(reading, {
      type: "tool",
      id: "t1",
      name: "read",
      status: "ok",
    });
    expect(activityOf(firstDone)).toEqual({ kind: "tool", label: "read · b.ts" });
    const secondDone = nextActivity(firstDone, {
      type: "tool",
      id: "t2",
      name: "read",
      status: "ok",
    });
    expect(activityOf(secondDone)).toBe(undefined);
  });

  it("a card puts the work aside and resolving it restores the work", () => {
    const worked = run([
      { type: "status", status: "running" },
      { type: "tool", id: "t1", name: "bash", args: { command: "pnpm test" }, status: "running" },
    ]);
    const waiting = nextActivity(worked, {
      type: "permission",
      id: "p1",
      kind: "confirm",
      title: "Allow Bash?",
    });
    expect(activityOf(waiting)).toEqual({
      kind: "permission",
      label: "needs approval · Allow Bash?",
    });
    const resolved = nextActivity(waiting, {
      type: "permission-resolved",
      id: "p1",
      decision: "allow",
    });
    expect(activityOf(resolved)).toEqual({ kind: "tool", label: "bash · pnpm test" });
  });

  it("two cards keep the remaining one up until both settle, then restore the work", () => {
    const worked = run([
      { type: "status", status: "running" },
      { type: "thinking", messageId: "m1", text: "weighing " },
    ]);
    const first = nextActivity(worked, {
      type: "permission",
      id: "p1",
      kind: "confirm",
      title: "Allow Bash?",
    });
    const second = nextActivity(first, {
      type: "permission",
      id: "p2",
      kind: "confirm",
      title: "Allow Edit?",
    });
    expect(activityOf(second)?.label).toBe("needs approval · Allow Edit?");
    const firstResolved = nextActivity(second, {
      type: "permission-resolved",
      id: "p1",
      decision: "allow",
    });
    expect(activityOf(firstResolved)?.label).toBe("needs approval · Allow Edit?");
    const secondResolved = nextActivity(firstResolved, {
      type: "permission-resolved",
      id: "p2",
      decision: "allow",
    });
    expect(activityOf(secondResolved)).toEqual({ kind: "thinking", label: "thinking" });
  });

  it("a card that timed out is not reported as still waiting", () => {
    const worked = run([
      { type: "status", status: "running", ts: 1_000 },
      { type: "thinking", messageId: "m1", text: "weighing ", ts: 1_001 },
    ]);
    const waiting = nextActivity(worked, {
      type: "permission",
      id: "p1",
      kind: "confirm",
      title: "Run a command",
      timeoutMs: 1_000,
      ts: 1_002,
    });
    expect(activityOf(waiting, 1_500)).toEqual({
      kind: "permission",
      label: "needs approval · Run a command",
    });
    expect(activityOf(waiting, 2_003)).toEqual({ kind: "thinking", label: "thinking" });
  });

  it("a card is settled by its id, including a question closed by permission-resolved", () => {
    const question = nextActivity(emptyActivity(), {
      type: "question",
      id: "q1",
      questions: [{ question: "Which env?", options: [{ label: "dev" }] }],
    });
    // A refused answer closes nothing, so the hint stays up.
    expect(
      step(question, { type: "question-result", id: "q1", ok: false, reason: "nope" }),
    ).toEqual({ kind: "question", label: "question · Which env?" });
    expect(step(question, { type: "permission-resolved", id: "q1", decision: "allow" })).toBe(
      undefined,
    );

    const desk = nextActivity(emptyActivity(), {
      type: "desk-prompt",
      id: "d1",
      kind: "confirm",
      title: "rm -rf outside the repo?",
    });
    expect(activityOf(desk)).toEqual({
      kind: "desk",
      label: "at the desk · rm -rf outside the repo?",
    });
    expect(step(desk, { type: "desk-prompt-closed", id: "d1" })).toBe(undefined);
  });

  it("a turn starts with no hint, and only a thinking event says thinking", () => {
    // Starting a turn says nothing about reasoning: a turn with reasoning off is not thinking.
    expect(step(emptyActivity(), { type: "status", status: "running" })).toBe(undefined);
    expect(step(emptyActivity(), { type: "status", status: "starting" })).toBe(undefined);

    const thinking = step(emptyActivity(), {
      type: "thinking",
      messageId: "m1",
      text: "weighing ",
    });
    expect(thinking).toEqual({ kind: "thinking", label: "thinking" });
    const writing = step(emptyActivity(), { type: "delta", messageId: "m1", text: "I will" });
    expect(writing).toEqual({ kind: "writing", label: "writing" });
    expect(
      step(emptyActivity(), { type: "message", id: "m1", role: "assistant", text: "done" }),
    ).toEqual({ kind: "writing", label: "writing" });

    const live = run([
      { type: "status", status: "running" },
      { type: "delta", messageId: "m1", text: "I will" },
    ]);
    const idle = nextActivity(live, { type: "status", status: "idle" });
    expect(activityOf(idle)).toBe(undefined);
    expect(nextActivity(idle, { type: "status", status: "idle" })).toBe(idle);
    expect(activityOf(nextActivity(live, { type: "status", status: "exited" }))).toBe(undefined);
  });

  it("a status that only carries a detail leaves the work being done alone", () => {
    const tool = run([
      { type: "status", status: "running" },
      { type: "tool", id: "t1", name: "bash", args: { command: "ls" }, status: "running" },
    ]);
    expect(
      activityOf(
        nextActivity(tool, { type: "status", status: "running", detail: "thinking level off" }),
      ),
    ).toEqual({ kind: "tool", label: "bash · ls" });
    expect(
      activityOf(
        nextActivity(tool, { type: "status", status: "idle", detail: "thinking level off" }),
      ),
    ).toBe(undefined);
  });

  it("a user message and an unrelated frame change nothing", () => {
    const tool = run([
      { type: "tool", id: "t1", name: "read", args: { path: "src/app.ts" }, status: "running" },
    ]);
    expect(nextActivity(tool, { type: "message", id: "m1", role: "user", text: "hi" })).toBe(tool);
    expect(nextActivity(tool, { type: "usage", input: 10 })).toBe(tool);
    expect(nextActivity(tool, { type: "notice", level: "info", message: "x" })).toBe(tool);
  });

  it("the hint is one clipped line, and a bare object says nothing", () => {
    expect(clipLine("  git\n  status\t--short ")).toBe("git status --short");
    expect(clipLine("x".repeat(200)).length).toBe(80);
    expect(clipLine("x".repeat(200)).endsWith("…")).toBe(true);
    expect(argHint({ path: "/a/b.ts" })).toBe("/a/b.ts");
    expect(argHint({})).toBe("");
    expect(argHint(undefined)).toBe("");
    expect(argHint({ command: "y".repeat(200) }).length).toBe(80);
  });
});

describe("activityFromLog", () => {
  it("rebuilds the hint from the bounded tail of the log after a restart", () => {
    const isolation = useIsolation();
    const db = openDatabase(join(isolation.dir, "hub.db"));
    const log = new EventLog(db);
    const session = createSession(db, { host: "box", harness: "pi", cwd: "/work" });

    log.append(session.id, { type: "status", status: "running" }, 1_000);
    log.append(
      session.id,
      { type: "tool", id: "t1", name: "bash", args: { command: "ls" }, status: "running" },
      1_001,
    );
    log.append(
      session.id,
      { type: "permission", id: "p1", kind: "confirm", title: "Allow Bash?" },
      1_002,
    );
    log.append(session.id, { type: "permission-resolved", id: "p1", decision: "allow" }, 1_003);
    expect(activityOf(activityFromLog(db, session.id))).toEqual({
      kind: "tool",
      label: "bash · ls",
    });

    log.append(session.id, { type: "tool", id: "t1", name: "bash", status: "ok" }, 1_004);
    expect(activityOf(activityFromLog(db, session.id))).toBe(undefined);

    log.append(session.id, { type: "status", status: "idle" }, 1_005);
    expect(activityOf(activityFromLog(db, session.id))).toBe(undefined);
    db.close();
  });

  it("reads only the most recent events, not the whole session", () => {
    const isolation = useIsolation();
    const db = openDatabase(join(isolation.dir, "hub.db"));
    const log = new EventLog(db);
    const session = createSession(db, { host: "box", harness: "pi", cwd: "/work" });

    log.append(session.id, { type: "status", status: "running" }, 1_000);
    log.append(
      session.id,
      { type: "tool", id: "t1", name: "bash", args: { command: "ls" }, status: "running" },
      1_001,
    );
    for (let index = 0; index < 250; index += 1) {
      log.append(
        session.id,
        { type: "notice", level: "info", message: `note ${index}` },
        1_002 + index,
      );
    }
    expect(activityOf(activityFromLog(db, session.id))).toBe(undefined);
    db.close();
  });
});
