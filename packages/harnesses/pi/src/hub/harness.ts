// What pi can do, as far as a client is concerned. Capabilities decide which controls show and
// nothing else: the client never branches on the harness's name (docs/architecture.md § Harness).

import type { Capability } from "@stigmergy-dev/protocol";

export const PI_CAPABILITIES: readonly Capability[] = [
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
];

/** The command line the relay spawns. `--mode rpc` is what makes the frames JSON lines. */
export function piArgv(): string[] {
  return ["pi", "--mode", "rpc"];
}
