import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_BIN, FAKE_PI_VERSION, fakePiEnv, useIsolation } from "../src/index.ts";
import { Driver, isType } from "./driver.ts";

function pi(env: Record<string, string>, args: string[] = ["--mode", "rpc"]): Driver {
  return new Driver("pi", args, env);
}

describe("the fake pi", () => {
  it("is the pi an isolated test finds on PATH", () => {
    const iso = useIsolation();
    const found = execFileSync("sh", ["-c", "command -v pi"], { env: iso.env, encoding: "utf8" });
    expect(found.trim()).toBe(join(FAKE_BIN, "pi"));
    expect(execFileSync("pi", ["--version"], { env: iso.env, encoding: "utf8" }).trim()).toBe(
      FAKE_PI_VERSION,
    );
  });

  it("lists --mcp-config in its help unless told not to", () => {
    const iso = useIsolation();
    const help = (env: Record<string, string>) =>
      execFileSync("pi", ["--help"], { env: { ...iso.env, ...env }, encoding: "utf8" });
    expect(help({})).toContain("--mcp-config");
    expect(help(fakePiEnv(iso.dir, { noMcpFlag: true }))).not.toContain("--mcp-config");
  });

  it("records the argv and env it was started with", async () => {
    const iso = useIsolation();
    const record = join(iso.dir, "record.json");
    const agent = pi({ ...iso.env, ...fakePiEnv(iso.dir, { record }), EXTRA: "1" }, [
      "--mode",
      "rpc",
      "--name",
      "n",
    ]);
    await agent.end();
    const seen = JSON.parse(readFileSync(record, "utf8")) as {
      argv: string[];
      env: Record<string, string>;
    };
    expect(seen.argv).toEqual(["--mode", "rpc", "--name", "n"]);
    expect(seen.env.EXTRA).toBe("1");
  });

  it("plays a turn that waits on a dialog, and ends it when the dialog is answered", async () => {
    const iso = useIsolation();
    const agent = pi(iso.env);
    agent.send({ id: "1", type: "prompt", message: "hi" });
    const turn = await agent.until(isType("extension_ui_request"));
    expect(Driver.types(turn)).toEqual([
      "response",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      "message_update",
      "message_update",
      "message_end",
      "tool_execution_start",
      "extension_ui_request",
    ]);
    expect(turn[0]).toMatchObject({ success: true, data: { disposition: "started" } });

    agent.send({ id: "2", type: "get_state" });
    const [state] = await agent.until(isType("response"));
    expect(state).toMatchObject({ data: { isStreaming: true } });

    agent.send({ type: "extension_ui_response", id: "ui1", value: "Allow" });
    const end = await agent.until(isType("agent_settled"));
    expect(Driver.types(end)).toEqual(["tool_execution_end", "agent_end", "agent_settled"]);
    expect(await agent.end()).toEqual({ code: 0, signal: null });
  });

  it("sends a tool call twice: announced with args, settled without them", async () => {
    const iso = useIsolation();
    const agent = pi(iso.env);
    agent.send({ id: "1", type: "prompt", message: "hi" });
    const [start] = (await agent.until(isType("extension_ui_request"))).filter(
      isType("tool_execution_start"),
    );
    agent.send({ type: "extension_ui_response", id: "ui1" });
    const [end] = (await agent.until(isType("agent_settled"))).filter(isType("tool_execution_end"));
    expect(start).toMatchObject({ toolCallId: "t1", args: { command: "ls" } });
    expect(end).toMatchObject({ toolCallId: "t1" });
    expect(end).not.toHaveProperty("args");
    await agent.end();
  });

  it("refuses a bare prompt mid-turn, queues a follow-up and echoes a steer", async () => {
    const iso = useIsolation();
    const agent = pi(iso.env);
    agent.send({ id: "1", type: "prompt", message: "hi" });
    await agent.until(isType("extension_ui_request"));

    agent.send({ id: "2", type: "prompt", message: "again" });
    const [refused] = await agent.until(isType("response"));
    expect(refused).toMatchObject({ id: "2", success: false });

    agent.send({ id: "3", type: "prompt", message: "later", streamingBehavior: "followUp" });
    expect((await agent.until(isType("response")))[0]).toMatchObject({
      success: true,
      data: { disposition: "queued" },
    });
    agent.send({ id: "4", type: "follow_up", message: "later" });
    expect((await agent.until(isType("response")))[0]).toMatchObject({
      data: { disposition: "queued" },
    });

    agent.send({ id: "5", type: "prompt", message: "turn left", streamingBehavior: "steer" });
    const steer = await agent.until(isType("message_end"));
    expect(Driver.types(steer)).toEqual(["response", "message_start", "message_end"]);
    expect(steer[2]).toMatchObject({ message: { role: "user", content: "turn left" } });
    await agent.end();
  });

  it("aborts a turn", async () => {
    const iso = useIsolation();
    const agent = pi(iso.env);
    agent.send({ id: "1", type: "prompt", message: "hi" });
    await agent.until(isType("extension_ui_request"));
    agent.send({ id: "2", type: "abort" });
    const frames = await agent.until(isType("agent_settled"));
    expect(frames.at(-1)).toEqual({ type: "agent_settled", aborted: true });
    await agent.end();
  });

  it("streams thinking with the same frame shape as text", async () => {
    const iso = useIsolation();
    const agent = pi(iso.env);
    agent.send({ id: "1", type: "prompt", message: "ponder this" });
    const updates = (await agent.until(isType("extension_ui_request"))).filter(
      isType("message_update"),
    );
    expect(updates.map((u) => (u.assistantMessageEvent as { type: string }).type)).toEqual([
      "thinking_delta",
      "thinking_delta",
      "text_delta",
      "text_delta",
    ]);
    await agent.end();
  });

  it("repeats a subagent's progress snapshot, and ends a detached run at once", async () => {
    const iso = useIsolation();
    const agent = pi({ ...iso.env, ...fakePiEnv(iso.dir, { asyncDir: "/runs/1" }) });
    agent.send({ id: "1", type: "prompt", message: "delegate it" });
    const updates = (await agent.until(isType("extension_ui_request"))).filter(
      isType("tool_execution_update"),
    );
    expect(updates[0]).toEqual(updates[1]);
    agent.send({ type: "extension_ui_response", id: "ui1" });
    await agent.until(isType("agent_settled"));

    agent.send({ id: "2", type: "prompt", message: "detach a review" });
    const detached = await agent.until(isType("agent_settled"));
    const [end] = detached.filter(isType("tool_execution_end"));
    expect(end).toMatchObject({ result: { details: { asyncDir: "/runs/1" } } });
    await agent.end();
  });

  it("reports and switches model and thinking level, refusing what it lacks", async () => {
    const iso = useIsolation();
    const agent = pi({ ...iso.env, ...fakePiEnv(iso.dir, { thinking: "low" }) }, [
      "--mode",
      "rpc",
      "--model",
      "fake/other-model",
    ]);
    agent.send({ id: "1", type: "get_state" });
    expect((await agent.until(isType("response")))[0]).toMatchObject({
      data: { model: { id: "other-model" }, thinkingLevel: "low" },
    });
    agent.send({ id: "2", type: "set_model", provider: "fake", modelId: "nope" });
    expect((await agent.until(isType("response")))[0]).toMatchObject({ success: false });
    agent.send({ id: "3", type: "set_thinking_level", level: "high" });
    const changed = await agent.until(isType("response"));
    expect(changed[0]).toEqual({ type: "thinking_level_changed", level: "high" });
    await agent.end();
  });

  it("returns its live conversation, or the stored one before it has said anything", async () => {
    const iso = useIsolation();
    const agent = pi(iso.env);
    agent.send({ id: "1", type: "get_messages" });
    const [stored] = await agent.until(isType("response"));
    expect((stored?.data as { messages: unknown[] } | undefined)?.messages).toHaveLength(5);
    agent.send({ id: "2", type: "prompt", message: "hi" });
    await agent.until(isType("extension_ui_request"));
    agent.send({ id: "3", type: "get_messages" });
    const [live] = await agent.until((f) => f.type === "response" && f.id === "3");
    expect((live?.data as { messages: unknown[] } | undefined)?.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "Hello world" }] },
    ]);
    await agent.end();
  });

  it("follows a script before its own behaviour", async () => {
    const iso = useIsolation();
    const script = {
      start: [{ emit: { type: "hello-from-script" } }],
      rules: [
        {
          match: { type: "prompt", message: { $includes: "boom" } },
          steps: [{ emit: { id: "$input.id", type: "response", success: false } }, { exit: 3 }],
        },
        { match: { type: "get_state" }, times: 1, steps: [] },
      ],
    };
    const agent = pi({ ...iso.env, ...fakePiEnv(iso.dir, { script }) });
    expect(await agent.until(isType("hello-from-script"))).toHaveLength(1);
    agent.send({ id: "a", type: "get_state" }); // swallowed once
    agent.send({ id: "b", type: "get_state" });
    expect((await agent.until(isType("response")))[0]).toMatchObject({ id: "b" });
    agent.send({ id: "c", type: "prompt", message: "go boom" });
    expect((await agent.until(isType("response")))[0]).toEqual({
      id: "c",
      type: "response",
      success: false,
    });
    expect(await agent.exited).toEqual({ code: 3, signal: null });
  });
});
