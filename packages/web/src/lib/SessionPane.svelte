<script lang="ts">
// One open session's view. Mounted once per tab and hidden rather than destroyed when its tab is
// parked, so the transcript's scroll position, the composer's draft and any card the operator was
// halfway through survive a switch; what the transcript holds comes from the client's store, never
// from a fresh read of history (G1).
import type { ClientCommand, SessionId } from "@stigmergy-dev/protocol";
import Composer from "./Composer.svelte";
import { drives } from "./controls.ts";
import type { HubClient } from "./hub.svelte.ts";
import Options from "./Options.svelte";
import Queue from "./Queue.svelte";
import Reported from "./Reported.svelte";
import { buildRows } from "./rows.ts";
import Transcript from "./Transcript.svelte";

let { hub, sessionId }: { hub: HubClient; sessionId: SessionId } = $props();

const session = $derived(hub.sessions.find((held) => held.id === sessionId));
const transcript = $derived(hub.transcript(sessionId));
const rows = $derived(buildRows(transcript.events));
const queued = $derived(hub.queue(sessionId));
/** What the agent says it offers, for the pickers: empty until it has said, which is shown. */
const options = $derived(hub.options(sessionId));

async function command(given: ClientCommand): Promise<void> {
  await hub.command(sessionId, given);
}

async function prompt(text: string): Promise<boolean> {
  return hub.command(sessionId, { type: "prompt", text });
}

async function steer(text: string): Promise<boolean> {
  return hub.command(sessionId, { type: "steer", text });
}

async function editQueued(id: string, text: string): Promise<boolean> {
  return hub.queueCommand(sessionId, { type: "queueEdit", id, text });
}

async function removeQueued(id: string): Promise<boolean> {
  return hub.queueCommand(sessionId, { type: "queueRemove", id });
}

async function steerQueued(id: string): Promise<boolean> {
  return hub.queueCommand(sessionId, { type: "queueSteer", id });
}
</script>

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
    {#if drives(session.capabilities, "abort")}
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

  <Reported capabilities={session.capabilities} />

  {#if hub.problem !== undefined}
    <p class="problem" data-testid="problem">{hub.problem}</p>
  {/if}

  <Transcript
    {rows}
    older={transcript.older}
    onolder={() => hub.older(sessionId)}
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
    border-radius: 0.5rem;
    background: var(--surface);
    color: inherit;
  }

  @media (min-width: 900px) {
    .back {
      display: none;
    }
  }
</style>
