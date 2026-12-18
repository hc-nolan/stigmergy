<script lang="ts">
// One event, as the transcript shows it. Every kind has a row: the ones this build cannot
// answer say so, and none of them pretends to be a control.
import type { ClientCommand } from "@stigmergy-dev/protocol";
import { dollars, tokens } from "./format.ts";
import { imageUrl } from "./images.ts";
import Markdown from "./Markdown.svelte";
import PermissionCard from "./PermissionCard.svelte";
import QuestionCard from "./QuestionCard.svelte";
import type { Row } from "./rows.ts";

let { row, oncommand }: { row: Row; oncommand: (command: ClientCommand) => void } = $props();
</script>

{#if row.type === "message"}
  <div class="row message" class:user={row.role === "user"} data-testid="message-{row.role}">
    <p class="who">{row.role === "user" ? "You" : "Agent"}</p>
    {#if row.thinking !== undefined}
      <details class="thinking">
        <summary>Thinking</summary>
        <p>{row.thinking}</p>
      </details>
    {/if}
    <!-- An agent's answer is markdown; the operator's own words are shown exactly as typed. -->
    {#if row.role === "assistant"}
      <Markdown text={row.text} />
    {:else if row.text !== ""}
      <p class="text">{row.text}</p>
    {/if}
    {#if row.images !== undefined}
      <div class="images">
        {#each row.images as image, index (index)}
          <img
            src={imageUrl(image)}
            alt={image.name ?? `Image ${index + 1}`}
            data-testid="message-image"
          />
        {/each}
      </div>
    {/if}
  </div>
{:else if row.type === "streaming"}
  <div class="row streaming" class:quiet={row.thinking} data-testid="row-streaming">
    <p class="text">{row.text}</p>
  </div>
{:else if row.type === "tool"}
  <div class="row tool" data-testid="row-tool">
    <p class="tool-line">
      <span class="tool-name">{row.name}</span>
      <span class="badge {row.status}">{row.status}</span>
      {#if row.durationMs !== undefined}<span class="quiet">{row.durationMs} ms</span>{/if}
    </p>
    {#if row.args !== undefined}<p class="args">{row.args}</p>{/if}
    {#if row.result !== undefined && row.result !== ""}<pre class="result">{row.result}</pre>{/if}
  </div>
{:else if row.type === "permission"}
  <PermissionCard
    card={row.card}
    decision={row.decision}
    onanswer={(answer) => oncommand({ type: "permission", id: row.card.id, ...answer })}
  />
{:else if row.type === "question"}
  <QuestionCard
    card={row.card}
    closed={row.closed}
    decision={row.decision}
    refusal={row.refusal}
    onanswer={(answer) => oncommand({ type: "answer", id: row.card.id, ...answer })}
  />
{:else if row.type === "desk-prompt"}
  <!-- A dialog the host's own screen owns. The turn is stopped until someone answers it there, so
       the row says that rather than offering a control that could not work (G6, ADR 0031). -->
  <div class="row reported desk" data-testid="row-desk-prompt">
    <p class="desk-line">
      <span class="badge">on the host's screen</span>
      {#if row.closed}
        <!-- The turn ending is the only signal there is, and it does not say the dialog was
             answered: it may have been aborted, or the agent may have exited. Claiming a verdict
             this build never saw is the one thing a transcript must not do. -->
        <span class="quiet">no longer open — the turn ended.</span>
      {:else}
        <span>waiting on a dialogue this build cannot answer.</span>
      {/if}
    </p>
    {#if row.title !== undefined}<p class="desk-title">“{row.title}”</p>{/if}
    <p class="desk-why">
      {row.kind === "custom"
        ? "It is a dialog an extension raised: reported, not answerable."
        : `It is a ${row.kind} dialog the agent opened on the host: reported, not answerable.`}
      {#if row.closed}What was chosen there is not part of this record.{/if}
    </p>
  </div>
{:else if row.type === "notice"}
  <p class="row notice {row.level}" data-testid="row-notice">{row.message}</p>
{:else if row.type === "status"}
  <p class="row status" data-testid="row-status">
    {row.status}{#if row.detail !== undefined}<span class="quiet"> · {row.detail}</span>{/if}
  </p>
{:else if row.type === "raw"}
  <pre class="row raw" data-testid="row-raw">{row.text}</pre>
{:else if row.type === "usage"}
  <!-- Money here is the harness's arithmetic over the usage it reported, so it is shown as an
       estimate: a proxy between the agent and the provider can make it differ from the bill. The
       cache counts are spelled out because a `title` holding a legend never opens on a phone. The
       session's running cost is in the details rail, not on every turn. -->
  <p
    class="row footer"
    data-testid="row-usage"
    title={row.costUsd === undefined
      ? undefined
      : "Estimated from the usage the agent reported, not a bill"}
  >
    usage
    {#if row.input !== undefined}· in {tokens(row.input)}{/if}
    {#if row.output !== undefined}· out {tokens(row.output)}{/if}
    {#if row.cacheRead !== undefined || row.cacheWrite !== undefined}
      · cache
      {#if row.cacheRead !== undefined}{tokens(row.cacheRead)} read{/if}
      {#if row.cacheWrite !== undefined}· {tokens(row.cacheWrite)} written{/if}
    {/if}
    {#if row.costUsd !== undefined}· est. {dollars(row.costUsd)}{/if}
  </p>
{:else if row.type === "context"}
  <p class="row footer">context · {row.used} of {row.window} tokens</p>
{:else if row.type === "limits"}
  <p class="row footer">usage limits from {row.provider}: reported, not answerable.</p>
{/if}

<style>
  .row {
    margin: 0 0 0.5rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .message {
    padding: 0.25rem 0;
  }

  /* The operator's prompt is the one thing in the flow that is not the agent talking, so it is
     tinted and ruled with the accent to mark where a turn starts. */
  .message.user {
    padding: 0.4rem 0.6rem 0.4rem 0.75rem;
    border-left: 2px solid var(--accent);
    border-radius: 0 var(--radius) var(--radius) 0;
    background: var(--mine);
  }

  .images {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin-top: 0.4rem;
  }

  .images img {
    display: block;
    max-width: 100%;
    max-height: 16rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
  }

  .who {
    margin: 0 0 0.25rem;
    font-size: 11px;
    color: var(--quiet);
  }

  .text {
    margin: 0;
    white-space: pre-wrap;
  }

  .thinking {
    margin: 0 0 0.5rem;
    font-size: 0.85rem;
    color: var(--quiet);
  }

  .streaming .text {
    color: var(--quiet);
  }

  .streaming.quiet .text {
    font-style: italic;
  }

  .message.user .who {
    color: var(--accent);
  }

  .message.user .text {
    color: var(--bright);
    font-family: var(--sans);
    font-size: 14.5px;
    line-height: 1.6;
  }

  .tool {
    border-left: 2px solid var(--line);
    padding: 0 0 0 0.6rem;
    font-size: 0.9rem;
  }

  .tool-line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    align-items: baseline;
    margin: 0;
  }

  .tool-name {
    font-family: var(--mono);
  }

  .badge {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 0 0.35rem;
    font-size: 0.75rem;
  }

  .badge.error {
    border-color: var(--error);
    color: var(--error);
  }

  .args,
  .result {
    margin: 0.25rem 0 0;
    font-family: var(--mono);
    font-size: 0.85rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .args {
    color: var(--quiet);
  }

  .result {
    max-height: 45vh;
    overflow-y: auto;
    padding: 0.4rem 0.6rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--code);
  }

  .badge.ok {
    color: var(--ok);
  }

  .notice,
  .desk {
    border: 1px solid var(--card);
    border-radius: var(--radius);
    padding: 0.4rem 0.55rem;
  }

  .desk-line,
  .desk-title,
  .desk-why {
    margin: 0 0 0.2rem;
  }

  .desk-line {
    display: flex;
    gap: 0.4rem;
    align-items: baseline;
    flex-wrap: wrap;
  }

  .desk-title {
    color: var(--ink);
  }

  .desk-why {
    margin-bottom: 0;
  }

  .reported,
  .status,
  .footer {
    font-size: 0.85rem;
    color: var(--quiet);
  }

  .notice.warning {
    color: var(--warning);
  }

  .notice.error {
    color: var(--error);
  }

  .raw {
    font-family: var(--mono);
    font-size: 0.85rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    margin: 0 0 0.5rem;
  }

  .quiet {
    color: var(--quiet);
    font-size: 0.8rem;
  }
</style>
