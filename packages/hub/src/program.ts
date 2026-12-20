// The hub program (ADR 0026) as a module: given the flags it was started with and a hostd it can
// already reach, it opens the database, adopts the sessions hostd still has and serves the web build
// plus the client WebSocket. `main.ts` is the entry around it — argv, the hostd dial and the signal
// handlers — which leaves the program itself one a test can start with no child process, against the
// fake host and the fake pi.

import { join } from "node:path";
import { openDatabase } from "./db.ts";
import { EventLog } from "./events.ts";
import type { OidcSettings } from "./oidc.ts";
import { databasePath } from "./paths.ts";
import { HarnessRegistry } from "./registry.ts";
import { createHubServer, type HostConnection, type HubServer } from "./server.ts";

/** The flags the program takes, as parsed from argv (ADR 0026 §1). */
export interface HubFlags {
  bind: string;
  port: number;
  token?: string;
  webRoot: string;
  host: string;
  dataDir?: string;
  /**
   * Minutes of quiet before an idle agent is stopped, or `0` for never — the default, so the M2
   * exit check runs with nothing killed under the operator (ADR 0029).
   */
  idleCloseMinutes?: number;
  /** Sign-in through an OIDC provider. Absent: only a page on this machine gets in. */
  oidc?: OidcSettings;
  /** Reach hostd over an ssh tunnel instead of spawning a local one. */
  ssh?: {
    /** Anything ssh takes as a destination: a ~/.ssh/config alias, or user@host. */
    destination: string;
    /** The hostd loopback port on that machine. */
    hostdPort: number;
  };
}

/** What the program started, and the one call that stops it again. */
export interface StartedHub {
  /** The serving half: its url, its token, and the drivers adoption started. */
  hub: HubServer;
  /** Stop the drivers, the server and the database. The hostd connection is the caller's. */
  close(): Promise<void>;
}

export async function startHub(flags: HubFlags, hostd: HostConnection): Promise<StartedHub> {
  // The default is `databasePath()` (data dir + hub.db); a `--data-dir` names the directory.
  const dbPath = flags.dataDir === undefined ? databasePath() : join(flags.dataDir, "hub.db");
  const db = openDatabase(dbPath);
  const hub = await createHubServer({
    db,
    log: new EventLog(db),
    host: hostd,
    registry: new HarnessRegistry(),
    hostName: flags.host,
    webRoot: flags.webRoot,
    bind: flags.bind,
    port: flags.port,
    ...(flags.token === undefined ? {} : { token: flags.token }),
    ...(flags.idleCloseMinutes === undefined ? {} : { idleCloseMinutes: flags.idleCloseMinutes }),
    ...(flags.oidc === undefined ? {} : { oidc: flags.oidc }),
  });
  return {
    hub,
    close: async () => {
      await hub.close();
      db.close();
    },
  };
}
