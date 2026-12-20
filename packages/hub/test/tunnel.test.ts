import { existsSync, readFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { FAKE_SSH_ENV, type Isolation, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { HYBRID_KEX, SshTunnel } from "../src/tunnel.ts";

// The ssh tunnel, driven by the fake `ssh` first on the isolated PATH: it answers `-Q kex`, turns
// every -L/-R into a loopback proxy, and records each start's argv and pid. Nothing here needs a
// remote machine or a real key.

interface FakeStart {
  argv: string[];
  pid: number;
}

const tunnels: SshTunnel[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const tunnel of tunnels.splice(0)) await tunnel.stop();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** A loopback listener that writes `text` to each connection and hangs up. */
async function responder(text: string): Promise<number> {
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.end(text);
    socket.on("error", () => {});
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return address.port;
}

/** One free loopback port, released before the caller uses it. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Connect to a forwarded loopback port and read until the other side hangs up. */
function readFrom(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    sockets.push(socket);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

function starts(record: string): FakeStart[] {
  if (!existsSync(record)) return [];
  return readFileSync(record, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as FakeStart);
}

function sshEnv(iso: Isolation, extra: Record<string, string> = {}): Record<string, string> {
  return { ...iso.env, ...extra };
}

function option(argv: string[], name: string): string | undefined {
  return argv.find((arg) => arg.startsWith(`${name}=`));
}

describe("SshTunnel", () => {
  it("forwards to hostd over a hybrid post-quantum key exchange and nothing classical", async () => {
    const iso = useIsolation();
    const hostdPort = await responder("hostd");
    const record = join(iso.dir, "ssh.jsonl");
    const tunnel = new SshTunnel({
      ssh: "desk",
      remotePort: hostdPort,
      log: () => {},
      env: sshEnv(iso, { [FAKE_SSH_ENV.record]: record }),
      waitMs: 3000,
    });
    tunnels.push(tunnel);

    const local = await tunnel.ensure();
    expect(await readFrom(local)).toBe("hostd");
    // A second ensure while it is up is the same tunnel, not a second ssh.
    expect(await tunnel.ensure()).toBe(local);
    const ran = starts(record);
    expect(ran).toHaveLength(1);
    const argv = ran[0]?.argv ?? [];

    expect(argv).toContain("-N");
    expect(argv).toContain("-T");
    expect(argv).toContain("BatchMode=yes");
    expect(argv).toContain("ExitOnForwardFailure=yes");
    expect(argv).toContain("StrictHostKeyChecking=yes");
    expect(argv).not.toContain("StrictHostKeyChecking=accept-new");
    expect(argv).toContain("ServerAliveInterval=15");
    expect(argv).toContain("ServerAliveCountMax=3");
    expect(argv).toContain("ConnectTimeout=8");
    expect(argv).toContain(`127.0.0.1:${local}:127.0.0.1:${hostdPort}`);
    expect(argv.at(-1)).toBe("desk");

    const kex = option(argv, "KexAlgorithms");
    expect(kex).toBeDefined();
    const allowed = new Set<string>(HYBRID_KEX);
    const listed = (kex ?? "").slice("KexAlgorithms=".length).split(",");
    expect(listed).toContain("mlkem768x25519-sha256");
    for (const algorithm of listed) expect(allowed.has(algorithm)).toBe(true);
    expect(listed).not.toContain("curve25519-sha256");
  }, 10_000);

  it("carries the reverse forward for the hub's MCP", async () => {
    const iso = useIsolation();
    const hostdPort = await responder("hostd");
    const mcpPort = await responder("the hub's mcp");
    const remoteMcpPort = await freePort();
    const record = join(iso.dir, "ssh.jsonl");
    const tunnel = new SshTunnel({
      ssh: "desk",
      remotePort: hostdPort,
      remoteForward: { localPort: mcpPort, remotePort: remoteMcpPort },
      log: () => {},
      env: sshEnv(iso, { [FAKE_SSH_ENV.record]: record }),
      waitMs: 3000,
    });
    tunnels.push(tunnel);

    const local = await tunnel.ensure();
    expect(await readFrom(local)).toBe("hostd");
    expect(await readFrom(remoteMcpPort)).toBe("the hub's mcp");
    const argv = starts(record)[0]?.argv ?? [];
    expect(argv).toContain("-R");
    expect(argv).toContain(`127.0.0.1:${remoteMcpPort}:127.0.0.1:${mcpPort}`);
  }, 10_000);

  it("falls back to another hybrid, and refuses an ssh with only a classical exchange", async () => {
    const iso = useIsolation();
    const hostdPort = await responder("hostd");

    const fallbackRecord = join(iso.dir, "fallback.jsonl");
    const fallback = new SshTunnel({
      ssh: "desk",
      remotePort: hostdPort,
      log: () => {},
      env: sshEnv(iso, {
        [FAKE_SSH_ENV.record]: fallbackRecord,
        [FAKE_SSH_ENV.kex]: [
          "curve25519-sha256",
          "ecdh-sha2-nistp256",
          "sntrup761x25519-sha512@openssh.com",
        ].join("\n"),
      }),
      waitMs: 3000,
    });
    tunnels.push(fallback);
    await fallback.ensure();
    const fallbackKex = option(starts(fallbackRecord)[0]?.argv ?? [], "KexAlgorithms");
    expect(fallbackKex).toBe("KexAlgorithms=sntrup761x25519-sha512@openssh.com");

    const classicalRecord = join(iso.dir, "classical.jsonl");
    const classical = new SshTunnel({
      ssh: "desk",
      remotePort: hostdPort,
      log: () => {},
      env: sshEnv(iso, {
        [FAKE_SSH_ENV.record]: classicalRecord,
        [FAKE_SSH_ENV.kex]: ["curve25519-sha256", "ecdh-sha2-nistp256"].join("\n"),
      }),
      waitMs: 3000,
    });
    tunnels.push(classical);
    await expect(classical.ensure()).rejects.toThrow(/hybrid post-quantum/);
    expect(starts(classicalRecord)).toEqual([]);
  }, 10_000);

  it("stops a start in flight without leaving an ssh behind", async () => {
    const iso = useIsolation();
    const hostdPort = await responder("hostd");
    const record = join(iso.dir, "ssh.jsonl");
    const tunnel = new SshTunnel({
      ssh: "desk",
      remotePort: hostdPort,
      log: () => {},
      env: sshEnv(iso, { [FAKE_SSH_ENV.record]: record }),
      waitMs: 3000,
    });
    tunnels.push(tunnel);

    const starting = tunnel.ensure();
    await tunnel.stop();
    await expect(starting).rejects.toThrow(/stopped/);
    expect(starts(record)).toEqual([]);
    expect(tunnel.port).toBeUndefined();
    await expect(tunnel.ensure()).rejects.toThrow(/stopped/);
  }, 10_000);

  it("opens a fresh tunnel after the ssh process exits", async () => {
    const iso = useIsolation();
    const hostdPort = await responder("hostd");
    const record = join(iso.dir, "ssh.jsonl");
    const tunnel = new SshTunnel({
      ssh: "desk",
      remotePort: hostdPort,
      log: () => {},
      env: sshEnv(iso, { [FAKE_SSH_ENV.record]: record }),
      waitMs: 3000,
    });
    tunnels.push(tunnel);

    await tunnel.ensure();
    const first = starts(record)[0];
    expect(first).toBeDefined();
    process.kill(first?.pid as number, "SIGKILL");
    const deadline = Date.now() + 3000;
    while (tunnel.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(tunnel.running).toBe(false);
    const reopened = await tunnel.ensure();
    expect(await readFrom(reopened)).toBe("hostd");
    expect(starts(record)).toHaveLength(2);
  }, 10_000);
});
