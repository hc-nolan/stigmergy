import { type AddressInfo, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import {
  type HostdClient,
  type HostdDescriptor,
  HostdServer,
  hostdDescriptorPath,
  readHostdDescriptor,
  writeHostdDescriptor,
} from "@stigmergy-dev/hostd";
import { PROTOCOL_VERSION } from "@stigmergy-dev/protocol";
import { FAKE_HOSTD_HASH, type Isolation, useIsolation } from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { connectHostd } from "../src/host.ts";

// The two halves of `connectHostd` (ADR 0019/0026). A descriptor already on disk is dialled and
// adopted, so the next hub does not start a second hostd. A descriptor that no longer answers — its
// process gone, or its port held by something else that takes the connection and never handshakes —
// is given up on at the dial deadline, and the hub spawns the workspace hostd instead. That spawn is
// driven here for real: this repo's own hostd under this repo's own Node, with an isolated HOME and
// the fake `pi` first on `PATH`, so no agent runs.

/** The workspace hostd entry the hub spawns until M3's bundle install lands (ADR 0026 §1). */
const WORKSPACE_HOSTD = resolve(import.meta.dirname, "..", "..", "hostd", "src", "main.ts");

const TOKEN = "an-isolated-hostd-token";

let iso: Isolation | undefined;
let client: HostdClient | undefined;
/** Everything a test opened, closed in the order it was opened. */
const silent: Socket[] = [];
const listeners: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  client?.close();
  client = undefined;
  for (const socket of silent.splice(0)) socket.destroy();
  for (const listener of listeners.splice(0)) {
    await new Promise<void>((done) => listener.close(() => done()));
  }
  await iso?.cleanup();
  iso = undefined;
});

/** A port that takes a TCP connection and then says nothing, the way a taken port looks. */
async function blackhole(): Promise<string> {
  const listener = createServer((socket) => {
    silent.push(socket);
    socket.on("error", () => {});
  });
  listeners.push(listener);
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  const { port } = listener.address() as AddressInfo;
  return `tcp://127.0.0.1:${port}`;
}

/** Put a descriptor where `connectHostd` reads it, as a hostd running earlier would have. */
function describeHostd(isolation: Isolation, url: string): HostdDescriptor {
  const descriptor: HostdDescriptor = {
    pid: process.pid,
    url,
    token: TOKEN,
    hostdHash: FAKE_HOSTD_HASH,
    protocolVersion: PROTOCOL_VERSION,
    startedAt: Date.now(),
  };
  writeHostdDescriptor(hostdDescriptorPath(FAKE_HOSTD_HASH, isolation.env), descriptor);
  return descriptor;
}

function descriptorOnDisk(isolation: Isolation): HostdDescriptor | undefined {
  return readHostdDescriptor(hostdDescriptorPath(FAKE_HOSTD_HASH, isolation.env));
}

describe("connectHostd", () => {
  it("adopts a live descriptor without spawning", async () => {
    const isolation = useIsolation();
    iso = isolation;
    const server = await HostdServer.listen({
      operations: async () => ({}),
      protocolVersion: PROTOCOL_VERSION,
      hostdHash: FAKE_HOSTD_HASH,
      token: TOKEN,
    });
    try {
      describeHostd(isolation, server.url);

      client = await connectHostd({
        hostdHash: FAKE_HOSTD_HASH,
        hostdEntry: "/this/must/not/be/spawned",
        env: isolation.env,
      });

      expect(client.protocolVersion).toBe(PROTOCOL_VERSION);
    } finally {
      await server.close();
    }
  });

  it("spawns a fresh hostd when the descriptor's port never handshakes", async () => {
    const isolation = useIsolation();
    iso = isolation;
    const taken = await blackhole();
    const stale = describeHostd(isolation, taken);

    const started = Date.now();
    client = await connectHostd({
      hostdHash: FAKE_HOSTD_HASH,
      hostdEntry: WORKSPACE_HOSTD,
      env: isolation.env,
    });

    // The dead descriptor was dialled, given up on at the deadline, and written over by the hostd
    // the hub started: nothing waited on the port that never answers.
    expect(silent.length).toBeGreaterThan(0);
    expect(client.protocolVersion).toBe(PROTOCOL_VERSION);
    const fresh = descriptorOnDisk(isolation);
    expect(fresh?.url).not.toBe(stale.url);
    expect(fresh?.pid).not.toBe(stale.pid);
    // A dial deadline plus the spawn, not the ten seconds the poll alone would allow.
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 30_000);
});
