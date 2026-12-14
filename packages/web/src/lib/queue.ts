// The queue's controls, as rules rather than as markup (ADR 0029): what the client offers depends on
// the harness's capabilities and on nothing else, so a harness this build has never heard of gets the
// same three controls its capabilities earn it. Kept out of the component so a test can hold the rule.

import type { Capability, QueuedMessage } from "@stigmergy-dev/protocol";
import { drives } from "./controls.ts";

/** What the queue offers for a given capability list. */
export interface QueueActions {
  /**
   * Send the head now. It interrupts the turn, which is what `steer` means: without it the operator
   * can still edit, drop, or wait for the turn to end, and the control is simply absent.
   */
  steer: boolean;
}

export function queueActions(capabilities: readonly Capability[]): QueueActions {
  return { steer: drives(capabilities, "steer") };
}

/** The line above the rows: how much is waiting, in words rather than a bare number. */
export function queueLabel(count: number): string {
  if (count <= 0) return "";
  if (count === 1) return "1 message waiting";
  return `${count} messages waiting`;
}

/** How a queued message's images are described. The data stays on the hub; the count is what shows. */
export function imageLabel(item: QueuedMessage): string | undefined {
  const images = item.images ?? 0;
  if (images === 0) return undefined;
  return images === 1 ? "1 image" : `${images} images`;
}
