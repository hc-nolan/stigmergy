// A questionnaire's answers, as rules rather than as markup: which questions still need an answer,
// and what the `answer` command carries when they all have one. Kept out of the component so a
// test can hold the rule (ADR 0030), the way `queue.ts` holds the queue's.

import type { QuestionAnswer, QuestionData } from "@stigmergy-dev/protocol";

/** What the operator has picked for one question of a card. */
export interface QuestionPick {
  /**
   * The option indexes chosen, in the order they were tapped. A single-select question holds at
   * most one and a `multiSelect` one holds a set. An array rather than a `Set`, because the card is
   * a Svelte component and an array is the state that redraws it.
   */
  choices: number[];
  /** Typed text: the "Type something." row every question has, whether it offers options or not. */
  text: string;
}

/** Nothing picked and nothing typed: a question as the card first shows it. */
export function emptyPick(): QuestionPick {
  return { choices: [], text: "" };
}

/** Whether one question has an answer: a chosen option, or typed text that is not blank. */
export function isAnswered(pick: QuestionPick): boolean {
  return pick.choices.length > 0 || pick.text.trim() !== "";
}

/**
 * One question's picks after an option is tapped: chosen, cleared, or replaced. A multi-select
 * question toggles; a single-select one replaces, and tapping the row already chosen clears it —
 * the way a desk's own list clears a selection.
 *
 * A question holds options or words, never both. The typed answer is the operator's own and the
 * more specific of the two, so tapping a row takes it back; typing takes the rows back (see
 * `questionAnswers`). One rule, both ways, so what the card shows is what travels.
 */
export function toggleOption(
  question: QuestionData,
  pick: QuestionPick,
  index: number,
): QuestionPick {
  if (question.multiSelect === true) {
    const choices = pick.choices.includes(index)
      ? pick.choices.filter((chosen) => chosen !== index)
      : [...pick.choices, index];
    return { choices, text: "" };
  }
  return { choices: pick.choices[0] === index ? [] : [index], text: "" };
}

/** One question's picks with a typed answer: the words replace any option already chosen. */
export function typeAnswer(text: string): QuestionPick {
  return { choices: [], text };
}

/** How many questions of the card still have no answer. */
export function unanswered(
  questions: readonly QuestionData[],
  picks: readonly QuestionPick[],
): number {
  return questions.filter((_, index) => {
    const pick = picks[index];
    return pick === undefined || !isAnswered(pick);
  }).length;
}

/** Whether the whole card can be sent: every question has an answer, and none of them is blank. */
export function canSubmit(
  questions: readonly QuestionData[],
  picks: readonly QuestionPick[],
): boolean {
  return questions.length > 0 && unanswered(questions, picks) === 0;
}

/**
 * The `answers` half of an `answer` command: one entry per question, in the card's own order, so
 * the harness reads them back by index rather than by text.
 *
 * A question is answered with its options or with the operator's words, never both
 * (`QuestionAnswer`: "a typed answer instead of an option"). A multi-select question carries its
 * indexes distinct and ascending. Words are the one answer every channel can carry: a harness that
 * rewrites indexes into labels has a single field per question, and would drop the rest.
 */
export function questionAnswers(
  questions: readonly QuestionData[],
  picks: readonly QuestionPick[],
): QuestionAnswer[] {
  return questions.map((question, index) => {
    const pick = picks[index] ?? emptyPick();
    const text = pick.text.trim();
    if (text !== "") return { questionIndex: index, text };
    const chosen =
      question.multiSelect === true
        ? [...new Set(pick.choices)].sort((a, b) => a - b)
        : pick.choices.slice(0, 1);
    return {
      questionIndex: index,
      ...(chosen.length === 0 ? {} : { optionIndexes: chosen }),
    };
  });
}

/**
 * What a settled card says. A harness reports a decision (`allow`), not the options the operator
 * picked — those travelled in the command, and a reader that reloaded never saw them — so the card
 * says what it was told and claims nothing more (G13).
 */
export function settledQuestionText(decision: string | undefined): string {
  switch (decision) {
    case undefined:
      return "Closed.";
    case "allow":
      return "Answered.";
    case "deny":
    case "cancelled":
    case "aborted":
      return "Closed without an answer.";
    default:
      return `Closed: ${decision}.`;
  }
}
