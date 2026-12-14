<script lang="ts">
// The one page. It holds the client, and it lays the session list and the open session out for a
// phone first: one pane at a time, and both panes from a desk's width up.
import type { Capability, ClientCommand, HarnessName, ModelInfo } from "@stigmergy-dev/protocol";
import { onMount } from "svelte";
import Composer from "../lib/Composer.svelte";
import { HubClient } from "../lib/hub.svelte.ts";
import Options from "../lib/Options.svelte";
import Queue from "../lib/Queue.svelte";
import { buildRows } from "../lib/rows.ts";
import SessionList from "../lib/SessionList.svelte";
import Transcript from "../lib/Transcript.svelte";

const hub = new HubClient();

// A client-only app (ADR 0008): the page opens the socket once it is in a browser, so nothing
// here is ever rendered on the hub's side.
onMount(() => {
  void hub.connect();
});

const session = $derived(hub.sessions.find((held) => held.id === hub.opened));
const transcript = $derived(hub.opened === undefined ? undefined : hub.transcript(hub.opened));
const rows = $derived(transcript === undefined ? [] : buildRows(transcript.events));
const queued = $derived(hub.opened === undefined ? [] : hub.queue(hub.opened));
/** What the agent says it offers, for the pickers: empty until it has said, which is shown. */
const options = $derived(hub.options(hub.opened));

/**
 * What a harness offers that this build has no control for. It is shown as reported, not
 * answerable — never as a control that would send a command nothing can carry out.
 */
const UNDRIVEN: readonly Capability[] = ["permissionModes"];
const undriven = $derived(
  UNDRIVEN.filter((capability) => session?.capabilities.includes(capability) === true),
);

async function command(given: ClientCommand): Promise<void> {
  const sessionId = hub.opened;
  if (sessionId === undefined) return;
  await hub.command(sessionId, given);
}

async function prompt(text: string): Promise<boolean> {
  const sessionId = hub.opened;
  if (sessionId === undefined) return false;
  return hub.command(sessionId, { type: "prompt", text });
}

async function editQueued(id: string, text: string): Promise<boolean> {
  const sessionId = hub.opened;
  if (sessionId === undefined) return false;
  return hub.queueCommand(sessionId, { type: "queueEdit", id, text });
}

async function removeQueued(id: string): Promise<boolean> {
  const sessionId = hub.opened;
  if (sessionId === undefined) return false;
  return hub.queueCommand(sessionId, { type: "queueRemove", id });
}

async function steerQueued(id: string): Promise<boolean> {
  const sessionId = hub.opened;
  if (sessionId === undefined) return false;
  return hub.queueCommand(sessionId, { type: "queueSteer", id });
}

async function steer(text: string): Promise<boolean> {
  const sessionId = hub.opened;
  if (sessionId === undefined) return false;
  return hub.command(sessionId, { type: "steer", text });
}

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
    {#if session === undefined || transcript === undefined}
      <p class="empty">Choose a session to read.</p>
    {:else}
      <header class="head">
        <button type="button" class="back" onclick={() => void hub.close()}>Sessions</button>
        <div class="about">
          <h2>{session.title}</h2>
          <p class="meta">
            {session.host} · {session.harness} ·
            <span data-testid="session-status">{session.busy ? "working" : session.status}</span>
          </p>
        </div>
        {#if session.capabilities.includes("abort")}
          <button type="button" onclick={() => void command({ type: "abort" })}>Abort</button>
        {/if}
      </header>

      <Options
        {session}
        models={options.models}
        thinkingLevels={options.thinkingLevels}
        onmodel={(value) => void command({ type: "model", value })}
        onthinking={(level) => void command({ type: "thinking", level })}
      />

      {#if undriven.length > 0}
        <p class="reported" data-testid="reported-not-answerable">
          {undriven.join(", ")}: this build has no control for these, so they are reported, not
          answerable.
        </p>
      {/if}

      {#if hub.problem !== undefined}
        <p class="problem" data-testid="problem">{hub.problem}</p>
      {/if}

      <Transcript
        {rows}
        older={transcript.older}
        onolder={() => hub.older(session.id)}
        oncommand={command}
      />
      <Queue
        items={queued}
        capabilities={session.capabilities}
        onedit={editQueued}
        onremove={removeQueued}
        onsteer={steerQueued}
      />
      <Composer
        onsend={prompt}
        onsteer={steer}
        capabilities={session.capabilities}
        busy={session.busy}
      />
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
    /* Both panes are row 2, under the banner: a phone shows one at a time and a desk shows the
       two columns side by side. Without this the session pane auto-places into the banner's row,
       where it has no fixed height and its own scroll has nothing to fill. */
    grid-row: 2;
    min-height: 0;
    min-width: 0;
  }

  .list {
    display: flex;
    grid-row: 2;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  .app:not(.open) .session {
    display: none;
  }

  /* One pane at a time on a phone: the list gives way to the transcript it opened. */
  .app.open .list {
    display: none;
  }

  .empty {
    margin: auto;
    padding: 1rem;
    color: var(--quiet);
    text-align: center;
  }

  .head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 0.75rem;
    border-bottom: 1px solid var(--line);
    min-width: 0;
  }

  .about {
    flex: 1 1 auto;
    min-width: 0;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
    overflow-wrap: anywhere;
  }

  .meta {
    margin: 0;
    font-size: 0.8rem;
    color: var(--quiet);
    overflow-wrap: anywhere;
  }

  .reported,
  .problem {
    margin: 0;
    padding: 0.4rem 0.75rem;
    font-size: 0.8rem;
    color: var(--quiet);
    border-bottom: 1px solid var(--line);
    overflow-wrap: anywhere;
  }

  .problem {
    color: var(--error);
  }

  button {
    font: inherit;
    padding: 0.35rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    background: var(--surface);
    color: inherit;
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
      display: flex;
    }

    .back {
      display: none;
    }
  }
</style>
