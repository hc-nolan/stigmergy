import { join } from "node:path";
import type { SessionActivity, SessionEvent } from "@stigmergy-dev/protocol";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import { activityFromLog, argHint, clipLine, nextActivity } from "../src/activity.ts";
import { createSession, EventLog, openDatabase } from "../src/index.ts";

function step(
  current: SessionActivity | undefined,
  event: SessionEvent,
): SessionActivity | undefined {
  return nextActivity(current, event);
}

describe("nextActivity", () => {
  it("a tool call says its name and what it is doing", () => {
    const tool = step(undefined, {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "git status --short" },
      status: "running",
    });
    expect(tool).toEqual({ kind: "tool", label: "bash · git status --short" });

    // The settle frame carries no args, so the label it settles stands rather than blanking.
    expect(step(tool, { type: "tool", id: "t1", name: "bash", status: "ok" })).toBe(tool);
  });

  it("a running update without args keeps the call it is updating", () => {
    const tool: SessionActivity = { kind: "tool", label: "subagent · review this diff" };
    expect(step(tool, { type: "tool", id: "t1", name: "subagent", status: "running" })).toBe(tool);
  });

  it("a different tool with no args replaces the previous tool's hint", () => {
    const bash = step(undefined, {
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

  it("a card is what the hint says while the agent cannot move", () => {
    const permission = step(undefined, {
      type: "permission",
      id: "p1",
      kind: "confirm",
      title: "Run the tests?",
    });
    expect(permission).toEqual({ kind: "permission", label: "needs approval · Run the tests?" });
    expect(step(permission, { type: "permission-resolved", id: "p1", decision: "allow" })).toBe(
      undefined,
    );

    // A refused question closes nothing, so the hint stays up.
    const question = step(undefined, {
      type: "question",
      id: "q1",
      questions: [{ question: "Which env?", options: [{ label: "dev" }] }],
    });
    expect(question).toEqual({ kind: "question", label: "question · Which env?" });
    expect(step(question, { type: "question-result", id: "q1", ok: false, reason: "nope" })).toBe(
      question,
    );
    expect(step(question, { type: "question-closed", id: "q1" })).toBe(undefined);

    const desk = step(undefined, {
      type: "desk-prompt",
      id: "d1",
      kind: "confirm",
      title: "rm -rf outside the repo?",
    });
    expect(desk).toEqual({ kind: "desk", label: "at the desk · rm -rf outside the repo?" });
    expect(step(desk, { type: "desk-prompt-closed", id: "d1" })).toBe(undefined);
  });

  it("a turn starts with no hint, and only a thinking event says thinking", () => {
    // Starting a turn says nothing about reasoning: a turn with reasoning off is not thinking.
    expect(step(undefined, { type: "status", status: "running" })).toBe(undefined);
    expect(step(undefined, { type: "status", status: "starting" })).toBe(undefined);

    const thinking = step(undefined, { type: "thinking", messageId: "m1", text: "weighing " });
    expect(thinking).toEqual({ kind: "thinking", label: "thinking" });
    const writing = step(thinking, { type: "delta", messageId: "m1", text: "I will" });
    expect(writing).toEqual({ kind: "writing", label: "writing" });
    expect(step(undefined, { type: "message", id: "m1", role: "assistant", text: "done" })).toEqual(
      { kind: "writing", label: "writing" },
    );
    // Unchanged kinds are the same object, so a caller can publish on identity alone.
    expect(step(writing, { type: "delta", messageId: "m1", text: " now" })).toBe(writing);
    expect(step(writing, { type: "status", status: "idle" })).toBe(undefined);
    expect(step(writing, { type: "status", status: "exited" })).toBe(undefined);
  });

  it("a status that only carries a detail leaves the work being done alone", () => {
    const tool: SessionActivity = { kind: "tool", label: "bash · ls" };
    expect(step(tool, { type: "status", status: "running", detail: "thinking level off" })).toBe(
      tool,
    );
    expect(step(tool, { type: "status", status: "idle", detail: "thinking level off" })).toBe(
      undefined,
    );
  });

  it("a user message and an unrelated frame change nothing", () => {
    const tool: SessionActivity = { kind: "tool", label: "read · src/app.ts" };
    expect(step(tool, { type: "message", id: "m1", role: "user", text: "hi" })).toBe(tool);
    expect(step(tool, { type: "usage", input: 10 })).toBe(tool);
    expect(step(tool, { type: "notice", level: "info", message: "x" })).toBe(tool);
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
  it("rebuilds the hint from the last turn boundary after a restart", () => {
    const isolation = useIsolation();
    const db = openDatabase(join(isolation.dir, "hub.db"));
    const log = new EventLog(db);
    const session = createSession(db, { host: "box", harness: "pi", cwd: "/work" });

    log.append(session.id, { type: "status", status: "running", since: 1 });
    log.append(session.id, {
      type: "tool",
      id: "t1",
      name: "bash",
      args: { command: "ls" },
      status: "running",
    });
    expect(activityFromLog(db, session.id)).toEqual({ kind: "tool", label: "bash · ls" });

    log.append(session.id, { type: "status", status: "running", detail: "thinking level off" });
    expect(activityFromLog(db, session.id)).toEqual({ kind: "tool", label: "bash · ls" });

    log.append(session.id, { type: "status", status: "idle" });
    expect(activityFromLog(db, session.id)).toBe(undefined);
    db.close();
  });
});
