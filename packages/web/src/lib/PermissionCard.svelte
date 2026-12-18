<script lang="ts">
// A card the agent raised and can only answer through this client: the event IS the channel,
// so nothing gates it. The four kinds pi raises each have their own controls (ADR 0023).
import type { PermissionCardEvent } from "./rows.ts";

let {
  card,
  decision,
  onanswer,
}: {
  card: PermissionCardEvent;
  decision: string | undefined;
  onanswer: (answer: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
} = $props();

// An `input` or `editor` card is answered with the operator's text, never with the prefill we
// were handed: the field is theirs from the moment the card is on screen. The transcript keys
// this component by the card's event, so a card is mounted once and the prefill is its only
// initial value.
// svelte-ignore state_referenced_locally
let typed = $state(card.prefill ?? "");

/**
 * A settled card, in the words it offered. A harness's decision is a value (`allow`), not a
 * sentence, and two harnesses may spell the same choice differently; the card's own options are
 * the one place the label it was chosen from exists. A decision with no option — `cancelled`, an
 * abort — is shown as it arrived.
 */
function label(value: string): string {
  return card.options?.find((option) => option.value === value)?.label ?? value;
}
</script>

<div class="card" data-testid="permission-card">
  <p class="title">{card.title}</p>
  {#if card.message !== undefined}
    <p class="message">{card.message}</p>
  {/if}
  {#if decision !== undefined}
    <p class="decision" data-testid="permission-decision">Answered: {label(decision)}</p>
  {:else}
    {#if card.kind === "select"}
      <div class="controls">
        {#each card.options ?? [] as option (option.value)}
          <button type="button" onclick={() => onanswer({ value: option.value })}>
            {option.label}
          </button>
        {/each}
      </div>
    {:else if card.kind === "confirm"}
      <div class="controls">
        <button type="button" onclick={() => onanswer({ confirmed: true })}>Approve</button>
        <button type="button" onclick={() => onanswer({ confirmed: false })}>Decline</button>
      </div>
    {:else if card.kind === "input"}
      <div class="controls">
        <input
          aria-label={card.title}
          placeholder={card.placeholder ?? ""}
          bind:value={typed}
        />
        <button type="button" disabled={typed === ""} onclick={() => onanswer({ value: typed })}>
          Send
        </button>
      </div>
    {:else}
      <div class="controls">
        <textarea aria-label={card.title} rows="4" bind:value={typed}></textarea>
        <button
          type="button"
          disabled={typed === "" || typed === (card.prefill ?? "")}
          onclick={() => onanswer({ value: typed })}
        >
          Send
        </button>
      </div>
    {/if}
    <div class="controls">
      <button type="button" class="cancel" onclick={() => onanswer({ cancelled: true })}>
        Cancel
      </button>
    </div>
  {/if}
</div>

<style>
  .card {
    border: 1px solid var(--card-line);
    border-left: 2px solid var(--card);
    border-radius: var(--radius);
    background: var(--surface);
    padding: 0.6rem 0.75rem;
    margin: 0 0 0.5rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .title {
    margin: 0;
    font-weight: 600;
    color: var(--card);
  }

  .message {
    margin: 0.25rem 0 0;
    color: var(--quiet);
    font-size: 0.9rem;
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
    min-width: 0;
  }

  input,
  textarea {
    flex: 1 1 12rem;
    min-width: 0;
    font: inherit;
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  button {
    font: inherit;
    padding: 0.35rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  button:disabled {
    opacity: 0.5;
  }

  .decision {
    margin: 0.5rem 0 0;
    font-size: 0.9rem;
    color: var(--quiet);
  }
</style>
