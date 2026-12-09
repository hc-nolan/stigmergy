#!/usr/bin/env node
// The hub program (ADR 0026): open the database, ensure hostd is running, adopt sessions and serve
// the web build plus the client WebSocket through `createHubServer`.
//
// It serves the built web package at `packages/web/build`, which does not exist until
// `pnpm build:web` has run. Point `--web-root` elsewhere to serve a build you made already; without
// a build the API still listens and the browser gets a 404 for the page.

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { contentHash } from "@stigmergy-dev/protocol";
import { connectHostd } from "./host.ts";
import { createHubServer, databasePath, EventLog, HarnessRegistry, openDatabase } from "./index.ts";

/** The workspace hostd entry this build spawns until the bundle install lands (ADR 0026 §1). */
const WORKSPACE_HOSTD = resolve(import.meta.dirname, "..", "..", "hostd", "src", "main.ts");
/** The built web package the hub serves by default. */
const WORKSPACE_WEB = resolve(import.meta.dirname, "..", "..", "web", "build");

interface Flags {
  bind: string;
  port: number;
  token?: string;
  webRoot: string;
  host: string;
  dataDir?: string;
}

function parseFlags(argv: string[]): Flags {
  const flags: Flags = {
    bind: "127.0.0.1",
    port: 0,
    webRoot: WORKSPACE_WEB,
    host: hostname(),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    const take = (name: string): string => {
      if (value === undefined) throw new Error(`${name} needs a value`);
      index += 1;
      return value;
    };
    switch (flag) {
      case "--bind":
        flags.bind = take("--bind");
        break;
      case "--port": {
        const port = Number(take("--port"));
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new Error("--port needs a number from 0 to 65535");
        }
        flags.port = port;
        break;
      }
      case "--token":
        flags.token = take("--token");
        break;
      case "--web-root":
        flags.webRoot = take("--web-root");
        break;
      case "--host":
        flags.host = take("--host");
        break;
      case "--data-dir":
        flags.dataDir = take("--data-dir");
        break;
      default:
        throw new Error(`unknown flag ${flag}`);
    }
  }
  return flags;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  // The default is `databasePath()` (data dir + hub.db); a `--data-dir` names the directory.
  const dbPath = flags.dataDir === undefined ? databasePath() : join(flags.dataDir, "hub.db");
  const db = openDatabase(dbPath);
  const log = new EventLog(db);
  const hostdHash = await contentHash(readFileSync(WORKSPACE_HOSTD));
  const hostdClient = await connectHostd({
    hostdHash,
    hostdEntry: WORKSPACE_HOSTD,
  });
  const hub = await createHubServer({
    db,
    log,
    host: hostdClient,
    registry: new HarnessRegistry(),
    hostName: flags.host,
    webRoot: flags.webRoot,
    bind: flags.bind,
    port: flags.port,
    ...(flags.token === undefined ? {} : { token: flags.token }),
  });

  process.stdout.write(`stigmergy hub: ${hub.url} (host ${flags.host}, web ${flags.webRoot})\n`);

  const close = async (): Promise<void> => {
    await hub.close();
    hostdClient.close();
    db.close();
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void close();
    });
  }
}

void main().catch((error) => {
  process.stderr.write(`hub: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
