<script lang="ts">
// One session's view. Each tab renders its own copy and hides it when another tab is in front, so
// scroll position, composer text and open cards are still there when you switch back.
import type { SessionId } from "@stigmergy-dev/protocol";
import Composer from "./Composer.svelte";
import { drives } from "./controls.ts";
import type { HubClient } from "./hub.svelte.ts";
import Inspector from "./Inspector.svelte";
import Options from "./Options.svelte";
import Queue from "./Queue.svelte";
import Reported from "./Reported.svelte";
import { buildRows, latestContext } from "./rows.ts";
import { sessionCommands } from "./session-commands.ts";
import TerminalPane from "./TerminalPane.svelte";
import Transcript from "./Transcript.svelte";

let {
  hub,
  sessionId,
  active = true,
}: { hub: HubClient; sessionId: SessionId; active?: boolean } = $props();

const session = $derived(hub.sessions.find((held) => held.id === sessionId));
const transcript = $derived(hub.transcript(sessionId));
const queued = $derived(hub.queue(sessionId));
// What the agent says it offers; empty until it has answered.
const options = $derived(hub.options(sessionId));
// A terminal session draws its bytes in xterm.js instead of folding them into chat rows.
const isTerminal = $derived(session !== undefined && drives(session.capabilities, "terminal"));
const ended = $derived(session?.status === "exited" || session?.status === "error");
// A terminal transcript grows without bound and has no chat rows to fold on every chunk.
const rows = $derived(isTerminal ? [] : buildRows(transcript.events));
const context = $derived(latestContext(rows));

const commands = $derived(sessionCommands(hub, sessionId));

// Below the rail's width the details are a sheet over the transcript, opened from the header.
let details = $state(false);
</script>

<svelte:window
  onkeydown={(event) => {
    if (details && event.key === "Escape") details = false;
  }}
/>

{#if session !== undefined}
  <header class="head">
    <button type="button" class="back" onclick={() => void hub.park()}>Sessions</button>
    <div class="about">
      <h2>{session.title}</h2>
      <p class="meta">
        {session.host} · {session.harness} ·
        <span data-testid="session-status">{session.busy ? "working" : session.status}</span>
      </p>
    </div>
    <button
      type="button"
      class="details"
      data-testid="inspector-toggle"
      aria-expanded={details}
      aria-controls="details-{sessionId}"
      onclick={() => (details = !details)}>Details</button
    >
    {#if drives(session.capabilities, "abort")}
      <button type="button" onclick={() => void commands.command({ type: "abort" })}>Abort</button>
    {/if}
  </header>

  <div class="body">
    <div class="main">
      <Options
        {session}
        models={options.models}
        thinkingLevels={options.thinkingLevels}
        onmodel={(value) => void commands.command({ type: "model", value })}
        onthinking={(level) => void commands.command({ type: "thinking", level })}
      />

      <Reported capabilities={session.capabilities} />

      {#if hub.problem !== undefined}
        <p class="problem" data-testid="problem">{hub.problem}</p>
      {/if}

      {#if isTerminal}
        <TerminalPane
          events={transcript.events}
          {active}
          disabled={ended}
          catchUp={hub.followCount(sessionId)}
          oncommand={commands.command}
        />
      {:else}
        <Transcript
          {rows}
          older={transcript.older}
          onolder={() => hub.older(sessionId)}
          oncommand={commands.command}
        />
      {/if}
      <Queue
        items={queued}
        capabilities={session.capabilities}
        onedit={commands.editQueued}
        onremove={commands.removeQueued}
        onsteer={commands.steerQueued}
      />
      <Composer
        onsend={commands.prompt}
        onsteer={commands.steer}
        capabilities={session.capabilities}
        commands={options.commands}
        busy={session.busy}
        terminal={isTerminal}
        disabled={isTerminal && ended}
      />
    </div>

    {#if details}
      <button
        type="button"
        class="backdrop"
        aria-label="Close details"
        tabindex="-1"
        onclick={() => (details = false)}
      ></button>
    {/if}
    <aside
      id="details-{sessionId}"
      class="rail"
      class:open={details}
    >
      <div class="sheet-head">
        <h3>Details</h3>
        <button type="button" onclick={() => (details = false)}>Close</button>
      </div>
      <Inspector {session} {queued} {context} />
    </aside>
  </div>
{:else}
  <!-- A tab whose session the hub does not list still has to let the phone back out. -->
  <header class="head">
    <button type="button" class="back" onclick={() => void hub.park()}>Sessions</button>
    <div class="about">
      <h2>Session not listed</h2>
      <p class="meta">The hub is not listing this session.</p>
    </div>
  </header>
{/if}

<style>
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

  .problem {
    margin: 0;
    padding: 0.4rem 0.75rem;
    font-size: 0.8rem;
    color: var(--error);
    border-bottom: 1px solid var(--line);
    overflow-wrap: anywhere;
  }

  button {
    font: inherit;
    padding: 0.35rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: inherit;
  }

  .body {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  .main {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
  }

  /* A phone's sheet: pinned to the bottom of the screen over the transcript, closed by default. */
  .rail {
    display: none;
  }

  .rail.open {
    display: flex;
    flex-direction: column;
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 20;
    max-height: 75dvh;
    overflow-y: auto;
    background: var(--surface);
    border-top: 1px solid var(--line);
    border-radius: var(--radius) var(--radius) 0 0;
    box-shadow: 0 -0.5rem 1.5rem var(--shadow);
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 19;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: var(--scrim);
  }

  .sheet-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.6rem 0.75rem 0;
  }

  h3 {
    margin: 0;
    font-size: 0.9rem;
  }

  @media (min-width: 900px) {
    .back {
      display: none;
    }
  }

  /* Wide enough for a column of its own: the details sit beside the transcript, always open. */
  @media (min-width: 1100px) {
    .details,
    .backdrop,
    .sheet-head {
      display: none;
    }

    .rail,
    .rail.open {
      display: flex;
      flex-direction: column;
      position: static;
      flex: 0 0 17rem;
      max-height: none;
      overflow-y: auto;
      border-top: 0;
      border-left: 1px solid var(--line);
      border-radius: 0;
      box-shadow: none;
      background: transparent;
    }
  }
</style>
