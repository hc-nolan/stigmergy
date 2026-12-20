import type { QueuedMessage, SessionInfo } from "@stigmergy-dev/protocol";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import Inspector from "../src/lib/Inspector.svelte";

// The session's details rail, mounted: each line has to be a field of the row or the queue the hub
// sent, and a field it did not send has to be absent rather than filled in.

afterEach(cleanup);

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "box:11111111-1111-4111-8111-111111111111",
    host: "box",
    harness: "pi",
    capabilities: ["steer", "abort"],
    cwd: "/work/project",
    title: "project",
    createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    status: "idle",
    busy: false,
    ...overrides,
  };
}

function inspect(overrides: Partial<SessionInfo> = {}, queued: QueuedMessage[] = []) {
  return render(Inspector, { props: { session: session(overrides), queued } });
}

/** Each fact on screen, by key, as text. */
function facts(): Record<string, string> {
  const shown: Record<string, string> = {};
  for (const dd of screen.getByTestId("inspector").querySelectorAll("dd")) {
    shown[dd.dataset.fact ?? ""] = dd.textContent?.trim() ?? "";
  }
  return shown;
}

describe("Inspector", () => {
  it("shows where the session runs and leaves out what the hub did not report", () => {
    inspect();
    const shown = facts();
    expect(shown).toMatchObject({
      host: "box",
      harness: "pi",
      cwd: "/work/project",
      queue: "empty",
      session: "box:11111111-1111-4111-8111-111111111111",
    });
    for (const absent of ["branch", "model", "thinking", "mode", "command", "pid", "busy-since"]) {
      expect(shown, absent).not.toHaveProperty(absent);
    }
    expect(screen.queryByTestId("inspector-activity")).toBeNull();
  });

  it("shows the model, effort, mode and branch the hub reported, as reported", () => {
    inspect({
      model: "fake/fake-model",
      thinkingLevel: "high",
      mode: "plan",
      branch: "feat/rail",
      agentSessionId: "agent-1",
      pid: 4242,
    });
    expect(facts()).toMatchObject({
      model: "fake/fake-model",
      thinking: "high",
      mode: "plan",
      branch: "feat/rail",
      "agent-session": "agent-1",
      pid: "4242",
    });
  });

  it("counts the queue the hub sent", () => {
    inspect({}, [
      { id: "a", text: "one" },
      { id: "b", text: "two" },
    ]);
    expect(facts().queue).toBe("2 messages waiting");
  });

  it("puts the instant itself on each time", () => {
    const busySince = Date.UTC(2026, 0, 2, 4, 0, 0);
    inspect({ busy: true, busySince, status: "running" });
    const started = screen.getByTestId("inspector").querySelector('[data-fact="started"] time');
    const began = screen.getByTestId("inspector").querySelector('[data-fact="busy-since"] time');
    expect(started?.getAttribute("datetime")).toBe("2026-01-02T03:04:05.000Z");
    expect(began?.getAttribute("datetime")).toBe("2026-01-02T04:00:00.000Z");
  });

  it("says a card is waiting before it says the turn is running", () => {
    inspect({
      busy: true,
      waiting: true,
      status: "running",
      activity: { kind: "permission", label: "needs approval · Allow Bash?" },
    });
    expect(screen.getByTestId("inspector-status").textContent).toBe("waiting for you");
    expect(screen.getByTestId("inspector-activity").textContent).toBe(
      "needs approval · Allow Bash?",
    );
  });

  it("shows the session's whole-log usage totals, its estimated cost and its context", () => {
    render(Inspector, {
      props: {
        session: session({
          usage: {
            input: 2,
            output: 19,
            cacheRead: 18570,
            cacheWrite: 40,
            costUsd: 0.1842,
          },
        }),
        queued: [],
        context: { used: 45210, window: 200000 },
      },
    });
    expect(facts()).toMatchObject({
      usage: "in 2 · out 19 · cache 18.6k read · 40 written",
      cost: "est. $0.1842",
      context: "45.2k of 200k",
    });
    const cost = screen.getByTestId("inspector").querySelector('[data-fact="cost"]');
    expect(cost?.getAttribute("title")).toContain("not a bill");
  });

  it("leaves usage out until the hub has reported some", () => {
    inspect();
    for (const absent of ["usage", "cost", "context"]) {
      expect(facts(), absent).not.toHaveProperty(absent);
    }
  });

  it("shows a token total with no cost when the harness reported no money", () => {
    inspect({ usage: { input: 10, output: 5 } });
    expect(facts()).toMatchObject({ usage: "in 10 · out 5" });
    expect(facts()).not.toHaveProperty("cost");
  });

  it("names detached subagents once the turn is over", () => {
    inspect({ background: 2 });
    expect(screen.getByTestId("inspector-status").textContent).toBe("2 subagents still working");
  });

  it("shows the same facts whatever the harness is called", () => {
    const reported = { model: "m", thinkingLevel: "low", branch: "main" };
    inspect({ ...reported, harness: "pi" });
    const known = Object.keys(facts());
    cleanup();
    inspect({ ...reported, harness: "a-harness-nobody-has-heard-of" });
    expect(Object.keys(facts())).toEqual(known);
    expect(facts().harness).toBe("a-harness-nobody-has-heard-of");
  });
});
