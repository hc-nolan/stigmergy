// The composer's controls, as rules rather than as markup: sending queues behind the turn by
// default (ADR 0029), and the second action interrupts it. Which of them exists depends on the
// harness's capabilities and on nothing else (G9), so it is kept here where a test can hold it.

import type { Capability } from "@stigmergy-dev/protocol";

export interface ComposerActions {
  /**
   * Offer the interrupt. A turn has to be in flight for it to mean anything, and the harness has to
   * declare `steer` — without it, queueing for the next turn is the only thing the words can do.
   */
  steer: boolean;
  /**
   * What the plain send does, in one word: it queues while the agent works and starts a turn when
   * it is idle, and the button should say which before it is pressed.
   */
  submitLabel: string;
  /** The placeholder: while a turn runs it says the words are waiting rather than lost. */
  hint: string;
}

export function composerActions(
  busy: boolean,
  capabilities: readonly Capability[],
): ComposerActions {
  return {
    steer: busy && capabilities.includes("steer"),
    submitLabel: busy ? "Queue" : "Send",
    hint: busy ? "Message the agent — it waits for this turn to end" : "Message the agent",
  };
}
