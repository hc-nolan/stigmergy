#!/usr/bin/env node
// The hub program's entry (ADR 0026): parse argv, ensure a hostd is running and dial it, then serve.
// The program itself is `program.ts`; this is only the part that is never anything but a process.
//
// It serves the built web package at `packages/web/build`, which does not exist until
// `pnpm build:web` has run. Point `--web-root` elsewhere to serve a build you made already; without
// a build the API still listens and the browser gets a 404 for the page.

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { contentHash } from "@stigmergy-dev/protocol";
import { connectHostd, HostLink } from "./host.ts";
import { connectRemoteHost, readHostdBundle } from "./install.ts";
import type { OidcSettings } from "./oidc.ts";
import { type HubFlags, startHub } from "./program.ts";

/** The workspace hostd entry the local hub spawns as a detached child. */
const WORKSPACE_HOSTD = resolve(import.meta.dirname, "..", "..", "hostd", "src", "main.ts");
/** The hostd bundle the hub ships to a remote machine, built by `pnpm build:hostd`. */
const HOSTD_BUNDLE = resolve(import.meta.dirname, "..", "..", "hostd", "dist", "hostd.mjs");
/** The built web package the hub serves by default. */
const WORKSPACE_WEB = resolve(import.meta.dirname, "..", "..", "web", "build");
/** The environment variable the OIDC client secret is read from. */
const OIDC_SECRET_ENV = "STIGMERGY_OIDC_CLIENT_SECRET";

function parseFlags(argv: string[]): HubFlags {
  const flags: HubFlags = {
    bind: "127.0.0.1",
    port: 0,
    webRoot: WORKSPACE_WEB,
    host: hostname(),
  };
  const oidc: {
    issuer?: string;
    clientId?: string;
    publicOrigin?: string;
    allowedSubjects: string[];
  } = { allowedSubjects: [] };
  let sshDestination: string | undefined;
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
      case "--idle-close": {
        const minutes = Number(take("--idle-close"));
        if (!Number.isInteger(minutes) || minutes < 0) {
          throw new Error("--idle-close needs a number of minutes, or 0 for never");
        }
        flags.idleCloseMinutes = minutes;
        break;
      }
      case "--oidc-issuer":
        oidc.issuer = take("--oidc-issuer");
        break;
      case "--oidc-client-id":
        oidc.clientId = take("--oidc-client-id");
        break;
      case "--oidc-allow":
        oidc.allowedSubjects.push(take("--oidc-allow"));
        break;
      case "--public-origin":
        oidc.publicOrigin = take("--public-origin");
        break;
      case "--ssh":
        sshDestination = take("--ssh");
        break;
      default:
        throw new Error(`unknown flag ${flag}`);
    }
  }
  if (sshDestination !== undefined) flags.ssh = { destination: sshDestination };
  const settings = oidcSettings(oidc);
  if (settings !== undefined) flags.oidc = settings;
  return flags;
}

/**
 * Sign-in is on when any of its flags is given, and then every one of them is required. The client
 * secret comes from the environment, so it stays out of the process list and shell history.
 */
function oidcSettings(given: {
  issuer?: string;
  clientId?: string;
  publicOrigin?: string;
  allowedSubjects: string[];
}): OidcSettings | undefined {
  const any =
    given.issuer !== undefined ||
    given.clientId !== undefined ||
    given.publicOrigin !== undefined ||
    given.allowedSubjects.length > 0;
  if (!any) return undefined;
  const clientSecret = process.env[OIDC_SECRET_ENV];
  if (
    given.issuer === undefined ||
    given.clientId === undefined ||
    given.publicOrigin === undefined ||
    given.allowedSubjects.length === 0 ||
    clientSecret === undefined ||
    clientSecret === ""
  ) {
    throw new Error(
      `sign-in needs --oidc-issuer, --oidc-client-id, --public-origin, at least one --oidc-allow, and ${OIDC_SECRET_ENV} set`,
    );
  }
  return {
    issuer: given.issuer,
    clientId: given.clientId,
    clientSecret,
    allowedSubjects: given.allowedSubjects,
    publicOrigin: given.publicOrigin,
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const log = (line: string): void => {
    process.stderr.write(`hub: ${line}\n`);
  };
  let host: HostLink | Awaited<ReturnType<typeof connectRemoteHost>>["router"];
  if (flags.ssh !== undefined) {
    const bundle = await readHostdBundle(HOSTD_BUNDLE).catch((error: unknown) => {
      throw new Error(
        `cannot read ${HOSTD_BUNDLE}: ${error instanceof Error ? error.message : String(error)} (run pnpm build:hostd)`,
      );
    });
    host = (await connectRemoteHost({ ssh: flags.ssh.destination, bundle, log })).router;
  } else {
    const hostdHash = await contentHash(readFileSync(WORKSPACE_HOSTD));
    host = await HostLink.connect({
      dial: () => connectHostd({ hostdHash, hostdEntry: WORKSPACE_HOSTD }),
      log,
    });
  }
  let started: Awaited<ReturnType<typeof startHub>>;
  try {
    started = await startHub(flags, host);
  } catch (error) {
    await host.close();
    throw error;
  }
  const { hub, close } = started;

  process.stdout.write(`stigmergy hub: ${hub.url} (host ${flags.host}, web ${flags.webRoot})\n`);

  const stop = async (): Promise<void> => {
    await close();
    await host.close();
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void stop();
    });
  }
}

void main().catch((error) => {
  process.stderr.write(`hub: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
