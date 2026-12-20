// Where the hub keeps its file.
//
// The transcript is data, not runtime state: it outlives a restart and is worth backing up, so it
// lives beside the other artifacts under `XDG_DATA_HOME` rather than with the relays in
// `XDG_STATE_HOME`. `hostd`'s `paths.ts` spells the same convention from the host's side; a third
// caller is when the two copies become an interface.

import { join } from "node:path";

/** `$XDG_DATA_HOME/stigmergy`, or `~/.local/share/stigmergy` when it is unset. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "stigmergy");
  return join(env.HOME ?? ".", ".local", "share", "stigmergy");
}

/** `$XDG_CONFIG_HOME/stigmergy`, or `~/.config/stigmergy` when it is unset. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "stigmergy");
  return join(env.HOME ?? ".", ".config", "stigmergy");
}

/** The recipe catalog: one or more YAML entries per file, kept by the deployment repository. */
export function recipesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "recipes");
}

/** The hub's database: the transcript, sessions and (later) work items. */
export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), "hub.db");
}

/**
 * The web push key pair. Losing it invalidates every subscription already on a device, so it sits
 * beside the hub's data rather than in memory or a temporary directory.
 */
export function vapidPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), "vapid.json");
}
