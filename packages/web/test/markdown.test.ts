import { describe, expect, it } from "vitest";
import { type Inline, parse, parseInline, safeHref } from "../src/lib/markdown.ts";

// The markdown reader an agent's answer goes through (ported from v0.1). The point of the tests is
// that nothing here can become markup it did not mean: links are filtered, code is text, and the
// awkward cases a real message contains — fences, tables, snake_case — parse instead of scrambling.

/** The text of an inline run, ignoring what wrapped it, for a compact assertion. */
function text(nodes: readonly Inline[]): string {
  return nodes
    .map((node) => (node.t === "text" || node.t === "code" ? node.text : text(node.children)))
    .join("");
}

describe("inline", () => {
  it("reads code, strong, emphasis, strikethrough", () => {
    expect(parseInline("a `b` **c** *d* ~~e~~")).toEqual([
      { t: "text", text: "a " },
      { t: "code", text: "b" },
      { t: "text", text: " " },
      { t: "strong", children: [{ t: "text", text: "c" }] },
      { t: "text", text: " " },
      { t: "em", children: [{ t: "text", text: "d" }] },
      { t: "text", text: " " },
      { t: "del", children: [{ t: "text", text: "e" }] },
    ]);
  });

  it("leaves snake_case alone", () => {
    // The v0.1 reader had a lookbehind for exactly this: `some_name_here` is an identifier, not an
    // emphasised phrase, and mangling it would corrupt the code an agent is explaining.
    const nodes = parseInline("call some_name_here now");
    expect(nodes).toEqual([{ t: "text", text: "call some_name_here now" }]);
  });

  it("makes a link only out of an href it would follow", () => {
    expect(parseInline("[docs](https://example.com/x)")[0]).toMatchObject({
      t: "link",
      href: "https://example.com/x",
    });
    // Anything else stays text: a `javascript:` href is not a link this client will render.
    expect(parseInline("[click](javascript:alert(1))")[0]).toEqual({ t: "text", text: "click" });
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("mailto:someone@example.com")).toBe("mailto:someone@example.com");
    expect(safeHref(" /relative ")).toBeUndefined();
  });

  it("links a bare url", () => {
    expect(parseInline("see https://example.com/a for more")[1]).toMatchObject({
      t: "link",
      href: "https://example.com/a",
    });
  });
});

describe("blocks", () => {
  it("keeps a fence verbatim, whatever is in it", () => {
    const blocks = parse("before\n\n```ts\nconst a = { b: 1 };\n\n# not a heading\n```\n");
    expect(blocks[1]).toEqual({
      type: "code",
      lang: "ts",
      text: "const a = { b: 1 };\n\n# not a heading",
    });
  });

  it("reads a table with its separator", () => {
    const blocks = parse("| a | b |\n| --- | --- |\n| 1 | 2 |\n");
    expect(blocks[0]).toMatchObject({ type: "table" });
    const table = blocks[0] as Extract<(typeof blocks)[number], { type: "table" }>;
    expect(table.head.map(text)).toEqual(["a", "b"]);
    expect(table.rows.map((row) => row.map(text))).toEqual([["1", "2"]]);
  });

  it("reads lists, wrapped lines and quotes", () => {
    expect(parse("- one\n  continues\n- two\n")).toEqual([
      {
        type: "ul",
        items: [[{ t: "text", text: "one continues" }], [{ t: "text", text: "two" }]],
      },
    ]);
    expect(parse("1. first\n2. second\n")).toMatchObject([{ type: "ol" }]);
    const quote = parse("> quoted\n");
    expect(quote[0]).toMatchObject({ type: "quote" });
  });

  it("does not recurse forever on a wall of angle brackets", () => {
    // Six levels of quote are read; past that the rest is a paragraph, so a message cannot reach
    // the stack limit by being silly.
    const deep = `${">".repeat(40)} deep`;
    expect(() => parse(deep)).not.toThrow();
    expect(JSON.stringify(parse(deep))).toContain("deep");
  });

  it("joins a paragraph's wrapped lines and keeps it plain", () => {
    expect(parse("one two\nthree four\n")).toEqual([
      { type: "p", inlines: [{ t: "text", text: "one two three four" }] },
    ]);
  });
});
