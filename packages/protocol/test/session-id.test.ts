import { describe, expect, expectTypeOf, it } from "vitest";
import {
  isHostName,
  isSessionId,
  mintSessionId,
  parseSessionId,
  type SessionId,
  type SessionInfo,
} from "../src/index.ts";

const UUID = "0b9e7c1a-3f2d-4c5e-8a7b-1c2d3e4f5a6b";

describe("session ids", () => {
  it("are <host>:<uuid> and round-trip", () => {
    const id = mintSessionId("desk", UUID);
    expect(id).toBe(`desk:${UUID}`);
    expect(parseSessionId(id)).toEqual({ host: "desk", uuid: UUID });
    expect(isSessionId(id)).toBe(true);
  });

  it("mint a fresh uuid each time", () => {
    const a = mintSessionId("desk");
    const b = mintSessionId("desk");
    expect(a).not.toBe(b);
    expect(isSessionId(a)).toBe(true);
  });

  it("refuse a host name with a colon, so an id always splits at its first one", () => {
    expect(isHostName("a:b")).toBe(false);
    expect(() => mintSessionId("a:b", UUID)).toThrow(TypeError);
  });

  it("refuse empty, spaced or overlong host names", () => {
    expect(isHostName("")).toBe(false);
    expect(isHostName("my host")).toBe(false);
    expect(isHostName("-leading")).toBe(false);
    expect(isHostName("a".repeat(64))).toBe(false);
    expect(isHostName("build-01.lan")).toBe(true);
  });

  it("reject anything that is not exactly host and uuid", () => {
    for (const bad of [
      "desk",
      UUID,
      `desk:${UUID.toUpperCase()}`,
      `desk:${UUID}:extra`,
      // A harness's own session id is never a session id.
      "sess_01HZY",
      42,
      null,
    ]) {
      expect(isSessionId(bad)).toBe(false);
    }
  });

  it("type every session key as a SessionId, not a bare string", () => {
    expectTypeOf<SessionInfo["id"]>().toEqualTypeOf<SessionId>();
    // @ts-expect-error a string with no colon is not a SessionId
    const bad: SessionId = "desk";
    expect(bad).toBe("desk");
  });
});

describe("session id edge cases", () => {
  it("mint only from a lowercase v4 uuid", () => {
    expect(() => mintSessionId("desk", UUID.toUpperCase())).toThrow(TypeError);
    expect(() => mintSessionId("desk", "0b9e7c1a-3f2d-1c5e-8a7b-1c2d3e4f5a6b")).toThrow(TypeError);
  });

  it("do not parse a second colon into the uuid", () => {
    expect(parseSessionId("a:b:c")).toBeUndefined();
  });
});
