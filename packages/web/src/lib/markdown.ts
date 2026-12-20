// The markdown reader: markdown-it parses, and this file maps its tokens onto the small tree that
// `Markdown.svelte` renders. Agent output never reaches `{@html}`, and a link is only a link when
// `safeHref` accepts its scheme.

import type { Token } from "markdown-it";
import MarkdownIt from "markdown-it";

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

const md = new MarkdownIt({ html: false, linkify: true });

/** The only hrefs a rendered link may carry. Anything else stays text. */
export function safeHref(raw: string | number | null | undefined): string | undefined {
  const value = String(raw ?? "").trim();
  if (/^https?:\/\//i.test(value) || /^mailto:/i.test(value)) return value;
  return undefined;
}

/** The index of the token closing the group opened at `open`. */
function matchingClose(tokens: readonly Token[], open: number): number {
  const start = tokens[open]?.type ?? "";
  const close = start.replace(/_open$/, "_close");
  let depth = 0;
  for (let i = open + 1; i < tokens.length; i += 1) {
    const type = tokens[i]?.type ?? "";
    if (type === start) depth += 1;
    else if (type === close) {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return tokens.length;
}

function inlineOf(tokens: readonly Token[]): Inline[] {
  const nodes: Inline[] = [];
  const pushText = (value: string): void => {
    if (value === "") return;
    const last = nodes[nodes.length - 1];
    if (last?.t === "text") last.text += value;
    else nodes.push({ t: "text", text: value });
  };

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined) break;
    switch (token.type) {
      case "text":
        pushText(token.content);
        i += 1;
        break;
      case "code_inline":
        nodes.push({ t: "code", text: token.content });
        i += 1;
        break;
      case "softbreak":
      case "hardbreak":
        pushText(" ");
        i += 1;
        break;
      case "strong_open":
      case "em_open":
      case "s_open": {
        const close = matchingClose(tokens, i);
        const children = inlineOf(tokens.slice(i + 1, close));
        if (token.type === "strong_open") nodes.push({ t: "strong", children });
        else if (token.type === "em_open") nodes.push({ t: "em", children });
        else nodes.push({ t: "del", children });
        i = close + 1;
        break;
      }
      case "link_open": {
        const close = matchingClose(tokens, i);
        const children = inlineOf(tokens.slice(i + 1, close));
        const href = safeHref(token.attrGet("href"));
        if (href === undefined) {
          for (const child of children) {
            if (child.t === "text") pushText(child.text);
            else nodes.push(child);
          }
        } else {
          nodes.push({ t: "link", href, children });
        }
        i = close + 1;
        break;
      }
      case "image": {
        // The tree has no image node; an image markdown shows its alt text.
        const alt = inlineOf(token.children ?? []);
        if (alt.length === 0) pushText(token.content);
        for (const node of alt) {
          if (node.t === "text") pushText(node.text);
          else nodes.push(node);
        }
        i += 1;
        break;
      }
      default:
        i += 1;
    }
  }
  return nodes;
}

function blocksOf(tokens: readonly Token[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined) break;
    switch (token.type) {
      case "fence":
      case "code_block": {
        const info = token.info.trim();
        blocks.push({
          type: "code",
          lang: info === "" ? "" : (info.split(/\s+/)[0] ?? ""),
          text: token.content.replace(/\n$/, ""),
        });
        i += 1;
        break;
      }
      case "heading_open": {
        const inline = tokens[i + 1];
        blocks.push({
          type: "h",
          level: Number(token.tag.replace(/^h/, "")),
          inlines: inline?.type === "inline" ? inlineOf(inline.children ?? []) : [],
        });
        i = matchingClose(tokens, i) + 1;
        break;
      }
      case "hr":
        blocks.push({ type: "hr" });
        i += 1;
        break;
      case "blockquote_open": {
        const close = matchingClose(tokens, i);
        blocks.push({ type: "quote", blocks: blocksOf(tokens.slice(i + 1, close)) });
        i = close + 1;
        break;
      }
      case "bullet_list_open":
      case "ordered_list_open": {
        const close = matchingClose(tokens, i);
        const items: Inline[][] = [];
        for (let j = i + 1; j < close; j += 1) {
          const item = tokens[j];
          if (item?.type !== "list_item_open") continue;
          const itemClose = matchingClose(tokens, j);
          // An item is one inline run in the tree, so nested content is flattened into it.
          const parts: Inline[] = [];
          for (let k = j + 1; k < itemClose; k += 1) {
            const inner = tokens[k];
            if (inner?.type === "inline") {
              if (parts.length > 0) parts.push({ t: "text", text: " " });
              parts.push(...inlineOf(inner.children ?? []));
            } else if (inner?.type === "fence" || inner?.type === "code_block") {
              if (parts.length > 0) parts.push({ t: "text", text: " " });
              parts.push({ t: "code", text: inner.content.replace(/\n$/, "") });
            }
          }
          items.push(parts);
          j = itemClose;
        }
        blocks.push({ type: token.type === "ordered_list_open" ? "ol" : "ul", items });
        i = close + 1;
        break;
      }
      case "table_open": {
        const close = matchingClose(tokens, i);
        const head: Inline[][] = [];
        const rows: Inline[][][] = [];
        let inHead = false;
        for (let j = i + 1; j < close; j += 1) {
          const row = tokens[j];
          if (row?.type === "thead_open") inHead = true;
          else if (row?.type === "thead_close") inHead = false;
          else if (row?.type === "tr_open") {
            const rowClose = matchingClose(tokens, j);
            const cells: Inline[][] = [];
            for (let k = j + 1; k < rowClose; k += 1) {
              const cell = tokens[k];
              if (cell?.type !== "th_open" && cell?.type !== "td_open") continue;
              const inline = tokens[k + 1];
              cells.push(inline?.type === "inline" ? inlineOf(inline.children ?? []) : []);
              k = matchingClose(tokens, k);
            }
            if (inHead) head.push(...cells);
            else rows.push(cells);
            j = rowClose;
          }
        }
        blocks.push({ type: "table", head, rows });
        i = close + 1;
        break;
      }
      case "paragraph_open": {
        const inline = tokens[i + 1];
        const close = matchingClose(tokens, i);
        blocks.push({
          type: "p",
          inlines: inline?.type === "inline" ? inlineOf(inline.children ?? []) : [],
        });
        i = close + 1;
        break;
      }
      default:
        i += 1;
    }
  }
  return blocks;
}

/** The inline nodes of one line, or of a run of lines joined into a paragraph. */
export function parseInline(text: string): Inline[] {
  const tokens = md.parseInline(String(text ?? ""), {});
  const inline = tokens.find((token) => token.type === "inline");
  return inlineOf(inline?.children ?? []);
}

/** The blocks of a whole message. */
export function parse(text: string): Block[] {
  return blocksOf(md.parse(String(text ?? ""), {}));
}
