<script lang="ts">
// The one control every session has: a prompt. `ok` means the hub took it, not that the agent
// replied (ADR 0010) — the answer arrives in the transcript, which is the only place to look.
let {
  onsend,
  disabled = false,
  busy = false,
}: { onsend: (text: string) => Promise<boolean>; disabled?: boolean; busy?: boolean } = $props();

// While a turn is in flight the hub holds what is typed until it ends (ADR 0029), so the box says
// so rather than looking like it dropped the words.
const hint = $derived(busy ? "Message the agent — it waits for this turn to end" : "Message the agent");

let text = $state("");
let sending = $state(false);

async function send(): Promise<void> {
  const prompt = text.trim();
  if (prompt === "" || sending) return;
  sending = true;
  // Kept on a refusal, so the operator's words are not lost to a hub that said no.
  if (await onsend(prompt)) text = "";
  sending = false;
}

function submit(event: SubmitEvent): void {
  event.preventDefault();
  void send();
}

function onkeydown(event: KeyboardEvent): void {
  // Enter sends, Shift+Enter is a new line: the composer is a message box, not a document.
  if (event.key !== "Enter" || event.shiftKey) return;
  event.preventDefault();
  void send();
}
</script>

<form class="composer" onsubmit={submit}>
  <textarea
    aria-label="Message the agent"
    data-testid="composer"
    placeholder={hint}
    rows="2"
    bind:value={text}
    {onkeydown}
  ></textarea>
  <button type="submit" data-testid="send" disabled={disabled || sending || text.trim() === ""}>
    Send
  </button>
</form>

<style>
  .composer {
    display: flex;
    gap: 0.5rem;
    align-items: flex-end;
    padding: 0.5rem;
    border-top: 1px solid var(--line);
    min-width: 0;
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
