import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Every colour the client paints with is a token in `src/lib/theme.css`. These tests read the
// styles of every other file and fail on a colour written out in full, so a component cannot
// drift from the palette by carrying its own hex value or named colour.

const SRC = join(import.meta.dirname, "..", "src");
const THEME = join(SRC, "lib", "theme.css");

// The CSS named colours, less `transparent` and `currentcolor`, which carry no hue of their own.
const NAMED = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan
darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen
darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey
darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite
forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink
indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral
lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen
lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta
maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red
rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue
slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
whitesmoke yellow yellowgreen`.split(/\s+/);

const COLOUR_FUNCTION = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const HEX = /#[0-9a-f]{3,8}\b/i;
const NAMED_WORD = new RegExp(`(?<![\\w-])(?:${NAMED.join("|")})(?![\\w-])`, "i");

/** Every file under `dir`, recursively. */
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

/**
 * The CSS a file carries, as declarations: a stylesheet whole, a component's `<style>` blocks, its
 * `style=` attributes, and its `style:` directives and `fill`/`stroke` attributes as one each.
 */
function styles(path: string): string {
  const source = readFileSync(path, "utf8");
  if (path.endsWith(".css")) return source;
  const blocks = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  const inline = [...source.matchAll(/\bstyle="([^"]*)"/g)].map((m) => m[1]);
  const attributes = [
    ...source.matchAll(/\b(?:style:([\w-]+)|(fill|stroke|stop-color))="([^"]*)"/g),
  ].map((m) => `${m[1] ?? m[2]}: ${m[3]};`);
  return [...blocks, ...inline, ...attributes].join("\n");
}

/** The declarations in a piece of CSS that write a colour out, ignoring comments and strings. */
function colourLiterals(css: string): string[] {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/"[^"]*"|'[^']*'/g, '""');
  // Only a declaration's value can paint, and a value may run over several lines.
  return bare.split(/[;{}]/).flatMap((declaration) => {
    const colon = declaration.indexOf(":");
    if (colon === -1) return [];
    const value = declaration.slice(colon + 1);
    const found = value.match(HEX) ?? value.match(COLOUR_FUNCTION) ?? value.match(NAMED_WORD);
    return found === null ? [] : [declaration.trim().replace(/\s+/g, " ")];
  });
}

describe("the colour tokens", () => {
  it("finds a hex value, a colour function and a named colour, and passes a token", () => {
    expect(colourLiterals("color: #fff;")).toHaveLength(1);
    expect(colourLiterals("box-shadow: 0 0 1px rgb(0 0 0 / 40%);")).toHaveLength(1);
    expect(colourLiterals("border: 1px solid White;")).toHaveLength(1);
    expect(colourLiterals("color: var(--accent);\nwhite-space: nowrap;")).toEqual([]);
    expect(colourLiterals("/* a red flag */\nbackground: transparent;")).toEqual([]);
    expect(colourLiterals("box-shadow:\n  0 0 1px\n  red;")).toHaveLength(1);
    expect(colourLiterals('font-family: "Tan Sans", serif; content: "red";')).toEqual([]);
  });

  it("writes no colour outside the token file", () => {
    const offenders = files(SRC)
      .filter((path) => path !== THEME && /\.(svelte|css|html)$/.test(path))
      .flatMap((path) =>
        colourLiterals(styles(path)).map((line) => `${relative(SRC, path)}: ${line}`),
      );
    expect(offenders).toEqual([]);
  });

  it("defines every token a component uses", () => {
    const sheets = files(SRC)
      .filter((path) => /\.(svelte|css)$/.test(path))
      .map(styles);
    // A component may set a property of its own; anything it reads must be set somewhere.
    const defined = new Set(
      sheets.flatMap((css) => [...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])),
    );
    const used = sheets.flatMap((css) => [...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    expect(used.filter((name) => !defined.has(name))).toEqual([]);
  });
});
