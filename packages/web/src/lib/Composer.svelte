<script lang="ts">
// The one control every session has: a prompt. `ok` means the hub took it, not that the agent
// replied (ADR 0010) — the answer arrives in the transcript, which is the only place to look.
import type { Capability, CommandInfo } from "@stigmergy-dev/protocol";
import { drives } from "./controls.ts";

let {
  onsend,
  onsteer,
  capabilities = [],
  commands = [],
  disabled = false,
  busy = false,
}: {
  onsend: (text: string) => Promise<boolean>;
  onsteer: (text: string) => Promise<boolean>;
  capabilities?: readonly Capability[];
  /** The slash commands the agent listed. Offered only when the harness declares slashCommands. */
  commands?: readonly CommandInfo[];
  disabled?: boolean;
  busy?: boolean;
} = $props();

/** Prefixes the menu's ids: a pane is kept mounted per open session, so each composer has its own. */
const uid = $props.id();

/** How many commands the menu shows at once; typing narrows the rest. */
const MENU_SIZE = 8;

// While a turn is in flight the hub holds what is typed until it ends (ADR 0029), so the box says
// so rather than looking like it dropped the words; the second button interrupts instead. The
// interrupt needs a turn to interrupt and the harness's `steer`, and controls.ts is the only thing
// that decides which capabilities this build has a control for.
const canSteer = $derived(busy && drives(capabilities, "steer"));
const submitLabel = $derived(busy ? "Queue" : "Send");
const hint = $derived(busy ? "Message the agent — it waits for this turn to end" : "Message the agent");

let text = $state("");
let sending = $state(false);
let box: HTMLTextAreaElement | undefined = $state();

// The menu opens while the box holds a slash and one word, and lists the agent's commands whose
// name contains that word, the ones starting with it first. A chosen command goes into the box as
// `/name ` and is sent as ordinary text, which both agents expand themselves.
const offered = $derived(drives(capabilities, "slashCommands") ? commands : []);
const typed = $derived(/^\/(\S*)$/.exec(text)?.[1]?.toLowerCase());
const matches = $derived.by(() => {
  if (typed === undefined) return [];
  const query = typed;
  const hits = offered.filter((command) => command.name.toLowerCase().includes(query));
  const first = hits.filter((command) => command.name.toLowerCase().startsWith(query));
  const rest = hits.filter((command) => !command.name.toLowerCase().startsWith(query));
  return [...first, ...rest].slice(0, MENU_SIZE);
});
/** The text the operator closed the menu on with Escape; typing anything else opens it again. */
let dismissed = $state<string | undefined>();
/** The highlighted row, and the word it was moved to under: a different word starts at the top. */
let moved = $state({ query: "", index: 0 });
const menuOpen = $derived(matches.length > 0 && dismissed !== text);
const highlighted = $derived(
  moved.query === typed ? Math.min(moved.index, matches.length - 1) : 0,
);

function choose(command: CommandInfo): void {
  text = `/${command.name} `;
  box?.focus();
}

/** Keys that belong to the menu while it is open. Returns whether the key was used. */
function menuKey(event: KeyboardEvent): boolean {
  if (!menuOpen) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    moved = { query: typed ?? "", index: (highlighted + step + matches.length) % matches.length };
    return true;
  }
  const enter = event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey;
  if (event.key === "Tab" || enter) {
    const command = matches[highlighted];
    if (command === undefined) return false;
    // A command typed out in full is sent by Enter, as any other text is; Tab still completes it.
    if (enter && command.name.toLowerCase() === typed) return false;
    event.preventDefault();
    choose(command);
    return true;
  }
  if (event.key === "Escape") {
    // Stops here, so a sheet that also closes on Escape stays open behind the menu.
    event.preventDefault();
    event.stopPropagation();
    dismissed = text;
    return true;
  }
  return false;
}

async function send(): Promise<void> {
  const prompt = text.trim();
  if (prompt === "" || sending) return;
  sending = true;
  // Kept on a refusal, so the operator's words are not lost to a hub that said no.
  if (await onsend(prompt)) text = "";
  sending = false;
}

/** The same words, sent now: the turn in flight is interrupted and this goes in after it. */
async function steer(): Promise<void> {
  const prompt = text.trim();
  if (prompt === "" || sending || !canSteer) return;
  sending = true;
  if (await onsteer(prompt)) text = "";
  sending = false;
}

function submit(event: SubmitEvent): void {
  event.preventDefault();
  void send();
}

function onkeydown(event: KeyboardEvent): void {
  // Enter sends, Shift+Enter is a new line: the composer is a message box, not a document. The
  // interrupt is the platform's own modifier, so a keyboard has it without a pointer (ADR 0029).
  if (menuKey(event)) return;
  if (event.key !== "Enter") return;
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault();
    void steer();
    return;
  }
  if (event.shiftKey) return;
  event.preventDefault();
  void send();
}
</script>

<form class="composer" onsubmit={submit}>
  {#if menuOpen}
    <div class="commands" id="{uid}-commands" role="listbox" aria-label="Commands" data-testid="commands">
      <!-- Unkeyed: two sources can name a command the same, a skill and a prompt template. -->
      {#each matches as command, index}
        <div
          id="{uid}-command-{index}"
          role="option"
          aria-selected={index === highlighted}
          tabindex="-1"
          data-testid="command"
          onmousedown={(event) => {
            // Keeps the focus in the box, so the caret is where the arguments go.
            event.preventDefault();
            choose(command);
          }}
        >
          <span class="name">/{command.name}</span>
          {#if command.argumentHint !== undefined}<span class="hint">{command.argumentHint}</span>{/if}
          {#if command.description !== undefined}<span class="description">{command.description}</span>{/if}
          {#if command.source !== undefined}<span class="source">{command.source}</span>{/if}
        </div>
      {/each}
    </div>
  {/if}
  <textarea
    aria-label="Message the agent"
    aria-autocomplete={offered.length > 0 ? "list" : undefined}
    aria-controls={menuOpen ? `${uid}-commands` : undefined}
    aria-activedescendant={menuOpen ? `${uid}-command-${highlighted}` : undefined}
    data-testid="composer"
    placeholder={hint}
    rows="2"
    bind:this={box}
    bind:value={text}
    {onkeydown}
  ></textarea>
  <button type="submit" data-testid="send" disabled={disabled || sending || text.trim() === ""}>
    {submitLabel}
  </button>
  {#if canSteer}
    <button
      type="button"
      data-testid="composer-steer"
      title="Interrupt this turn and send now"
      disabled={disabled || sending || text.trim() === ""}
      onclick={() => void steer()}
    >
      Send now
    </button>
  {/if}
</form>

<style>
  .composer {
    display: flex;
    gap: 0.5rem;
    align-items: flex-end;
    padding: 0.5rem;
    border-top: 1px solid var(--line);
    min-width: 0;
    position: relative;
  }

  .commands {
    position: absolute;
    bottom: 100%;
    left: 0.5rem;
    right: 0.5rem;
    max-height: 40vh;
    overflow-y: auto;
    margin: 0 0 0.25rem;
    padding: 0.25rem;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    background: var(--page);
    z-index: 1;
  }

  [role="option"] {
    display: flex;
    gap: 0.5rem;
    align-items: baseline;
    padding: 0.3rem 0.5rem;
    border-radius: 0.35rem;
    cursor: pointer;
    min-width: 0;
  }

  [role="option"][aria-selected="true"] {
    background: var(--line);
  }

  .name {
    font-family: ui-monospace, monospace;
    white-space: nowrap;
  }

  .hint,
  .source {
    opacity: 0.6;
    white-space: nowrap;
  }

  .description {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  textarea {
    flex: 1 1 auto;
    min-width: 0;
    resize: none;
    font: inherit;
    padding: 0.45rem 0.6rem;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    background: var(--page);
    color: inherit;
  }

  button {
    font: inherit;
    padding: 0.45rem 0.8rem;
    border: 1px solid var(--line);
    border-radius: 0.5rem;
    background: var(--page);
    color: inherit;
  }

  button:disabled {
    opacity: 0.5;
  }
</style>
