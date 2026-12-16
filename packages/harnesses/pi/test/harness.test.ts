import type { ClientCommand, Inventory, SessionInfo, SpawnContext } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { piArgv, piHarness } from "../src/index.ts";

// The hub's half of the harness slot: what pi's argv is, how a command becomes a frame, and what
// this build refuses to pretend it can do. No process runs here; the round trip through the relay
// and the translator is in `fake-pi.test.ts`.

const inventory = (pi: string | null): Inventory => ({
  os: "linux",
  arch: "x64",
  hostdHash: "sha384-test",
  protocolVersion: 1,
  harnesses: { pi },
  tools: { node: "v26.0.0" },
  roots: ["/work"],
});

const context: SpawnContext = {
  inventory: inventory("0.4.2"),
  memory: { text: "" },
};

const session: SessionInfo = {
  id: "box:8f0a3d5e-0000-4000-8000-000000000000",
  host: "box",
  harness: "pi",
  capabilities: [...piHarness.capabilities],
  cwd: "/work",
  title: "a session",
  createdAt: 1_000,
  status: "running",
  busy: false,
};

/** The one frame a command becomes, asserting it is not a refusal. */
function frameOf(command: ClientCommand): unknown {
  const frames = piHarness.command(command, session);
  if (!Array.isArray(frames)) throw new Error(`pi has no frame for ${command.type}`);
  expect(frames).toHaveLength(1);
  return frames[0]?.frame;
}

describe("pi's harness", () => {
  it("reports the version hostd probed, and that it is missing when the probe found nothing", () => {
    expect(piHarness.detect(inventory("0.4.2"))).toEqual({ installed: true, version: "0.4.2" });
    expect(piHarness.detect(inventory(null))).toEqual({ installed: false });
    expect(piHarness.probe).toEqual(["pi", "--version"]);
    expect(piHarness.name).toBe("pi");
  });

  it("spawns `pi --mode rpc --no-session`, with the model when one was asked for", () => {
    expect(piHarness.spawn({ sessionId: session.id, cwd: "/work" }, context)).toEqual({
      argv: piArgv(),
      cwd: "/work",
    });
    expect(
      piHarness.spawn({ sessionId: session.id, cwd: "/work", model: "fake/other-model" }, context),
    ).toEqual({
      argv: [...piArgv(), "--model", "fake/other-model"],
      cwd: "/work",
    });
  });

  it("refuses to start with something it cannot carry, instead of silently dropping it", () => {
    // Reported, not answerable: pi claims resume/fork/permissionModes, but this build has no argv
    // for them, and spawning a fresh session on a resume request would lose what was asked for.
    expect(() =>
      piHarness.spawn({ sessionId: session.id, cwd: "/work", resume: "stored" }, context),
    ).toThrow(/resume/);
    expect(() =>
      piHarness.spawn({ sessionId: session.id, cwd: "/work", fork: true }, context),
    ).toThrow(/fork/);
    expect(() =>
      piHarness.spawn({ sessionId: session.id, cwd: "/work", mode: "plan" }, context),
    ).toThrow(/mode/);
  });

  it("carries a prompt, a steer and a follow-up as the frames the translator reads back", () => {
    expect(frameOf({ type: "prompt", text: "Hello world" })).toEqual({
      type: "prompt",
      message: "Hello world",
    });
    expect(
      frameOf({ type: "prompt", text: "", images: [{ data: "AAAA", mimeType: "image/png" }] }),
    ).toEqual({
      type: "prompt",
      message: "",
      // pi reads an image without `type: "image"` as nothing at all.
      images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    });
    expect(frameOf({ type: "steer", text: "instead" })).toEqual({
      type: "steer",
      message: "instead",
    });
    expect(frameOf({ type: "followUp", text: "then this" })).toEqual({
      type: "follow_up",
      message: "then this",
    });
  });

  it("carries a card's verdict in each of the shapes the translator decides from", () => {
    expect(frameOf({ type: "permission", id: "ui1", value: "Allow" })).toEqual({
      type: "extension_ui_response",
      id: "ui1",
      value: "Allow",
    });
    expect(frameOf({ type: "permission", id: "ui1", confirmed: false })).toEqual({
      type: "extension_ui_response",
      id: "ui1",
      confirmed: false,
    });
    expect(frameOf({ type: "permission", id: "ui1", cancelled: true })).toEqual({
      type: "extension_ui_response",
      id: "ui1",
      cancelled: true,
    });
  });

  it("carries an abort and a mode switch", () => {
    expect(frameOf({ type: "abort" })).toEqual({ type: "abort" });
    expect(frameOf({ type: "mode", mode: "plan" })).toEqual({
      type: "set_permission_mode",
      mode: "plan",
    });
  });

  it("reports what it has no frame for instead of inventing one", () => {
    // A questionnaire channel, a terminal's input, the hub's own queue: none of them is pi's.
    expect(piHarness.command({ type: "answer", id: "q1" }, session)).toEqual({ unsupported: true });
    expect(piHarness.command({ type: "input", text: "y" }, session)).toEqual({ unsupported: true });
    expect(piHarness.command({ type: "key", key: "Enter" }, session)).toEqual({
      unsupported: true,
    });
    expect(piHarness.command({ type: "resize", cols: 80, rows: 24 }, session)).toEqual({
      unsupported: true,
    });
    expect(
      piHarness.command({ type: "visibility", visible: true, focused: true }, session),
    ).toEqual({ unsupported: true });
    expect(piHarness.command({ type: "queueRemove", id: "q1" }, session)).toEqual({
      unsupported: true,
    });
  });

  it("injects a standing memory instruction that names no tool this build lacks", () => {
    const prompt = piHarness.memoryPrompt(context);
    expect(prompt.text).toContain("search");
    expect(prompt.text).not.toMatch(
      /sessions_search|procedure_record|finding_record|memory_feedback/,
    );
  });
});

describe("pi's model and thinking controls", () => {
  it("splits a model value into the provider and id pi's frame wants", () => {
    expect(frameOf({ type: "model", value: "fake/other-model" })).toEqual({
      type: "set_model",
      id: "model",
      provider: "fake",
      modelId: "other-model",
    });
  });

  it("passes a model with no provider through, for the agent to refuse in its own words", () => {
    expect(frameOf({ type: "model", value: "other-model" })).toEqual({
      type: "set_model",
      id: "model",
      modelId: "other-model",
    });
  });

  it("sends a thinking level as rpc state, not argv", () => {
    expect(frameOf({ type: "thinking", level: "low" })).toEqual({
      type: "set_thinking_level",
      id: "thinking",
      level: "low",
    });
  });

  it("asks four questions when the hub has no list: models, levels, commands, what it is on", () => {
    // `get_state` is how a session that was already running reports the model and level it is
    // really on — the header reads that, never what a spawn asked for (ADR 0037).
    expect(piHarness.discover?.(session)).toEqual([
      { frame: { type: "get_available_models", id: "models" } },
      { frame: { type: "get_available_thinking_levels", id: "levels" } },
      { frame: { type: "get_commands", id: "commands" } },
      { frame: { type: "get_state", id: "state" } },
    ]);
  });
});
