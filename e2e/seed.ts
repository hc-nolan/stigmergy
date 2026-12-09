// What the e2e launcher writes into the transcript, shared by the launcher and the specs so the
// prompt a spec looks for is the prompt the launcher sent.

/** The host the one seeded session runs on. */
export const SEED_HOST = "box";

/** The harness it runs, which is the one this build ships. */
export const SEED_HARNESS = "pi";

/** The name of the session's working directory, which is also the title the hub shows for it. */
export const SEED_DIR = "work";

/**
 * Turns driven through the fake agent before the hub binds. Enough that the transcript overflows a
 * phone's height, so scrolling back is a real page and not a formality.
 */
export const SEED_TURNS = 6;

/** One turn's prompt. Each is different, so a spec can tell the first turn from the last. */
export function seedPrompt(turn: number): string {
  return `seed turn ${turn} of ${SEED_TURNS}`;
}
