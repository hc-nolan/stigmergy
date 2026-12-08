import { describe, expect, it } from "vitest";
import { scanRepo, scanText } from "./denylist.mjs";

// This file is exempt from the scan (`EXEMPT` in denylist.mjs): it has to write down the very
// strings the rules look for, and the people in them are made up.

const rules = (file, text) => scanText(file, text).map((hit) => hit.rule);

describe("scanText", () => {
  it("finds a home directory", () => {
    expect(scanText("notes.md", "a path: /home/ada/src/app\n")).toEqual([
      { file: "notes.md", line: 1, rule: "home directory" },
    ]);
  });

  it("finds one in a Windows path", () => {
    expect(rules("a.md", "C:\\Users\\ada\\AppData\\Roaming\n")).toEqual(["home directory"]);
  });

  it("counts lines, not occurrences", () => {
    expect(rules("a.md", "one\ntwo\n/home/bo /home/bo\n")).toEqual(["home directory"]);
    expect(scanText("a.md", "one\ntwo\n/home/bo\n")[0].line).toBe(3);
  });

  it("allows the placeholder users that examples need", () => {
    expect(scanText("a.md", "/home/user/app  /Users/runner/work  /home/example\n")).toEqual([]);
  });

  it("finds the personal handle but not the repository owner", () => {
    expect(rules("a.md", "see hnolan.ca\n")).toEqual(["personal handle"]);
    expect(
      scanText("a.md", "hc-nolan/stigmergy, 72193737+hc-nolan@users.noreply.github.com\n"),
    ).toEqual([]);
  });

  it("finds a private mailbox and leaves a noreply address alone", () => {
    expect(rules("a.md", "write to someone@gmail.com\n")).toEqual(["private mailbox"]);
    expect(scanText("a.md", "someone@users.noreply.github.com\n")).toEqual([]);
  });

  it("finds a personal checkout directory in any case, with either separator", () => {
    expect(rules("a.md", "cd ~/Repos/Mine/apps\n")).toEqual(["personal checkout directory"]);
    expect(rules("a.md", "cd C:\\repos\\mine\\apps\n")).toEqual(["personal checkout directory"]);
  });

  it("says nothing about an ordinary file", () => {
    expect(scanText("a.md", "pnpm install --frozen-lockfile && pnpm check\n")).toEqual([]);
  });
});

describe("this repository", () => {
  it("has no personal references in its tracked files", () => {
    expect(scanRepo()).toEqual({ found: [], tooLarge: [] });
  });
});
