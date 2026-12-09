<script lang="ts">
// The transcript, and the one thing it owns: where the reader is. Reaching the top asks for the
// page before the oldest event held and keeps the view on the line it was showing. Everything
// else — what to ask for, and whether there is more — belongs to the client's store.
import type { ClientCommand } from "@stigmergy-dev/protocol";
import { tick, untrack } from "svelte";
import Row from "./Row.svelte";
import type { Row as RowData } from "./rows.ts";

let {
  rows,
  older,
  onolder,
  oncommand,
}: {
  rows: RowData[];
  older: boolean;
  onolder: () => Promise<void>;
  oncommand: (command: ClientCommand) => void;
} = $props();

let scroller = $state<HTMLDivElement | undefined>(undefined);
/** Whether the view was at the bottom, so new events keep it there instead of moving it. */
let stick = true;
/** Whether a page is on its way, so a second scroll does not ask for the same one twice. */
let loading = false;

/** How close to the top counts as the top: a finger's worth, not a pixel. */
const TOP = 24;
/** How close to the bottom still follows new events. */
const BOTTOM = 32;

$effect(() => {
  // Reading the last row subscribes to the list the page derived: a new event, a message
  // replacing its deltas, or a card closing all reach here.
  const newest = rows.at(-1);
  if (newest === undefined || untrack(() => loading)) return;
  void fill();
});

/**
 * Follow the newest events, and fill the screen while there is an older page to fill it with. A
 * newest page shorter than the window has no scrollbar, and a transcript whose beginning cannot
 * be reached at all would be worse than one that read a little more than it showed.
 */
async function fill(): Promise<void> {
  loading = true;
  try {
    await tick();
    while (scroller !== undefined && older) {
      const height = scroller.scrollHeight;
      if (height > scroller.clientHeight + TOP) break;
      await onolder();
      await tick();
      // Nothing arrived and nothing grew: another round would ask for the same page again.
      if (scroller === undefined || scroller.scrollHeight === height) break;
    }
    if (stick) await scrollToBottom();
  } finally {
    loading = false;
  }
}

async function scrollToBottom(): Promise<void> {
  await tick();
  if (scroller !== undefined) scroller.scrollTop = scroller.scrollHeight;
}

async function onscroll(): Promise<void> {
  if (scroller === undefined) return;
  stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= BOTTOM;
  if (scroller.scrollTop > TOP || !older || loading) return;
  loading = true;
  const before = scroller.scrollHeight;
  await onolder();
  await tick();
  // Keep the reader on the line they were looking at: the older page pushed it down by exactly
  // the height it added.
  if (scroller !== undefined) scroller.scrollTop += scroller.scrollHeight - before;
  loading = false;
}
</script>

<div class="scroller" bind:this={scroller} {onscroll} data-testid="transcript">
  {#if !older}
    <p class="start" data-testid="transcript-start">The beginning of the transcript.</p>
  {/if}
  {#each rows as row (row.key)}
    <Row {row} {oncommand} />
  {/each}
</div>

<style>
  .scroller {
    flex: 1 1 auto;
    overflow-y: auto;
    overscroll-behavior: contain;
    min-height: 0;
    min-width: 0;
    padding: 0.75rem;
    /* The transcript is the only thing that scrolls: a page that scrolls sideways is a bug. */
    overflow-x: hidden;
  }

  .start {
    margin: 0 0 0.75rem;
    padding: 0.25rem 0;
    border-bottom: 1px dashed var(--line);
    font-size: 0.8rem;
    color: var(--quiet);
  }
</style>
