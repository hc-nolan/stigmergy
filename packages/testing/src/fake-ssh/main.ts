// A stand-in for `ssh` in tests. It answers `-Q kex` from `FAKE_SSH_KEX`, and turns every `-L` or
// `-R` forward into a loopback TCP proxy on this machine, so a tunnel can be driven end to end with
// no remote host and no key. Each start appends `{argv, pid}` to `FAKE_SSH_RECORD` when that is set.

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { FAKE_SSH_DEFAULT_KEX, FAKE_SSH_ENV } from "./env.ts";

const argv = process.argv.slice(2);

const query = argv.indexOf("-Q");
if (query >= 0) {
  const kind = argv[query + 1];
  if (kind !== "kex") {
    process.stderr.write(`fake ssh: unknown query ${kind ?? ""}\n`);
    process.exit(255);
  }
  process.stdout.write(`${process.env[FAKE_SSH_ENV.kex] ?? FAKE_SSH_DEFAULT_KEX}\n`);
  process.exit(0);
}

interface Forward {
  listenPort: number;
  targetPort: number;
}

/** A loopback forward's ports: `127.0.0.1:<listen>:127.0.0.1:<target>` for both -L and -R. */
function parseForward(value: string): Forward | undefined {
  const parts = value.split(":");
  if (parts.length !== 4) return undefined;
  const [listenHost, listen, targetHost, target] = parts;
  if (listenHost !== "127.0.0.1" || targetHost !== "127.0.0.1") return undefined;
  const listenPort = Number(listen);
  const targetPort = Number(target);
  if (!Number.isInteger(listenPort) || !Number.isInteger(targetPort)) return undefined;
  return { listenPort, targetPort };
}

const forwards: Forward[] = [];
const positionals: string[] = [];
const takesValue = new Set([
  "-b",
  "-c",
  "-D",
  "-E",
  "-e",
  "-F",
  "-I",
  "-i",
  "-J",
  "-L",
  "-l",
  "-m",
  "-O",
  "-o",
  "-p",
  "-Q",
  "-R",
  "-S",
  "-W",
  "-w",
]);
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index] as string;
  if (arg === "-L" || arg === "-R") {
    const value = argv[index + 1];
    index += 1;
    const forward = value === undefined ? undefined : parseForward(value);
    if (forward === undefined) {
      process.stderr.write(`fake ssh: cannot parse forward ${value ?? ""}\n`);
      process.exit(255);
    }
    forwards.push(forward);
    continue;
  }
  if (takesValue.has(arg)) {
    index += 1;
    continue;
  }
  if (arg.startsWith("-")) continue;
  positionals.push(arg);
}

const record = process.env[FAKE_SSH_ENV.record];
if (record !== undefined && record !== "") {
  appendFileSync(record, `${JSON.stringify({ argv, pid: process.pid })}\n`);
}

// A remote command: run it locally with this process's environment, as the fake host is this machine.
const destination = positionals[0];
const command = positionals.slice(1);
if (destination !== undefined && command.length > 0) {
  const child = spawn("/bin/sh", ["-c", command.join(" ")], {
    stdio: "inherit",
    env: process.env,
  });
  const stop = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  const code = await new Promise<number | null>((resolve) => {
    child.once("exit", (exitCode) => resolve(exitCode));
    child.once("error", (error) => {
      process.stderr.write(`fake ssh: could not run command: ${error.message}\n`);
      resolve(255);
    });
  });
  process.exit(code ?? 1);
}

const servers: Server[] = [];
let failed = false;

await Promise.all(
  forwards.map(
    (forward) =>
      new Promise<void>((resolve) => {
        const server = createServer((socket) => {
          const target = createConnection({ host: "127.0.0.1", port: forward.targetPort });
          socket.pipe(target).pipe(socket);
          socket.on("error", () => target.destroy());
          target.on("error", () => socket.destroy());
        });
        server.once("error", (error) => {
          process.stderr.write(
            `fake ssh: forward 127.0.0.1:${forward.listenPort} failed: ${error.message}\n`,
          );
          failed = true;
          resolve();
        });
        server.listen(forward.listenPort, "127.0.0.1", () => {
          servers.push(server);
          resolve();
        });
      }),
  ),
);

if (failed) {
  for (const server of servers) server.close();
  process.exit(255);
}

const stop = (): void => {
  for (const server of servers) server.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// A tunnel with no forward still stays connected like `ssh -N`; the servers hold the loop otherwise.
if (servers.length === 0) setInterval(() => {}, 1 << 30);
