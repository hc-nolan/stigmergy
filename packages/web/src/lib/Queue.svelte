<script lang="ts">
// What the operator typed while the agent was busy (ADR 0029). The hub holds it — not the agent —
// so it can be edited or dropped until it goes. Send-now interrupts the turn, so it is offered only
// where the harness declares `steer`; everything else here is the hub's own state and needs nothing.
import type { Capability, QueuedMessage } from "@stigmergy-dev/protocol";
import { imageLabel, queueActions, queueLabel } from "./queue.ts";

let {
  items,
  capabilities,
  onedit,
  onremove,
  onsteer,
}: {
  items: QueuedMessage[];
  capabilities: readonly Capability[];
  onedit: (id: string, text: string) => Promise<boolean>;
  onremove: (id: string) => Promise<boolean>;
  onsteer: (id: string) => Promise<boolean>;
} = $props();

// The rule is in `queue.ts`, so the page and a test read the same one (G9).
const actions = $derived(queueActions(capabilities));
const label = $derived(queueLabel(items.length));

let editing = $state<string | undefined>(undefined);
let draft = $state("");

function startEdit(item: QueuedMessage): void {
  editing = item.id;
  draft = item.text;
}

async function save(item: QueuedMessage): Promise<void> {
  const text = draft.trim();
  if (text === "" || text === item.text) {
    editing = undefined;
    return;
  }
  if (await onedit(item.id, text)) editing = undefined;
}
</script>

{#if items.length > 0}
  <section class="queue" data-testid="queue" aria-label="Waiting for this turn to end">
    <p class="label">{label}</p>
    <ol>
      {#each items as item (item.id)}
        <li data-testid="queue-item" data-queue-text={item.text}>
          {#if editing === item.id}
            <form
              class="edit"
              onsubmit={(event) => {
                event.preventDefault();
                void save(item);
              }}
            >
              <input
                type="text"
                aria-label="Edit the waiting message"
                data-testid="queue-edit-input"
                bind:value={draft}
              />
              <button type="submit" data-testid="queue-save">Save</button>
              <button type="button" onclick={() => (editing = undefined)}>Cancel</button>
            </form>
          {:else}
            <p class="text">
              {item.text}
              {#if imageLabel(item) !== undefined}
                <span class="images">{imageLabel(item)}</span>
              {/if}
            </p>
            <div class="actions">
              {#if actions.steer}
                <!-- Offered without a client-side image check: the hub refuses a steer that carries
                     one and says so in the problem line, which is where every other "cannot" lands. -->
                <button
                  type="button"
                  data-testid="queue-send-now"
                  onclick={() => void onsteer(item.id)}
                >
                  Send now
                </button>
              {/if}
              <button
                type="button"
                data-testid="queue-edit"
                onclick={() => startEdit(item)}
              >
                Edit
              </button>
              <button
                type="button"
                data-testid="queue-remove"
                onclick={() => void onremove(item.id)}
              >
                Drop
              </button>
            </div>
          {/if}
        </li>
      {/each}
    </ol>
  </section>
{/if}

<style>
  .queue {
    border-top: 1px solid var(--line);
    padding: 0.4rem 0.75rem;
    background: var(--surface);
    max-height: 30dvh;
    overflow-y: auto;
  }

  .label {
    margin: 0 0 0.3rem;
    font-size: 0.75rem;
    color: var(--quiet);
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  li {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    min-width: 0;
  }

  .text {
    flex: 1 1 auto;
    min-width: 0;
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 0.9rem;
  }

  .images {
    margin-left: 0.4rem;
    color: var(--quiet);
    font-size: 0.75rem;
  }

  .actions,
  .edit {
    display: flex;
    gap: 0.3rem;
    flex: 0 0 auto;
  }

  .edit {
    flex: 1 1 auto;
  }

  .edit input {
    flex: 1 1 auto;
    min-width: 0;
    font: inherit;
    font-size: 0.9rem;
    padding: 0.25rem 0.4rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  button {
    font: inherit;
    font-size: 0.8rem;
    padding: 0.2rem 0.45rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
    white-space: nowrap;
  }
</style>
