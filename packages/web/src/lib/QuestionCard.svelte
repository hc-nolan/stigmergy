<script lang="ts">
// A questionnaire the agent raised: every question on one card, one answer each, sent once
// (ADR 0030). The event is the only channel, and the card closes when the harness settles it —
// not when the tap lands, because the answer is a frame into the agent and it can be refused.
import type { QuestionAnswer } from "@stigmergy-dev/protocol";
import Markdown from "./Markdown.svelte";
import {
  canSubmit,
  emptyPick,
  type QuestionPick,
  questionAnswers,
  settledQuestionText,
  toggleOption,
  typeAnswer,
  unanswered,
} from "./question.ts";
import type { QuestionCardEvent } from "./rows.ts";

let {
  card,
  closed,
  decision,
  refusal,
  onanswer,
}: {
  card: QuestionCardEvent;
  closed: boolean;
  decision: string | undefined;
  refusal: string | undefined;
  onanswer: (answer: { answers?: QuestionAnswer[]; cancel?: boolean }) => void;
} = $props();

// The picks are this card's own state, and they survive the row being rebuilt because the
// transcript keys a row by its event: the card is mounted once. A replayed `question` for the same
// event must not wipe what the operator already tapped in.
// svelte-ignore state_referenced_locally
let picks = $state<QuestionPick[]>(card.questions.map(() => emptyPick()));

/** One question's picks. The card made one per question when it was mounted. */
function picked(index: number): QuestionPick {
  return picks[index] ?? emptyPick();
}

/** The typed answer of one question. Words replace the rows that were picked, not sit beside them. */
function setText(index: number, text: string): void {
  picks[index] = typeAnswer(text);
}

const ready = $derived(canSubmit(card.questions, picks));
const missing = $derived(unanswered(card.questions, picks));
</script>

<div class="card" data-testid="question-card">
  <p class="title">
    {card.questions.length === 1 ? "The agent asks" : `The agent asks (${card.questions.length} questions)`}
  </p>

  {#if closed}
    <!-- The log's only word is the harness's decision. Which options were picked travelled in the
         command, and a reader that reloaded never saw them, so the card does not invent them. -->
    <p class="settled" data-testid="question-decision">{settledQuestionText(decision)}</p>
  {:else}
    {#each card.questions as question, index (index)}
      {@const pick = picked(index)}
      <div class="question" data-testid="question" data-question={index}>
        {#if question.header !== undefined}
          <p class="tag">{question.header}</p>
        {/if}
        <div class="text"><Markdown text={question.question} /></div>
        {#if question.multiSelect === true}
          <p class="hint">Choose all that apply.</p>
        {/if}

        <div class="options">
          {#each question.options as option, optionIndex (optionIndex)}
            {@const on = pick.choices.includes(optionIndex)}
            <button
              type="button"
              class="option"
              aria-pressed={on}
              data-testid="question-option"
              onclick={() => (picks[index] = toggleOption(question, pick, optionIndex))}
            >
              <span class="mark" aria-hidden="true">{on ? "✓" : ""}</span>
              <span class="body">
                <span class="label">{option.label}</span>
                {#if option.description !== undefined}
                  <span class="desc">{option.description}</span>
                {/if}
                {#if option.preview !== undefined || option.hasPreview === true}
                  <!-- A preview needs a sandboxed frame of its own, which is the next change. Said
                       rather than silently dropped (G13). -->
                  <span class="desc">This option has a preview this build cannot draw yet.</span>
                {/if}
              </span>
            </button>
          {/each}
        </div>

        <!-- The TUI's "Type something." row, which every question has: an option list is a
             suggestion, and the operator's own words are always an answer. -->
        <input
          class="other"
          type="text"
          aria-label={`Your answer to question ${index + 1}`}
          placeholder={question.options.length > 0 ? "Type something." : "Type an answer."}
          value={pick.text}
          oninput={(event) => setText(index, event.currentTarget.value)}
        />
      </div>
    {/each}

    {#if refusal !== undefined}
      <p class="refusal" data-testid="question-refusal">
        Not accepted: {refusal}. The question is still waiting.
      </p>
    {/if}

    <div class="controls">
      <button
        type="button"
        class="send"
        disabled={!ready}
        onclick={() => onanswer({ answers: questionAnswers(card.questions, picks) })}
      >
        Send
      </button>
      <button type="button" onclick={() => onanswer({ cancel: true })}>Decline</button>
    </div>
    {#if !ready}
      <p class="waiting">
        {missing} of {card.questions.length} still to answer.
      </p>
    {/if}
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

  .question {
    margin-top: 0.75rem;
    min-width: 0;
  }

  .tag,
  .hint,
  .waiting,
  .settled {
    margin: 0;
    font-size: 0.8rem;
    color: var(--quiet);
  }

  .tag {
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .text {
    margin: 0.15rem 0 0;
  }

  .options {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin-top: 0.5rem;
    min-width: 0;
  }

  /* A row, not a bar: the label wraps, and nothing is pushed off a phone's width. */
  .option {
    display: flex;
    gap: 0.45rem;
    align-items: flex-start;
    text-align: left;
    font: inherit;
    padding: 0.4rem 0.55rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--page);
    color: inherit;
    min-width: 0;
  }

  .option[aria-pressed="true"] {
    border-color: var(--accent);
  }

  .mark {
    flex: none;
    width: 1rem;
    color: var(--accent);
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .desc {
    font-size: 0.85rem;
    color: var(--quiet);
  }

  .other {
    width: 100%;
    margin-top: 0.4rem;
    font: inherit;
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  .refusal {
    margin: 0.5rem 0 0;
    font-size: 0.85rem;
    color: var(--error);
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
    min-width: 0;
  }

  .controls button {
    font: inherit;
    padding: 0.35rem 0.7rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--raised);
    color: inherit;
  }

  .controls .send {
    border-color: var(--accent);
  }

  .controls button:disabled {
    opacity: 0.5;
  }

  .waiting {
    margin-top: 0.3rem;
  }
</style>
