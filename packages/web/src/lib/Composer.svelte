<script lang="ts">
// The one control every session has: a prompt. `ok` means the hub took it, not that the agent
// replied (ADR 0010) — the answer arrives in the transcript, which is the only place to look.
import type { Capability, CommandInfo, ImageAttachment } from "@stigmergy-dev/protocol";
import { drives } from "./controls.ts";
import { attachment, imageUrl, pastedImages } from "./images.ts";

let {
  onsend,
  onsteer,
  capabilities = [],
  commands = [],
  disabled = false,
  busy = false,
  terminal = false,
}: {
  onsend: (text: string, images: ImageAttachment[]) => Promise<boolean>;
  onsteer: (text: string) => Promise<boolean>;
  capabilities?: readonly Capability[];
  /** The slash commands the agent listed. Offered only when the harness declares slashCommands. */
  commands?: readonly CommandInfo[];
  disabled?: boolean;
  busy?: boolean;
  /** A terminal session takes a line, which is sent with a return at the end. */
  terminal?: boolean;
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
const canAttach = $derived(drives(capabilities, "images"));
const submitLabel = $derived(busy ? "Queue" : "Send");
const hint = $derived(
  busy
    ? "Message the agent — it waits for this turn to end"
    : terminal
      ? "Send a line to the terminal"
      : "Message the agent",
);

let text = $state("");
let images = $state<ImageAttachment[]>([]);
let sending = $state(false);
let box: HTMLTextAreaElement | undefined = $state();
// Pastes still being read. Sending waits for them, so a picture pasted just before Enter goes with
// the words rather than turning up in the next message.
let reading = $state(0);

const empty = $derived(text.trim() === "" && images.length === 0);
// A steer carries words only, so a message with an image in it waits for the turn instead.
const steerable = $derived(text.trim() !== "" && images.length === 0);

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
  if (disabled || empty || sending || reading > 0) return;
  sending = true;
  const sent = images;
  // Kept on a refusal, so the operator's words and pictures are not lost to a hub that said no.
  // On success only what was sent is cleared: a picture pasted meanwhile stays for the next one.
  if (await onsend(text.trim(), $state.snapshot(sent))) {
    text = "";
    images = images.filter((image) => !sent.includes(image));
  }
  sending = false;
}

/** The same words, sent now: the turn in flight is interrupted and this goes in after it. */
async function steer(): Promise<void> {
  if (disabled || !steerable || sending || !canSteer) return;
  sending = true;
  if (await onsteer(text.trim())) text = "";
  sending = false;
}

/** Pasted text goes in the box as usual; a pasted image is attached to the message instead. */
async function onpaste(event: ClipboardEvent): Promise<void> {
  if (!canAttach) return;
  const files = pastedImages(event.clipboardData);
  if (files.length === 0) return;
  event.preventDefault();
  reading += 1;
  try {
    const read = await Promise.all(files.map(attachment));
    images = [...images, ...read];
  } finally {
    reading -= 1;
  }
}

function detach(index: number): void {
  images = images.filter((_, held) => held !== index);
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
  {#if images.length > 0}
    <ul class="attached" data-testid="composer-images">
      {#each images as image, index (index)}
        <li>
          <img src={imageUrl(image)} alt={image.name ?? `Pasted image ${index + 1}`} />
          <button
            type="button"
            class="detach"
            aria-label="Remove image {index + 1}"
            onclick={() => detach(index)}>×</button
          >
        </li>
      {/each}
    </ul>
  {/if}
  <div class="row">
  <textarea
    aria-label={terminal ? "Send a line to the terminal" : "Message the agent"}
    aria-autocomplete={offered.length > 0 ? "list" : undefined}
    aria-controls={menuOpen ? `${uid}-commands` : undefined}
    aria-activedescendant={menuOpen ? `${uid}-command-${highlighted}` : undefined}
    data-testid="composer"
    placeholder={hint}
    rows="2"
    bind:this={box}
    bind:value={text}
    {onkeydown}
    {onpaste}
  ></textarea>
  <button type="submit" data-testid="send" disabled={disabled || sending || reading > 0 || empty}>
    {submitLabel}
  </button>
  {#if canSteer}
    <button
      type="button"
      data-testid="composer-steer"
      title={images.length > 0
        ? "Send now carries words only; a message with an image waits for the turn"
        : "Interrupt this turn and send now"}
      disabled={disabled || sending || !steerable}
      onclick={() => void steer()}
    >
      Send now
    </button>
  {/if}
  </div>
</form>

<style>
  .composer {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.5rem;
    border-top: 1px solid var(--line);
    min-width: 0;
    position: relative;
  }

  .row {
    display: flex;
    gap: 0.5rem;
    align-items: flex-end;
    min-width: 0;
  }

  .attached {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .attached li {
    position: relative;
  }

  .attached img {
    display: block;
    height: 4rem;
    max-width: 8rem;
    object-fit: cover;
    border: 1px solid var(--line);
    border-radius: var(--radius);
  }

  .detach {
    position: absolute;
    top: -0.4rem;
    right: -0.4rem;
    padding: 0 0.4rem;
    border-radius: 999px;
    line-height: 1.4;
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
    border-radius: var(--radius);
    background: var(--page);
    z-index: 1;
  }

  [role="option"] {
    display: flex;
    gap: 0.5rem;
    align-items: baseline;
    padding: 0.3rem 0.5rem;
    border-radius: var(--radius);
    cursor: pointer;
    min-width: 0;
  }

  [role="option"][aria-selected="true"] {
    background: var(--line);
  }

  .name {
    font-family: var(--mono);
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
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  button {
    font: inherit;
    padding: 0.45rem 0.8rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  button[type="submit"] {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
  }

  button[type="submit"]:disabled {
    border-color: var(--line);
    background: var(--raised);
    color: var(--quiet);
  }

  button:disabled {
    opacity: 0.5;
  }
</style>
