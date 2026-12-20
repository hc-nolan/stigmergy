<script lang="ts">
// A terminal session's view: xterm.js replaying the session's events from the first one, then
// following live. Keystrokes go to the hub as `input`; the pane's grid is sent as `resize` and the
// terminal is resized only when a `terminal-size` event says the output was drawn for it.
import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { ClientCommand, StoredEvent } from "@stigmergy-dev/protocol";
import { onMount } from "svelte";
import { clampGrid, TERMINAL_FONT_SIZE, terminalFont } from "./terminal-grid.ts";

let {
  events,
  active = true,
  disabled = false,
  catchUp = 0,
  oncommand,
}: {
  events: readonly StoredEvent[];
  /** Whether this tab is in front: a parked tab does not claim the shared grid. */
  active?: boolean;
  disabled?: boolean;
  /** Bumped when a follow catch-up finished, so an active pane can check its grid again. */
  catchUp?: number;
  oncommand: (command: ClientCommand) => void;
} = $props();

let host: HTMLDivElement | undefined = $state();
let ready = $state(false);
let term: Terminal | undefined;
let fit: FitAddon | undefined;
/** How many events have been fed into xterm, in order. */
let applied = 0;
/** The seq of the last event fed into xterm, to notice a transcript replaced by a re-read. */
let fedSeq = 0;

const notes = $derived(
  events.flatMap((event) => {
    if (event.type === "notice") {
      return [{ key: String(event.seq), kind: event.level, text: event.message }];
    }
    if (event.type === "raw") {
      return [{ key: String(event.seq), kind: "raw", text: event.text }];
    }
    return [];
  }),
);
/** The grid the server last said the output is drawn for. */
let serverCols = 0;
let serverRows = 0;
/** The last grid this pane asked for, so a ResizeObserver burst sends it once. */
let requested = "";

function cssValue(name: string): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value === "" ? undefined : value;
}

function theme(): ITheme {
  const held: ITheme = {};
  const background = cssValue("--code");
  if (background !== undefined) held.background = background;
  const foreground = cssValue("--ink");
  if (foreground !== undefined) held.foreground = foreground;
  const cursor = cssValue("--accent");
  if (cursor !== undefined) held.cursor = cursor;
  const selection = cssValue("--selection");
  if (selection !== undefined) held.selectionBackground = selection;
  return held;
}

function applyEvent(current: Terminal, event: StoredEvent): void {
  if (event.type === "terminal") {
    current.write(event.data);
  } else if (event.type === "terminal-size") {
    serverCols = event.cols;
    serverRows = event.rows;
    requested = "";
    if (current.cols !== event.cols || current.rows !== event.rows) {
      current.resize(event.cols, event.rows);
    }
  }
}

function requestResize(): void {
  if (!ready || !active || disabled || fit === undefined) return;
  const proposed = fit.proposeDimensions();
  if (proposed === undefined || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) {
    return;
  }
  const { cols, rows } = clampGrid(proposed.cols, proposed.rows);
  if (cols === serverCols && rows === serverRows) return;
  const key = `${cols}x${rows}`;
  if (key === requested) return;
  requested = key;
  oncommand({ type: "resize", cols, rows });
}

onMount(() => {
  if (host === undefined) return;
  const created = new Terminal({
    fontFamily: terminalFont(),
    fontSize: TERMINAL_FONT_SIZE,
    cursorBlink: false,
    scrollback: 5000,
    screenReaderMode: true,
    theme: theme(),
  });
  const fitAddon = new FitAddon();
  created.loadAddon(fitAddon);
  created.open(host);
  const dataSub = created.onData((data) => {
    if (!disabled) oncommand({ type: "input", text: data });
  });
  const focusOnClick = (): void => created.focus();
  host.addEventListener("click", focusOnClick);
  term = created;
  fit = fitAddon;
  ready = true;

  let observer: ResizeObserver | undefined;
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => {
      requestResize();
    });
    observer.observe(host);
  }

  return () => {
    observer?.disconnect();
    host?.removeEventListener("click", focusOnClick);
    dataSub.dispose();
    created.dispose();
    term = undefined;
    fit = undefined;
    ready = false;
  };
});

// Feed the events in seq order: the replay and the live follow are the same stream. A list that
// starts over is a fresh read of the session, so the emulator is cleared and fed from the top.
$effect(() => {
  if (!ready || term === undefined) return;
  const list = events;
  const lastFed = applied > 0 ? list[applied - 1]?.seq : undefined;
  if (applied > 0 && (applied > list.length || lastFed !== fedSeq)) {
    term.reset();
    applied = 0;
    fedSeq = 0;
  }
  while (applied < list.length) {
    const event = list[applied];
    applied += 1;
    if (event !== undefined) {
      fedSeq = event.seq;
      applyEvent(term, event);
    }
  }
});

// Opening or switching to this tab makes its pane the size the session should take, and a follow
// catch-up may have carried a terminal-size from another client that has to be answered.
$effect(() => {
  if (!active || !ready) return;
  void catchUp;
  requestResize();
});
</script>

<div class="terminal" data-testid="terminal-pane">
  {#if notes.length > 0}
    <ul class="notes" data-testid="terminal-notes">
      {#each notes as note (note.key)}
        <li class={note.kind}>{note.text}</li>
      {/each}
    </ul>
  {/if}
  <div class="pane">
    <div class="screen" class:disabled bind:this={host} data-testid="terminal"></div>
  </div>
</div>

<style>
  .terminal {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }

  .notes {
    flex: 0 0 auto;
    max-height: 30%;
    overflow-y: auto;
    margin: 0;
    padding: 0.25rem 0.5rem;
    list-style: none;
    border-bottom: 1px solid var(--line);
    font-size: 0.8rem;
    color: var(--quiet);
    overflow-wrap: anywhere;
  }

  .notes .warning,
  .notes .error {
    color: var(--warning);
  }

  .notes .raw {
    white-space: pre-wrap;
  }

  .pane {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: auto;
    padding: 0.5rem;
    background: var(--code);
  }

  .screen {
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
  }

  .screen.disabled {
    opacity: 0.85;
  }
</style>
