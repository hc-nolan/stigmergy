<script lang="ts">
// Every session the hub knows, as the hub describes it. The controls below branch on
// `capabilities` and never on a harness's name, so a harness this client has never heard of
// still lists, opens and takes a prompt. The new-session picker filters by the hub's `installed`
// — may a session start here — and never by name.
import type {
  HarnessInfo,
  HarnessName,
  ModelInfo,
  SessionId,
  SessionInfo,
} from "@stigmergy-dev/protocol";
import { drives } from "./controls.ts";
import type { HubClient, SpawnOptions } from "./hub.svelte.ts";
import NotifyBell from "./NotifyBell.svelte";
import { hint, showsUnread } from "./sessions.ts";
import { initialGrid } from "./terminal-grid.ts";

let {
  hub,
  sessions,
  opened,
  onopen,
  onclose,
  ondelete = () => {},
  harnesses,
  onspawn,
  onmodels,
}: {
  hub?: HubClient;
  sessions: SessionInfo[];
  opened: SessionId | undefined;
  onopen: (sessionId: SessionId) => void;
  /** Stop the session's agent; its card and transcript stay in the list. */
  onclose: (sessionId: SessionId) => void;
  /** Delete the session and its transcript for good, after the operator confirms. */
  ondelete?: (sessionId: SessionId) => void;
  harnesses: HarnessInfo[];
  onspawn: (harness: HarnessName, cwd: string, options?: SpawnOptions) => Promise<void>;
  /** The models a harness last reported, for the sheet that opens before a session exists. */
  onmodels: (harness: HarnessName) => Promise<ModelInfo[]>;
} = $props();

const installed = $derived(harnesses.filter((harness) => harness.installed));
/** What the harness the form is on says it can do: the model picker is its `models` capability's. */
const chosen = $derived(harnesses.find((item) => item.name === harness));
const offersModels = $derived(chosen !== undefined && drives(chosen.capabilities, "models"));
const offersTerminal = $derived(
  chosen !== undefined && drives(chosen.capabilities, "terminal"),
);

let showForm = $state(false);
let harness = $state<HarnessName>("");
let cwd = $state("");
let model = $state("");
let command = $state("");
let models = $state<ModelInfo[]>([]);
let busy = $state(false);
let problem = $state<string | undefined>(undefined);

/**
 * The sheet asks for a harness's models when it opens on one. A harness nothing has run yet answers
 * with nothing: the sheet then says the session will run that harness's own default, which is what
 * it would have run anyway (ADR 0037).
 */
$effect(() => {
  const wanted = harness;
  if (!showForm || wanted === "" || !offersModels) return;
  model = "";
  models = [];
  void onmodels(wanted).then(
    (items) => {
      if (harness === wanted && showForm) models = items;
    },
    () => {
      if (harness === wanted) models = [];
    },
  );
});

/** Close a session, asking first when a turn is in flight or the session is a terminal. */
function closeSession(session: SessionInfo): void {
  const terminal = drives(session.capabilities, "terminal");
  if (
    (session.busy || terminal) &&
    !window.confirm(
      terminal
        ? `Close ${session.title}? Its shell and running processes will be lost.`
        : `Close ${session.title}? The turn in progress will stop.`,
    )
  ) {
    return;
  }
  onclose(session.id);
}

/** Delete a session after confirming: this removes its transcript and raw log for good. */
function deleteSession(session: SessionInfo): void {
  const terminal = drives(session.capabilities, "terminal");
  const detail = terminal
    ? `Delete ${session.title}? This permanently removes its transcript and raw log and stops its shell and running processes.`
    : session.status !== "exited"
      ? `Delete ${session.title}? This permanently removes its transcript and raw log and stops its agent.`
      : `Delete ${session.title}? This permanently removes its transcript and raw log.`;
  if (!window.confirm(detail)) return;
  ondelete(session.id);
}

async function submit(): Promise<void> {
  if (harness === "" || cwd === "") return;
  problem = undefined;
  busy = true;
  try {
    const options: SpawnOptions = {};
    if (model !== "") options.model = model;
    if (offersTerminal) {
      if (command.trim() !== "") options.command = command.trim();
      const grid = initialGrid();
      options.cols = grid.cols;
      options.rows = grid.rows;
    }
    await onspawn(harness, cwd, options);
    showForm = false;
    cwd = "";
    model = "";
    command = "";
  } catch (caught) {
    problem = caught instanceof Error ? caught.message : String(caught);
  } finally {
    busy = false;
  }
}
</script>

<aside class="sessions" data-testid="session-list">
  <header class="head">
    <h1>Stigmergy</h1>
    {#if hub !== undefined}
      <NotifyBell {hub} />
    {/if}
    <button type="button" class="new" data-testid="new-session" onclick={() => (showForm = !showForm)}>
      New session
    </button>
  </header>

  {#if hub?.problem !== undefined && opened === undefined}
    <p class="problem list-problem" data-testid="list-problem">{hub.problem}</p>
  {/if}

  {#if showForm}
    <form
      class="form"
      data-testid="new-session-form"
      onsubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label>
        Harness
        <select
          data-testid="harness-picker"
          bind:value={harness}
          disabled={installed.length === 0}
        >
          {#if installed.length === 0}
            <option value="">No installed harnesses</option>
          {/if}
          {#each installed as item (item.name)}
            <option value={item.name}>{item.name}</option>
          {/each}
        </select>
      </label>
      <label>
        Directory
        <input
          type="text"
          data-testid="cwd-input"
          placeholder="/path/to/work"
          bind:value={cwd}
        />
      </label>
      {#if offersTerminal}
        <label>
          Command
          <input
            type="text"
            data-testid="command-input"
            placeholder="the host user's login shell"
            bind:value={command}
          />
        </label>
      {/if}
      {#if offersModels}
        {#if models.length > 0}
          <label>
            Model
            <select data-testid="spawn-model" bind:value={model}>
              <option value="">The harness's own default</option>
              {#each models as item (item.value)}
                <option value={item.value}>{item.label}</option>
              {/each}
            </select>
          </label>
        {:else}
          <p class="default" data-testid="spawn-model-default">
            No model list yet for this harness: the session starts on its own default, and the list
            appears once one has run.
          </p>
        {/if}
      {/if}
      {#if problem !== undefined}
        <p class="problem" data-testid="spawn-problem">{problem}</p>
      {/if}
      <button
        type="submit"
        data-testid="spawn-button"
        disabled={busy || harness === "" || cwd === ""}
      >
        {busy ? "Starting…" : "Spawn"}
      </button>
    </form>
  {/if}

  {#if sessions.length === 0}
    <p class="empty">The hub has no sessions yet.</p>
  {/if}
  <ul>
    {#each sessions as session (session.id)}
      <li class="card">
        <button
          type="button"
          class="row"
          class:opened={session.id === opened}
          data-testid="session-row"
          onclick={() => onopen(session.id)}
        >
          <span class="title">
            {#if showsUnread(session)}
              <span class="unread" data-testid="unread" role="img" aria-label="unread">●</span>
            {/if}
            {session.title}
          </span>
          <span class="meta">{session.host} · {session.harness}</span>
          <span class="hint">{hint(session)}</span>
        </button>
        {#if session.status !== "exited"}
          <button
            type="button"
            class="close"
            data-testid="close-session"
            aria-label="Close agent for {session.title}"
            onclick={() => closeSession(session)}
          >Close</button>
        {/if}
        <button
          type="button"
          class="delete"
          data-testid="delete-session"
          aria-label="Delete {session.title} for good"
          onclick={() => deleteSession(session)}
        >Delete</button>
      </li>
    {/each}
  </ul>
</aside>

<style>
  .unread {
    color: var(--accent);
    margin-right: 0.3rem;
  }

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
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  h1 {
    margin: 0;
    font-size: 1rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--quiet);
  }

  .new {
    font-size: 0.85rem;
    padding: 0.3rem 0.6rem;
  }

  .form {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.5rem;
    margin: 0.5rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
  }

  .form label {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    font-size: 0.8rem;
    color: var(--quiet);
  }

  .form select,
  .form input {
    font: inherit;
    font-size: 0.9rem;
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  .problem {
    margin: 0;
    font-size: 0.8rem;
    color: var(--error);
    overflow-wrap: anywhere;
  }

  .list-problem {
    padding: 0 1rem;
  }

  .default {
    margin: 0;
    font-size: 0.75rem;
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

  .card {
    display: flex;
    align-items: stretch;
    gap: 0.25rem;
    min-width: 0;
  }

  .row {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    flex: 1 1 auto;
    width: 100%;
    min-width: 0;
    text-align: left;
    font: inherit;
    color: inherit;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 0.5rem 0.65rem;
  }

  .close,
  .delete {
    flex: 0 0 auto;
    font-size: 0.75rem;
    padding: 0.3rem 0.5rem;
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
