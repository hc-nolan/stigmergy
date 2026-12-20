// The grid a terminal session starts with. The spawn carries it so the first prompt or TUI draws
// once at the right size; once the pane is on screen it measures itself with xterm's own metrics
// and sends a resize if the estimate was off.

/** The monospace size the terminal pane draws at, shared by the initial estimate and xterm. */
export const TERMINAL_FONT_SIZE = 13;

/** The bounds the pty companion clamps a grid to. */
export const MIN_COLS = 20;
export const MAX_COLS = 500;
export const MIN_ROWS = 4;
export const MAX_ROWS = 300;

/** The terminal's font family, from the page's type token when it can be read. */
export function terminalFont(): string {
  if (typeof document === "undefined") return "monospace";
  const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim();
  return mono === "" ? "monospace" : mono;
}

/** A grid clamped to what a terminal can ask the host for. */
export function clampGrid(cols: number, rows: number): { cols: number; rows: number } {
  return {
    cols: Math.min(MAX_COLS, Math.max(MIN_COLS, Math.floor(cols))),
    rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.floor(rows))),
  };
}

function cellSize(): { width: number; height: number } {
  if (typeof document === "undefined" || document.body === null) return { width: 7.8, height: 17 };
  const span = document.createElement("span");
  span.textContent = "MMMMMMMMMM";
  span.style.position = "absolute";
  span.style.visibility = "hidden";
  span.style.whiteSpace = "pre";
  span.style.fontFamily = terminalFont();
  span.style.fontSize = `${TERMINAL_FONT_SIZE}px`;
  span.style.lineHeight = "1.2";
  document.body.append(span);
  const rect = span.getBoundingClientRect();
  span.remove();
  if (rect.width > 0 && rect.height > 0) return { width: rect.width / 10, height: rect.height };
  return { width: 7.8, height: 17 };
}

/**
 * The terminal pane's box at this window size, in character cells. The chrome around it is the
 * tab strip, the session header and the composer; the list and the details rail take their width
 * at the breakpoints they appear at.
 */
export function initialGrid(viewport?: { width: number; height: number; rootFontSize?: number }): {
  cols: number;
  rows: number;
} {
  const width = viewport?.width ?? (typeof window === "undefined" ? 1024 : window.innerWidth);
  const height = viewport?.height ?? (typeof window === "undefined" ? 768 : window.innerHeight);
  const rootFontSize =
    viewport?.rootFontSize ??
    (typeof document === "undefined"
      ? 16
      : Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
  let paneWidth = width;
  if (width >= 1100) paneWidth = width - 20 * rootFontSize - 17 * rootFontSize;
  else if (width >= 900) paneWidth = width - 20 * rootFontSize;
  const paneHeight = height - 36 - 56 - 76;
  const cell = cellSize();
  return clampGrid((paneWidth - 16) / cell.width, (paneHeight - 16) / cell.height);
}
