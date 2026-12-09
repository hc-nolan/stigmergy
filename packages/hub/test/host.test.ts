import { type AddressInfo, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import {
  type HostdClient,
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
// is abandoned within the dial deadline, and the hub spawns the workspace hostd instead. That spawn
// is driven here for real: it is this repo's own hostd under this repo's own Node, with an isolated
// HOME, and the fake `pi` first on `PATH`, so no agent runs.

/** The workspace hostd entry the hub spawns until M3's bundle install lands (ADR 0026 §1). */
const WORKSPACE_HOSTD = resolve(import.meta.dirname, "..", "..", "hostd", "src", "main.ts");

const TOKEN = "an-isolated-hostd-token";

let iso: Isolation | undefined;
let client: HostdClient | undefined;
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

/** A port that accepts a TCP connection and then says nothing, as a taken port looks. */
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

function describeHostd(url: string, token = TOKEN): void {
  if (iso === undefined) throw new Error("no isolation");
  writeHostdDescriptor(hostdDescriptorPath(FAKE_HOSTD_HASH, iso.env), {
    pid: process.pid,
    url,
    token,
    hostdHash: FAKE_HOSTD_HASH,
    protocolVersion: PROTOCOL_VERSION,
    startedAt: Date.now(),
  });
}

describe("connectHostd", () => {
  it("adopts a live descriptor without spawning", async () => {
    iso = useIsolation();
    const server = await HostdServer.listen({
      operations: async () => ({}),
      protocolVersion: PROTOCOL_VERSION,
      hostdHash: FAKE_HOSTD_HASH,
      token: TOKEN,
    });
    try {
      describeHostd(server.url);

      client = await connectHostd({
        hostdHash: FAKE_HOSTD_HASH,
        hostdEntry: "/this/must/not/be/spawned",
        env: iso.env,
      });

      expect(client.protocolVersion).toBe(PROTOCOL_VERSION);
    } finally {
      await server.close();
    }
  });

  it("spawns a fresh hostd when the descriptor's port never handshakes", async () => {
    iso = useIsolation();
    const taken = await blackhole();
    describeHostd(taken);

    const started = Date.now();
    client = await connectHostd({
      hostdHash: FAKE_HOSTD_HASH,
      hostdEntry: WORKSPACE_HOSTD,
      env: iso.env,
    });

    // The dead descriptor was dialled, given up on at the deadline, and replaced by the hostd the
    // hub started: nothing waited on the port that never answers.
    expect(silent.length).toBeGreaterThan(0);
    expect(client.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(readHostdDescriptor(hostdDescriptorPath(FAKE_HOSTD_HASH, iso.env))?.url).not.toBe(taken);
    expect(readHostdDescriptor(hostdDescriptorPath(FAKE_HOSTD_HASH, iso.env))?.pid).not.toBe(
      process.pid,
    );
    // One dial deadline plus the spawn, not the ten seconds the poll alone would allow.
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 30_000);
});
