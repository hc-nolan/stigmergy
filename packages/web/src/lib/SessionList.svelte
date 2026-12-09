<script lang="ts">
// Every session the hub knows, as the hub describes it. The controls below branch on
// `capabilities` and never on a harness's name, so a harness this client has never heard of
// still lists, opens and takes a prompt. The new-session picker filters by what hostd reported as
// installed, never by name.
import type { HarnessInfo, HarnessName, SessionId, SessionInfo } from "@stigmergy-dev/protocol";

let {
  sessions,
  opened,
  onopen,
  harnesses,
  onspawn,
}: {
  sessions: SessionInfo[];
  opened: SessionId | undefined;
  onopen: (sessionId: SessionId) => void;
  harnesses: HarnessInfo[];
  onspawn: (harness: HarnessName, cwd: string) => Promise<void>;
} = $props();

const installed = $derived(harnesses.filter((harness) => harness.installed));

let showForm = $state(false);
let harness = $state<HarnessName>("");
let cwd = $state("");
let busy = $state(false);
let problem = $state<string | undefined>(undefined);

/** One line about what a session is doing, from what the hub says about it. */
function hint(session: SessionInfo): string {
  if (session.busy) return "working";
  if (session.waiting === true) return "waiting on you";
  // An unread session is an answer that landed while the operator was elsewhere: the desk sorts on
  // it, and opening the session is what reads it (ADR 0029).
  if (session.unread === true) return "unread";
  return session.status;
}

async function submit(): Promise<void> {
  if (harness === "" || cwd === "") return;
  problem = undefined;
  busy = true;
  try {
    await onspawn(harness, cwd);
    showForm = false;
    cwd = "";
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
    <button type="button" class="new" data-testid="new-session" onclick={() => (showForm = !showForm)}>
      New session
    </button>
  </header>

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
      <li>
        <button
          type="button"
          class="row"
          class:opened={session.id === opened}
          data-testid="session-row"
          onclick={() => onopen(session.id)}
        >
          <span class="title">
            {#if session.unread === true}
              <span class="unread" data-testid="unread" role="img" aria-label="unread">●</span>
            {/if}
            {session.title}
          </span>
          <span class="meta">{session.host} · {session.harness}</span>
          <span class="hint">{hint(session)}</span>
        </button>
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
    border-radius: 0.6rem;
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
    border-radius: 0.4rem;
    background: var(--page);
    color: inherit;
  }

  .problem {
    margin: 0;
    font-size: 0.8rem;
    color: var(--error);
    overflow-wrap: anywhere;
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
