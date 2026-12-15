<script lang="ts">
// The one page. It holds the client, and it lays the session list and the open sessions out for a
// phone first: one pane at a time, and both panes from a desk's width up. Each open session keeps
// its own component mounted and parked, so switching is a hide and a show, not a rebuild.
import type { HarnessName, ModelInfo } from "@stigmergy-dev/protocol";
import { onMount } from "svelte";
import { HubClient } from "../lib/hub.svelte.ts";
import SessionList from "../lib/SessionList.svelte";
import SessionPane from "../lib/SessionPane.svelte";
import TabStrip from "../lib/TabStrip.svelte";

const hub = new HubClient();

// A client-only app (ADR 0008): the page opens the socket once it is in a browser, so nothing
// here is ever rendered on the hub's side.
onMount(() => {
  void hub.connect();
});

async function spawn(harness: HarnessName, cwd: string, model?: string): Promise<void> {
  const sessionId = await hub.spawn(harness, cwd, model);
  await hub.open(sessionId);
}

/** The sheet's list, which the hub answers from what that harness last reported. */
async function models(harness: HarnessName): Promise<ModelInfo[]> {
  return hub.models(harness);
}
</script>

<svelte:head>
  <title>Stigmergy</title>
</svelte:head>

<div class="app" class:open={hub.opened !== undefined}>
  {#if hub.error !== undefined}
    <p class="banner error" data-testid="connection">{hub.error}</p>
  {:else if hub.connection !== "open"}
    <p class="banner" data-testid="connection">Connecting to the hub…</p>
  {/if}

  <div class="list">
    <SessionList
      sessions={hub.sessions}
      opened={hub.opened}
      harnesses={hub.harnesses}
      onopen={(sessionId) => void hub.open(sessionId)}
      onspawn={spawn}
      onmodels={models}
    />
  </div>

  <main class="session">
    {#if hub.tabs.length === 0}
      <p class="empty">Choose a session to read.</p>
    {:else}
      <TabStrip
        tabs={hub.tabs}
        opened={hub.opened}
        sessions={hub.sessions}
        onopen={(sessionId) => void hub.open(sessionId)}
        onclose={(sessionId) => void hub.closeTab(sessionId)}
      />
      <div class="panes">
        {#each hub.tabs as id (id)}
          <div class="pane" class:parked={hub.opened !== id} inert={hub.opened !== id}>
            <SessionPane {hub} sessionId={id} />
          </div>
        {/each}
        {#if hub.opened === undefined}
          <p class="empty">Choose a session to read.</p>
        {/if}
      </div>
    {/if}
  </main>
</div>

<style>
  :global(html) {
    --page: #fbfbfa;
    --surface: #ffffff;
    --mine: #eef2ff;
    --line: #d9d9d6;
    --ink: #1a1a19;
    --quiet: #6b6b66;
    --card: #c2410c;
    --accent: #4f46e5;
    --error: #b91c1c;
    --warning: #a16207;
    --mono: ui-monospace, sfmono-regular, menlo, monospace;
    height: 100%;
  }

  @media (prefers-color-scheme: dark) {
    :global(html) {
      --page: #17171a;
      --surface: #202024;
      --mine: #262b3d;
      --line: #3a3a40;
      --ink: #ececf1;
      --quiet: #a3a3ad;
      --card: #fb923c;
      --accent: #a5b4fc;
      --error: #f87171;
      --warning: #fbbf24;
    }
  }

  :global(body) {
    margin: 0;
    height: 100%;
    background: var(--page);
    color: var(--ink);
    font-family: system-ui, sans-serif;
    font-size: 16px;
    line-height: 1.45;
  }

  :global(*) {
    box-sizing: border-box;
  }

  .app {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    /* The app is exactly one screen: the transcript scrolls, the page does not. */
    height: 100dvh;
    overflow: hidden;
  }

  .banner {
    margin: 0;
    padding: 0.5rem 1rem;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
    font-size: 0.85rem;
    color: var(--quiet);
    overflow-wrap: anywhere;
  }

  .banner.error {
    color: var(--error);
  }

  .session {
    display: flex;
    flex-direction: column;
    /* Both panes are row 2 of one column on a phone, and the two columns of a desk's width up:
       the hidden pane keeps its box, so a parked transcript keeps its scroll offset. */
    grid-column: 1;
    grid-row: 2;
    min-height: 0;
    min-width: 0;
  }

  .panes {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  .pane {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  /* A parked tab keeps its box and its scroll offset, and is out of sight and out of the tab order. */
  .pane.parked {
    position: absolute;
    inset: 0;
    visibility: hidden;
    pointer-events: none;
  }

  .list {
    display: flex;
    grid-column: 1;
    grid-row: 2;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  /* Hidden without leaving the grid: a display:none ancestor would throw away the scroll offset
     of every parked transcript on the way back to the list (ADR 0040). */
  .app:not(.open) .session {
    visibility: hidden;
    pointer-events: none;
  }

  /* One pane at a time on a phone: the list gives way to the transcript it opened. */
  .app.open .list {
    visibility: hidden;
    pointer-events: none;
  }

  .empty {
    margin: auto;
    padding: 1rem;
    color: var(--quiet);
    text-align: center;
  }

  @media (min-width: 900px) {
    .app {
      grid-template-columns: 20rem minmax(0, 1fr);
    }

    .list {
      grid-column: 1;
    }

    .session {
      grid-column: 2;
    }

    /* A desk has room for both panes, and keeps the list while a session is open. */
    .app.open .list,
    .app:not(.open) .session {
      visibility: visible;
      pointer-events: auto;
    }
  }
</style>
