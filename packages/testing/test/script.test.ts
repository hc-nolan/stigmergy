import { describe, expect, it } from "vitest";
import { matches, substitute } from "../src/index.ts";

describe("script matching", () => {
  it("matches a subset of keys, deeply", () => {
    const frame = { type: "prompt", id: "1", message: { role: "user", text: "hi there" } };
    expect(matches({ type: "prompt" }, frame)).toBe(true);
    expect(matches({ message: { role: "user" } }, frame)).toBe(true);
    expect(matches({ type: "abort" }, frame)).toBe(false);
    expect(matches({ missing: "x" }, frame)).toBe(false);
  });

  it("matches part of a string with $includes", () => {
    expect(matches({ text: { $includes: "the" } }, { text: "hi there" })).toBe(true);
    expect(matches({ text: { $includes: "bye" } }, { text: "hi there" })).toBe(false);
    expect(matches({ text: { $includes: "1" } }, { text: 1 })).toBe(false);
  });

  it("matches arrays element by element and of the same length", () => {
    expect(matches({ a: [1, { b: 2 }] }, { a: [1, { b: 2, c: 3 }] })).toBe(true);
    expect(matches({ a: [1] }, { a: [1, 2] })).toBe(false);
  });
});

describe("script substitution", () => {
  it("replaces $input paths with the input's values, keeping their type", () => {
    const input = { id: 7, message: { content: ["a", "b"] } };
    expect(
      substitute({ id: "$input.id", first: "$input.message.content.1", keep: "$other" }, input),
    ).toEqual({ id: 7, first: "b", keep: "$other" });
    expect(substitute(["$input.nope"], input)).toEqual([undefined]);
  });
});
