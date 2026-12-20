// One place where a declared capability is accounted for (STIG-97): a capability this build
// drives is listed here and every control asks `drives` for it, so the table and the markup are
// one account rather than two; a capability it does not drive is reported as offered and not
// answerable rather than dropped. The client branches on capabilities and never on a harness,
// forge or tracker name (G9), so a control is keyed by the capability it needs and nothing else:
// a harness this client has never heard of gets the same controls its capabilities earn it.
import { CAPABILITIES, type Capability } from "@stigmergy-dev/protocol";

/** A capability this build drives, and the control that carries it. */
export interface Control {
  readonly capability: Capability;
  /**
   * Where the control is, for a reader keeping this table honest. Named by file so it can be
   * grepped; nothing renders it.
   */
  readonly control: string;
}

export const CONTROLS: readonly Control[] = [
  { capability: "steer", control: "Composer.svelte's send now, and Queue.svelte's" },
  { capability: "images", control: "Composer.svelte's paste" },
  { capability: "abort", control: "+page.svelte's abort button" },
  { capability: "terminal", control: "TerminalPane.svelte, in SessionPane.svelte" },
  { capability: "permissions", control: "PermissionCard.svelte, in Row.svelte" },
  { capability: "questions", control: "QuestionCard.svelte, in Row.svelte" },
  { capability: "models", control: "Options.svelte's picker, and SessionList.svelte's sheet" },
  { capability: "thinkingLevels", control: "Options.svelte's effort picker" },
  { capability: "slashCommands", control: "Composer.svelte's command menu" },
];

const DRIVEN: ReadonlySet<string> = new Set(CONTROLS.map((held) => held.capability));

/**
 * Whether a session that declared `declared` gets this build's control for `capability`: the build
 * has one, and the harness offers it. Every control in the client asks this and nothing else, so a
 * capability with no entry in `CONTROLS` renders no control anywhere, and one added to a harness
 * renders its control with no client change naming that harness.
 */
export function drives(declared: readonly string[], capability: Capability): boolean {
  return DRIVEN.has(capability) && declared.includes(capability);
}

/**
 * The capabilities among `declared` that this build has no control for, in the protocol's order so
 * the line reads the same whatever order a harness listed them in. A capability `declared` names
 * and the protocol does not know is kept, sorted, rather than dropped: a hub on a newer protocol
 * reporting one is news, not noise to filter out, and the client saying so is the point of the line.
 */
export function undriven(declared: readonly string[]): string[] {
  const reported = new Set(declared.filter((capability) => !DRIVEN.has(capability)));
  const ordered: string[] = CAPABILITIES.filter((capability) => reported.has(capability));
  const unknown = [...reported].filter((capability) => !ordered.includes(capability)).sort();
  return [...ordered, ...unknown];
}
