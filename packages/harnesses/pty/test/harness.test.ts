import type { ClientCommand, Inventory, SessionInfo } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { KEY_SEQUENCES, ptyHarness, scriptVersion } from "../src/index.ts";

const session = {} as SessionInfo;

/** One of every command type, so a type added to the protocol is held to the rule below. */
const EVERY_COMMAND: Record<ClientCommand["type"], ClientCommand> = {
  prompt: { type: "prompt", text: "ls" },
  steer: { type: "steer", text: "ls" },
  followUp: { type: "followUp", text: "ls" },
  queueEdit: { type: "queueEdit", id: "q", text: "ls" },
  queueRemove: { type: "queueRemove", id: "q" },
  queueSteer: { type: "queueSteer", id: "q" },
  abort: { type: "abort" },
  close: { type: "close" },
  delete: { type: "delete" },
  permission: { type: "permission", id: "p" },
  answer: { type: "answer", id: "a" },
  mode: { type: "mode", mode: "plan" },
  model: { type: "model", value: "m" },
  thinking: { type: "thinking", level: "high" },
  input: { type: "input", text: "secret" },
  key: { type: "key", key: "enter" },
  resize: { type: "resize", cols: 80, rows: 24 },
  visibility: { type: "visibility", visible: true, focused: true },
};

const inventory = (os: string, script: string | null): Inventory =>
  ({ os, harnesses: { pty: script } }) as unknown as Inventory;

describe("the pty harness", () => {
  it("sends every frame unlogged, whatever the command", () => {
    // Nothing a terminal is sent becomes an event, and any of it can be a password, so there is no
    // list of commands that are logged: a command that reaches the terminal is never in the log.
    for (const command of Object.values(EVERY_COMMAND)) {
      const frames = ptyHarness.command(command, session);
      if (!Array.isArray(frames)) continue;
      expect(frames.length, command.type).toBeGreaterThan(0);
      for (const frame of frames) expect(frame.unlogged, command.type).toBe(true);
    }
  });

  it("types a line for the composer, and Ctrl-C for stop", () => {
    expect(ptyHarness.command(EVERY_COMMAND.prompt, session)).toEqual([
      { frame: { t: "in", d: "ls\r" }, unlogged: true },
    ]);
    expect(ptyHarness.command(EVERY_COMMAND.steer, session)).toEqual([
      { frame: { t: "in", d: "ls\r" }, unlogged: true },
    ]);
    expect(ptyHarness.command(EVERY_COMMAND.abort, session)).toEqual([
      { frame: { t: "in", d: "\u0003" }, unlogged: true },
    ]);
  });

  it("sends text as it is, a named key as its sequence, and refuses a key it does not know", () => {
    expect(ptyHarness.command(EVERY_COMMAND.input, session)).toEqual([
      { frame: { t: "in", d: "secret" }, unlogged: true },
    ]);
    expect(ptyHarness.command({ type: "key", key: "up" }, session)).toEqual([
      { frame: { t: "in", d: KEY_SEQUENCES.up }, unlogged: true },
    ]);
    for (const key of ["hyper-q", "toString", "constructor", "__proto__"]) {
      expect(ptyHarness.command({ type: "key", key }, session), key).toEqual({ unsupported: true });
    }
  });

  it("refuses a line that carries an image, rather than sending it without one", () => {
    expect(
      ptyHarness.command(
        { type: "prompt", text: "ls", images: [{ mimeType: "image/png", data: "aGk=" }] },
        session,
      ),
    ).toEqual({ unsupported: true });
  });

  it("refuses what a terminal has no channel for", () => {
    for (const type of ["mode", "model", "thinking", "permission", "answer"] as const) {
      expect(ptyHarness.command(EVERY_COMMAND[type], session), type).toEqual({ unsupported: true });
    }
  });

  it("is installed on Linux with util-linux script, and nowhere else", () => {
    expect(ptyHarness.detect(inventory("linux", "script from util-linux 2.40.2"))).toEqual({
      installed: true,
      version: "2.40.2",
    });
    expect(ptyHarness.detect(inventory("linux", null))).toEqual({ installed: false });
    expect(ptyHarness.detect(inventory("darwin", "script from util-linux 2.40.2"))).toEqual({
      installed: false,
    });
    expect(scriptVersion("script: illegal option -- -")).toBeUndefined();
  });

  it("passes the command and the grid to the companion", () => {
    const sessionId = "box:00000000-0000-0000-0000-000000000000" as SessionInfo["id"];
    expect(
      ptyHarness.spawn(
        { sessionId, cwd: "/work", command: "htop", cols: 120, rows: 30 },
        {} as never,
      ),
    ).toEqual({ argv: ["--cols", "120", "--rows", "30", "--command", "htop"], cwd: "/work" });
    expect(ptyHarness.spawn({ sessionId, cwd: "/work" }, {} as never)).toEqual({
      argv: [],
      cwd: "/work",
    });
  });
});
