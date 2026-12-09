import { HostdServer, hostdDescriptorPath, writeHostdDescriptor } from "@stigmergy-dev/hostd";
import { PROTOCOL_VERSION } from "@stigmergy-dev/protocol";
import { FAKE_HOSTD_HASH, useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import { connectHostd } from "../src/host.ts";

// The adopt half of `connectHostd` (ADR 0019/0026): a descriptor already on disk is dialled and
// adopted, so the next hub does not start a second hostd. The spawn half is the hub program's own
// concern and is not driven here — it would start the real workspace hostd.

describe("connectHostd", () => {
  it("adopts a live descriptor without spawning", async () => {
    const iso = useIsolation();
    const token = "an-isolated-hostd-token";
    const server = await HostdServer.listen({
      operations: async () => ({}),
      protocolVersion: PROTOCOL_VERSION,
      hostdHash: FAKE_HOSTD_HASH,
      token,
    });
    try {
      writeHostdDescriptor(hostdDescriptorPath(FAKE_HOSTD_HASH, iso.env), {
        pid: process.pid,
        url: server.url,
        token,
        hostdHash: FAKE_HOSTD_HASH,
        protocolVersion: PROTOCOL_VERSION,
        startedAt: Date.now(),
      });

      const client = await connectHostd({
        hostdHash: FAKE_HOSTD_HASH,
        hostdEntry: "/this/must/not/be/spawned",
        env: iso.env,
      });

      expect(client.protocolVersion).toBe(PROTOCOL_VERSION);
      client.close();
    } finally {
      await server.close();
    }
  });
});
