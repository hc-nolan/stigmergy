<script lang="ts">
// What the agent says it is running, and the two switches this build can offer for it.
//
// The rules here are the capability list and the agent's own answers, never a harness's name (G9):
// a harness that claims `models` gets a model control when it has listed something, and a harness
// that lists nothing gets the row's model as a fact instead — a control that cannot produce a list
// would be a menu that opens on nothing (ADR 0037). The same for `thinkingLevels`, which are per
// model, so a model change empties them until the agent answers again.
import type { ModelInfo, SessionInfo } from "@stigmergy-dev/protocol";
import { drives } from "./controls.ts";

let {
  session,
  models,
  thinkingLevels,
  onmodel,
  onthinking,
}: {
  session: SessionInfo;
  models: ModelInfo[];
  thinkingLevels: string[];
  onmodel: (value: string) => void;
  onthinking: (level: string) => void;
} = $props();

const offersModels = $derived(drives(session.capabilities, "models"));
const offersLevels = $derived(drives(session.capabilities, "thinkingLevels"));

/**
 * The entry the session is on. A harness may offer an alias and report the wire id behind
 * it, so `resolvedModel` counts as a match; nothing matching is a real state, and the select says
 * what the agent reported rather than pretending an entry is current.
 */
function currentOf(entries: readonly ModelInfo[], reported: string | undefined): string | undefined {
  if (reported === undefined) return undefined;
  const match = entries.find(
    (entry) => entry.value === reported || entry.resolvedModel === reported,
  );
  return match?.value;
}

const currentModel = $derived(currentOf(models, session.model));
const currentLevel = $derived(
  session.thinkingLevel !== undefined && thinkingLevels.includes(session.thinkingLevel)
    ? session.thinkingLevel
    : undefined,
);

function chosen(event: Event, hand: (value: string) => void): void {
  const value = (event.currentTarget as HTMLSelectElement).value;
  if (value !== "") hand(value);
}
</script>

{#if offersModels || offersLevels}
  <div class="options" data-testid="session-options">
    {#if offersModels}
      {#if models.length > 0}
        <label class="option">
          <span class="name">Model</span>
          <select
            data-testid="model-picker"
            value={currentModel ?? ""}
            onchange={(event) => chosen(event, onmodel)}
          >
            {#if currentModel === undefined}
              <option value="" disabled>
                {session.model ?? "not reported"}
              </option>
            {/if}
            {#each models as model (model.value)}
              <option value={model.value}>{model.label}</option>
            {/each}
          </select>
        </label>
      {:else}
        <span class="fact" data-testid="model-reported">
          model <code>{session.model ?? "not reported yet"}</code>
        </span>
      {/if}
    {/if}

    {#if offersLevels}
      {#if thinkingLevels.length > 0}
        <label class="option">
          <span class="name">Thinking</span>
          <select
            data-testid="thinking-picker"
            value={currentLevel ?? ""}
            onchange={(event) => chosen(event, onthinking)}
          >
            {#if currentLevel === undefined}
              <option value="" disabled>
                {session.thinkingLevel ?? "not reported"}
              </option>
            {/if}
            {#each thinkingLevels as level (level)}
              <option value={level}>{level}</option>
            {/each}
          </select>
        </label>
      {:else}
        <span class="fact" data-testid="thinking-reported">
          thinking <code>{session.thinkingLevel ?? "not reported yet"}</code>
        </span>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .options {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
    font-size: 0.8rem;
    color: var(--quiet);
  }

  .option {
    display: flex;
    align-items: center;
    gap: 0.3rem;
  }

  .option select {
    font: inherit;
    font-size: 0.8rem;
    padding: 0.15rem 0.3rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
    max-width: 14rem;
  }

  .fact code {
    font-family: var(--mono);
    font-size: 0.75rem;
  }
</style>
