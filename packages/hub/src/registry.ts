// Which harnesses this hub knows, by name (ADR 0025).
//
// The one place a harness package is named. Everything else in the hub asks the registry, so no
// code path branches on `"pi"` or on any other name, and a session whose harness this build does
// not carry resolves to `undefined` — reported, never silently dropped.

import { claudeHarness } from "@stigmergy-dev/harness-claude";
import { piHarness } from "@stigmergy-dev/harness-pi";
import { ptyHarness } from "@stigmergy-dev/harness-pty";
import type { Harness, HarnessName } from "@stigmergy-dev/protocol";

/** The harnesses a hub process carries. Injected in tests; `pi`, `claude` and `pty` are what M2 ships. */
export class HarnessRegistry {
  readonly #harnesses = new Map<HarnessName, Harness>();

  constructor(harnesses: readonly Harness[] = [piHarness, claudeHarness, ptyHarness]) {
    for (const harness of harnesses) {
      if (this.#harnesses.has(harness.name)) {
        throw new Error(`two harnesses are named ${JSON.stringify(harness.name)}`);
      }
      this.#harnesses.set(harness.name, harness);
    }
  }

  /** The harness, or `undefined` when this build does not know that name. */
  get(name: HarnessName): Harness | undefined {
    return this.#harnesses.get(name);
  }

  /** Every harness this hub carries, in name order, for inventory and the client's list. */
  harnesses(): Harness[] {
    return [...this.#harnesses.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  /** Every name this hub knows, for a diagnostic that has to say what it could have meant. */
  names(): HarnessName[] {
    return [...this.#harnesses.keys()].sort();
  }
}
