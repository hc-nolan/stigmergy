import { describe, expect, it } from "vitest";
import {
  isSupportedProtocolVersion,
  negotiateProtocolVersion,
  PROTOCOL_VERSION,
  supportedProtocolVersions,
} from "../src/index.ts";

describe("protocol versions (N and N-1)", () => {
  it("speaks the current version", () => {
    expect(supportedProtocolVersions()[0]).toBe(PROTOCOL_VERSION);
    expect(isSupportedProtocolVersion(PROTOCOL_VERSION)).toBe(true);
  });

  it("supports exactly N and N-1 once there is an N-1", () => {
    expect(supportedProtocolVersions(1)).toEqual([1]);
    expect(supportedProtocolVersions(3)).toEqual([3, 2]);
    expect(isSupportedProtocolVersion(2, 3)).toBe(true);
    expect(isSupportedProtocolVersion(1, 3)).toBe(false);
    expect(isSupportedProtocolVersion(4, 3)).toBe(false);
    expect(isSupportedProtocolVersion("3", 3)).toBe(false);
  });

  it("keeps talking to a relay one version back after the hub moves", () => {
    // A relay spawned by hostd v2 lives on while the hub upgrades to v3.
    expect(negotiateProtocolVersion([2], 3)).toBe(2);
  });

  it("picks the newest version both sides speak", () => {
    expect(negotiateProtocolVersion([3, 2], 3)).toBe(3);
    expect(negotiateProtocolVersion([4, 3], 3)).toBe(3);
  });

  it("refuses a peer two versions apart instead of guessing", () => {
    expect(negotiateProtocolVersion([1], 3)).toBeUndefined();
    expect(negotiateProtocolVersion([5], 3)).toBeUndefined();
    expect(negotiateProtocolVersion([], 3)).toBeUndefined();
  });
});
