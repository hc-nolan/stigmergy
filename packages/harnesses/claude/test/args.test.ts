import { describe, expect, it } from "vitest";
import { parseHostArgs } from "../src/host/main.ts";

// The argv hostd starts this process with. It is the harness's half of the contract (`spawn()`
// builds it), and a flag that is silently dropped is a session that ignores what was asked for.

describe("the companion's command line", () => {
  it("defaults the working directory to the process's own", () => {
    expect(parseHostArgs([])).toEqual({ cwd: process.cwd() });
  });

  it("takes the flags a spawn can send", () => {
    expect(
      parseHostArgs([
        "--cwd",
        "/repo",
        "--mode",
        "plan",
        "--model",
        "opus",
        "--mcp-config",
        "/state/mcp.json",
        "--resume",
        "abc",
        "--fork",
      ]),
    ).toEqual({
      cwd: "/repo",
      mode: "plan",
      model: "opus",
      mcpConfig: "/state/mcp.json",
      resume: "abc",
      fork: true,
    });
  });

  it("collects every system-prompt line, in the order they were given", () => {
    expect(
      parseHostArgs([
        "--append-system-prompt",
        "first",
        "--cwd",
        "/repo",
        "--append-system-prompt",
        "second",
      ]),
    ).toMatchObject({ appendSystemPrompt: ["first", "second"] });
  });

  it("ignores a flag it does not know, and a value that never came", () => {
    // Reported, not fatal: a hub newer than this companion sends flags this build cannot read, and
    // ending the session over one would be worse than starting it without it.
    expect(parseHostArgs(["--future-flag", "x", "--cwd"])).toEqual({ cwd: process.cwd() });
  });
});
