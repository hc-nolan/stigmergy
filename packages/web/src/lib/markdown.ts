// A small, deliberately boring markdown reader, ported from v0.1's `public/markdown.js`.
//
// `parse` is pure and is what the tests hold; `Markdown.svelte` turns the tree into Svelte markup
// with `{@const}`/text nodes only. Agent output never reaches `{@html}`, so the only thing that can
// be "executed" here is text — and a link is only a link when it is http(s) or mailto.
//
// Deliberately not a CommonMark implementation: enough to make an agent's answer readable — fences,
// headings, lists, quotes, tables, inline code, emphasis, links — and nothing that needs a parser
// library to be safe.

/** One node of inline content. */
export type Inline =
  | { t: "text"; text: string }
  | { t: "code"; text: string }
  | { t: "strong"; children: Inline[] }
  | { t: "em"; children: Inline[] }
  | { t: "del"; children: Inline[] }
  | { t: "link"; href: string; children: Inline[] };

/** One block of a document. */
export type Block =
  | { type: "code"; lang: string; text: string }
  | { type: "h"; level: number; inlines: Inline[] }
  | { type: "hr" }
  | { type: "quote"; blocks: Block[] }
  | { type: "table"; head: Inline[][]; rows: Inline[][][] }
  | { type: "ul" | "ol"; items: Inline[][] }
  | { type: "p"; inlines: Inline[] };

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s*(#{1,6})\s+(.*\S)\s*$/;
const HR = /^\s*([-*_])\s*(?:\1\s*){2,}$/;
const QUOTE = /^\s*>\s?(.*)$/;
const BULLET = /^\s*([-*+])\s+(.*\S)\s*$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*\S)\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/**
 * The inline patterns, in the order they win. Source only: every `parseInline` builds its own
 * `/g` regex, because a shared one has its `lastIndex` reset by the recursive call and loops
 * forever.
 */
const INLINE_SOURCE = [
  "(`[^`\\n]+`)", // code
  "(\\*\\*[^\\n]+?\\*\\*)", // strong
  "(__[^\\n]+?__)", // strong, underscored
  "(~~[^\\n]+?~~)", // strikethrough
  "(\\*[^*\\n]+?\\*)", // emphasis
  "(?<![\\w*])_[^_\\n]+?_(?![\\w*])", // emphasis, but not inside snake_case
  "(\\[[^\\]\\n]*\\]\\([^)\\s]*\\))", // link
  "(https?://[^\\s<>()]+[\\w/#])", // bare url
].join("|");

/** The only hrefs a rendered link may carry. Anything else stays text. */
export function safeHref(raw: string | undefined): string | undefined {
  const value = String(raw ?? "").trim();
  if (/^https?:\/\//i.test(value) || /^mailto:/i.test(value)) return value;
  return undefined;
}

/** The inline nodes of one line, or of a run of lines joined into a paragraph. */
export function parseInline(text: string): Inline[] {
  const nodes: Inline[] = [];
  let last = 0;
  const re = new RegExp(INLINE_SOURCE, "g");
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    const raw = match[0] ?? "";
    if (raw.length === 0) {
      // A zero-length match would spin forever; skip the character.
      re.lastIndex += 1;
      continue;
    }
    if (match.index > last) nodes.push({ t: "text", text: text.slice(last, match.index) });
    if (raw.startsWith("`")) {
      nodes.push({ t: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") || raw.startsWith("__")) {
      nodes.push({ t: "strong", children: parseInline(raw.slice(2, -2)) });
    } else if (raw.startsWith("~~")) {
      nodes.push({ t: "del", children: parseInline(raw.slice(2, -2)) });
    } else if (raw.startsWith("*") || raw.startsWith("_")) {
      nodes.push({ t: "em", children: parseInline(raw.slice(1, -1)) });
    } else if (raw.startsWith("[")) {
      const link = /^\[([^\]]*)\]\(([^)]*)\)$/.exec(raw);
      const href = link === null ? undefined : safeHref(link[2]);
      if (link !== null && href !== undefined) {
        nodes.push({ t: "link", href, children: parseInline(link[1] ?? "") });
      } else {
        nodes.push({ t: "text", text: link === null ? raw : (link[1] ?? "") });
      }
    } else {
      const href = safeHref(raw);
      if (href === undefined) nodes.push({ t: "text", text: raw });
      else nodes.push({ t: "link", href, children: [{ t: "text", text: raw }] });
    }
    last = match.index + raw.length;
  }
  if (last < text.length) nodes.push({ t: "text", text: text.slice(last) });
  return nodes;
}

function splitRow(line: string): Inline[][] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  return body.split("|").map((cell) => parseInline(cell.trim()));
}

function startsBlock(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    HR.test(line) ||
    QUOTE.test(line) ||
    BULLET.test(line) ||
    NUMBERED.test(line)
  );
}

/** The blocks of a whole message. `depth` caps nested quotes so a run of `>`s cannot recurse. */
export function parse(text: string, depth = 0): Block[] {
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n");
  const blocks: Block[] = [];
  // `noUncheckedIndexedAccess` is on, and a line past the end is the end of the document.
  const at = (i: number): string => lines[i] ?? "";
  let index = 0;

  while (index < lines.length) {
    const line = at(index);
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = (fence[1] ?? "`")[0];
      const closing = new RegExp(`^\\s*${marker}{3,}\\s*$`);
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !closing.test(at(index))) {
        body.push(at(index));
        index += 1;
      }
      index += 1;
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({
        type: "h",
        level: (heading[1] ?? "#").length,
        inlines: parseInline(heading[2] ?? ""),
      });
      index += 1;
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (index < lines.length && QUOTE.test(at(index))) {
        body.push(QUOTE.exec(at(index))?.[1] ?? "");
        index += 1;
      }
      blocks.push(
        depth >= 6
          ? { type: "p", inlines: parseInline(body.join(" ")) }
          : { type: "quote", blocks: parse(body.join("\n"), depth + 1) },
      );
      continue;
    }

    if (line.includes("|") && index + 1 < lines.length && TABLE_SEP.test(at(index + 1))) {
      const head = splitRow(line);
      index += 2;
      const rows: Inline[][][] = [];
      while (index < lines.length && at(index).includes("|") && at(index).trim().length > 0) {
        rows.push(splitRow(at(index)));
        index += 1;
      }
      blocks.push({ type: "table", head, rows });
      continue;
    }

    const bullet = BULLET.exec(line);
    const numbered = bullet === null ? NUMBERED.exec(line) : null;
    if (bullet !== null || numbered !== null) {
      const ordered = bullet === null;
      const items: Inline[][] = [];
      while (index < lines.length) {
        const next = ordered ? NUMBERED.exec(at(index)) : BULLET.exec(at(index));
        if (next === null) break;
        let body = (ordered ? next[1] : next[2]) ?? "";
        index += 1;
        // A wrapped line belongs to the item it follows.
        while (index < lines.length && at(index).trim().length > 0 && !startsBlock(at(index))) {
          body += ` ${at(index).trim()}`;
          index += 1;
        }
        items.push(parseInline(body));
      }
      blocks.push({ type: ordered ? "ol" : "ul", items });
      continue;
    }

    const body: string[] = [];
    while (index < lines.length && at(index).trim().length > 0 && !startsBlock(at(index))) {
      body.push(at(index).trim());
      index += 1;
    }
    if (body.length === 0) {
      // A line that only looks like a block start but matched nothing.
      body.push(line.trim());
      index += 1;
    }
    blocks.push({ type: "p", inlines: parseInline(body.join(" ")) });
  }

  return blocks;
}
