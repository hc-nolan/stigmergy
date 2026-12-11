import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeProjectDir,
  findSkillExpansion,
  invokedSkill,
  transcriptSkillExpansion,
} from "../src/host/transcript.ts";

// Reading the CLI's transcript is the only filesystem this harness touches, so it is the only thing
// here worth poking at directly: the formats are the CLI's, not ours, and a wrong guess is silence.

describe("reading a prompt's invocation", () => {
  it("finds the command name in the CLI's replay of our own prompt", () => {
    expect(invokedSkill({ role: "user", content: "<command-name>/demo</command-name>" })).toBe(
      "demo",
    );
    expect(
      invokedSkill({
        role: "user",
        content: [{ type: "text", text: "<command-name>/with-args</command-name> now" }],
      }),
    ).toBe("with-args");
  });

  it("says nothing for an ordinary prompt, or one with no command in it", () => {
    expect(invokedSkill({ role: "user", content: "hello" })).toBeUndefined();
    expect(
      invokedSkill({ role: "user", content: [{ type: "text", text: "hello" }] }),
    ).toBeUndefined();
    expect(invokedSkill(undefined)).toBeUndefined();
  });
});

describe("the transcript's own naming", () => {
  it("slugs a working directory the way the CLI does", () => {
    expect(claudeProjectDir("/home/someone/my-project")).toBe("-home-someone-my-project");
  });

  it("finds the expansion under the parent record, and only there", () => {
    const tail = [
      JSON.stringify({ uuid: "u1", parentUuid: null, message: { role: "user", content: "hi" } }),
      JSON.stringify({
        uuid: "u2",
        parentUuid: "u1",
        isMeta: true,
        message: { role: "user", content: [{ type: "text", text: "# Demo\n\nBody." }] },
      }),
    ].join("\n");

    expect(findSkillExpansion(tail, "u1")).toBe("# Demo\n\nBody.");
    // The child is keyed by its parent, so asking for the child finds nothing, and a record that is
    // not meta is the model's own text, not an expansion.
    expect(findSkillExpansion(tail, "u2")).toBeUndefined();
  });

  it("says nothing when the child is not there, or is empty", () => {
    const tail = JSON.stringify({
      uuid: "u2",
      parentUuid: "u1",
      isMeta: true,
      message: { content: "" },
    });
    expect(findSkillExpansion(tail, "u1")).toBeUndefined();
    expect(findSkillExpansion(tail, "nobody")).toBeUndefined();
    expect(findSkillExpansion("not json", "u1")).toBeUndefined();
  });
});

describe("looking an expansion up under a deadline", () => {
  it("reads the session's file, in the directory the CLI names for that cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-projects-"));
    const cwd = "/home/someone/my-project";
    mkdirSync(join(root, claudeProjectDir(cwd)), { recursive: true });
    writeFileSync(
      join(root, claudeProjectDir(cwd), "session.jsonl"),
      `${JSON.stringify({
        uuid: "u2",
        parentUuid: "u1",
        isMeta: true,
        message: { content: [{ type: "text", text: "expanded" }] },
      })}\n`,
    );

    await expect(transcriptSkillExpansion("session", cwd, "u1", root, 50)).resolves.toBe(
      "expanded",
    );
  });

  it("gives up at the deadline rather than waiting for a file that is not coming", async () => {
    const root = mkdtempSync(join(tmpdir(), "claude-projects-"));
    const started = Date.now();

    await expect(
      transcriptSkillExpansion("missing", "/tmp/none", "u1", root, 30),
    ).resolves.toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});
