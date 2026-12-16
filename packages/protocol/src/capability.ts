/**
 * What a harness can do, as far as the client is concerned. Capabilities decide which controls
 * show and nothing else: the client never branches on a harness's name. Anything a harness has
 * no capability for is shown as reported, not answerable.
 */
export const CAPABILITIES = [
  "steer",
  "followUp",
  "abort",
  "permissions",
  "permissionModes",
  "questions",
  "models",
  "thinkingLevels",
  "fork",
  "resume",
  "slashCommands",
  "images",
  "subagents",
  "usageLimits",
  /**
   * The session is a terminal: the client draws its `terminal` events in a terminal view instead
   * of a chat, and sends `input`, `key` and `resize`.
   */
  "terminal",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export function isCapability(value: unknown): value is Capability {
  return typeof value === "string" && (CAPABILITIES as readonly string[]).includes(value);
}
