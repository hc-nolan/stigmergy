// Choosing hostd (ADR 0019, ADR 0026).
//
// A descriptor already on disk is tried first: if the previous hub left hostd running, the new hub
// adopts it and nothing is started twice. When the descriptor is stale — its process gone, or a port
// that accepts a connection and never answers the handshake — or there is none, the hub spawns
// `packages/hostd/src/main.ts --hostd` as a detached child under this process's Node. hostd binds
// loopback on a free port and writes its descriptor only after it is listening, so this polls for
// the descriptor and then dials it.
//
// Every dial carries a deadline: a hostd that is gone refuses the connection at once, but a dead
// port held by another process accepts it and says nothing, and a hub that waited on that would
// never finish starting. Choosing hostd is the caller's job, not the server's: `createHubServer`
// receives the connection this module returns.

import { spawn } from "node:child_process";
import { HostdClient, hostdDescriptorPath, readHostdDescriptor } from "@stigmergy-dev/hostd";

/** How long one dial may take: the TCP connect and the hello reply, together. */
const DIAL_TIMEOUT_MS = 2_000;
/** How long to wait for a spawned hostd to write its descriptor and accept the dial. */
const CONNECT_TIMEOUT_MS = 10_000;
const CONNECT_POLL_MS = 50;

export interface ConnectHostdOptions {
  /** The content hash of the hostd entry this hub ships, which names its descriptor. */
  hostdHash: string;
  /** The workspace hostd entry to spawn when no live descriptor answers. */
  hostdEntry: string;
  /** The environment for the descriptor path and the spawned child. Default: this process's. */
  env?: NodeJS.ProcessEnv;
}

/** Adopt a live hostd if one answers, else spawn the workspace hostd and dial it. */
export async function connectHostd(options: ConnectHostdOptions): Promise<HostdClient> {
  const env = options.env ?? process.env;
  const descriptorPath = hostdDescriptorPath(options.hostdHash, env);

  const existing = readHostdDescriptor(descriptorPath);
  if (existing !== undefined) {
    try {
      return await HostdClient.connect(existing.url, existing.token, {
        timeoutMs: DIAL_TIMEOUT_MS,
      });
    } catch {
      // The descriptor named a hostd that no longer answers — or one whose port is now held by a
      // process that takes the connection and never handshakes. Fall through and start a fresh
      // one; the child overwrites the descriptor at the same path when it is listening.
    }
  }

  let stderr = "";
  let lastError: unknown;
  const child = spawn(
    process.execPath,
    [options.hostdEntry, "--hostd", "--hash", options.hostdHash],
    { detached: true, stdio: ["ignore", "ignore", "pipe"], env },
  );
  // hostd outlives the hub that started it: relays belong to sessions, not to the hub process.
  child.unref();
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  // An OS-level failure to even start the child (EMFILE, a bad argv) lands here, not in the poll.
  child.once("error", (error) => {
    lastError = error;
  });

  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const descriptor = readHostdDescriptor(descriptorPath);
    if (descriptor !== undefined) {
      try {
        // One short deadline per attempt, never past the spawn's own: the descriptor read here may
        // still be the stale one, and a dial that spent the whole spawn deadline on it would never
        // reach the descriptor the child writes over it.
        return await HostdClient.connect(descriptor.url, descriptor.token, {
          timeoutMs: Math.min(DIAL_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
        });
      } catch (error) {
        // Listening is written before the descriptor; a dial can still race the socket's accept.
        lastError = error;
      }
    }
    await sleep(CONNECT_POLL_MS);
  }
  const detail = stderr.trim();
  throw new Error(
    `hostd did not come up: ${describe(lastError ?? "no descriptor appeared")}${
      detail === "" ? "" : `\n${detail}`
    }`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
