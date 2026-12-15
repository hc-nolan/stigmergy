<script lang="ts">
// The sessions this page keeps open, one tap apart. A chip is the session's title and its close
// button; the strip scrolls sideways so a phone can still reach the last tab.
import type { SessionId, SessionInfo } from "@stigmergy-dev/protocol";

let {
  tabs,
  opened,
  sessions,
  onopen,
  onclose,
}: {
  tabs: readonly SessionId[];
  opened: SessionId | undefined;
  sessions: readonly SessionInfo[];
  onopen: (sessionId: SessionId) => void;
  onclose: (sessionId: SessionId) => void;
} = $props();

function titleOf(sessionId: SessionId): string {
  return (
    sessions.find((held) => held.id === sessionId)?.title ??
    (sessionId.split(":")[1]?.slice(0, 8) ?? "session")
  );
}
</script>

{#if tabs.length > 0}
  <nav class="tabs" aria-label="Open sessions" data-testid="tabs">
    {#each tabs as sessionId (sessionId)}
      {@const active = sessionId === opened}
      <div class="tab" class:active>
        <button
          type="button"
          class="pick"
          aria-current={active ? "true" : undefined}
          data-testid="tab"
          onclick={() => onopen(sessionId)}
        >
          {titleOf(sessionId)}
        </button>
        <button
          type="button"
          class="close"
          aria-label={`Close ${titleOf(sessionId)}`}
          data-testid="tab-close"
          onclick={() => onclose(sessionId)}
        >
          ✕
        </button>
      </div>
    {/each}
  </nav>
{/if}

<style>
  .tabs {
    display: flex;
    flex: 0 0 auto;
    align-items: stretch;
    gap: 0.25rem;
    padding: 0.25rem 0.4rem 0;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
    overflow-x: auto;
    min-width: 0;
  }

  .tab {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    max-width: 14rem;
    border: 1px solid var(--line);
    border-bottom: none;
    border-radius: 0.5rem 0.5rem 0 0;
    background: var(--page);
  }

  .tab.active {
    background: var(--surface);
    border-color: var(--quiet);
  }

  .pick {
    font: inherit;
    font-size: 0.85rem;
    padding: 0.3rem 0.5rem;
    border: none;
    background: none;
    color: inherit;
    text-align: left;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  .close {
    font: inherit;
    font-size: 0.75rem;
    padding: 0.3rem 0.4rem;
    border: none;
    background: none;
    color: var(--quiet);
  }
</style>
