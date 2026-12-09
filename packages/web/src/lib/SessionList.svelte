<script lang="ts">
// Every session the hub knows, as the hub describes it. The controls below branch on
// `capabilities` and never on a harness's name, so a harness this client has never heard of
// still lists, opens and takes a prompt.
import type { SessionId, SessionInfo } from "@stigmergy-dev/protocol";

let {
  sessions,
  opened,
  onopen,
}: {
  sessions: SessionInfo[];
  opened: SessionId | undefined;
  onopen: (sessionId: SessionId) => void;
} = $props();

/** One line about what a session is doing, from what the hub says about it. */
function hint(session: SessionInfo): string {
  if (session.busy) return "working";
  if (session.waiting === true) return "waiting on you";
  return session.status;
}
</script>

<aside class="sessions" data-testid="session-list">
  <header class="head">
    <h1>Stigmergy</h1>
  </header>
  {#if sessions.length === 0}
    <p class="empty">The hub has no sessions yet.</p>
  {/if}
  <ul>
    {#each sessions as session (session.id)}
      <li>
        <button
          type="button"
          class="row"
          class:opened={session.id === opened}
          data-testid="session-row"
          onclick={() => onopen(session.id)}
        >
          <span class="title">{session.title}</span>
          <span class="meta">{session.host} · {session.harness}</span>
          <span class="hint">{hint(session)}</span>
        </button>
      </li>
    {/each}
  </ul>
</aside>

<style>
  .sessions {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    border-right: 1px solid var(--line);
  }

  .head {
    padding: 0.75rem 1rem 0.25rem;
  }

  h1 {
    margin: 0;
    font-size: 1rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--quiet);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .row {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    width: 100%;
    min-width: 0;
    text-align: left;
    font: inherit;
    color: inherit;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 0.6rem;
    padding: 0.5rem 0.65rem;
  }

  .row.opened {
    border-color: var(--accent);
  }

  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .meta,
  .hint,
  .empty {
    font-size: 0.8rem;
    color: var(--quiet);
  }

  .empty {
    padding: 0 1rem;
  }
</style>
