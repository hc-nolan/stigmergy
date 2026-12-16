import { CAPABILITIES } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { CONTROLS, drives, undriven } from "../src/lib/controls.ts";

// The client's one account of which capability becomes a control (STIG-97, G9). What is asserted
// here is the accounting, not the markup: whether each control actually renders is the mounted
// component tests' business (composer, queue, options, session-list).

describe("the capability account", () => {
  it("names a control this build has for every capability it drives, and no duplicates", () => {
    expect(new Set(CONTROLS.map((held) => held.capability)).size).toBe(CONTROLS.length);
    // Each entry says where its control lives, so a reader can check the table against the code.
    for (const held of CONTROLS) expect(held.control).not.toBe("");
  });

  it("reports exactly the protocol's capabilities this build has no control for", () => {
    // Pinned. A capability that gains a control leaves this list in the same change, one that
    // loses its control joins it, and a new entry in the protocol's list has to be decided either
    // way rather than being silently unaccounted for.
    expect(undriven(CAPABILITIES)).toEqual([
      "followUp",
      "permissionModes",
      "fork",
      "resume",
      "subagents",
      "usageLimits",
      // The terminal view is not built yet, so a terminal session reports it rather than draws it.
      "terminal",
    ]);
  });

  it("reports a capability the protocol does not know, rather than dropping it", () => {
    // A hub on a newer protocol can name a capability this client has never heard of. Saying so is
    // the honest answer; filtering it out would be the client hiding what the agent offered.
    expect(undriven(["models", "teleport"])).toEqual(["teleport"]);
  });

  it("reads in the protocol's order, whatever order the harness declared", () => {
    expect(undriven(["subagents", "fork", "resume"])).toEqual(["fork", "resume", "subagents"]);
    expect(undriven(["resume", "fork", "subagents"])).toEqual(["fork", "resume", "subagents"]);
    // Names the protocol has never heard of are sorted after its own, whatever order they arrived.
    expect(undriven(["wetware", "teleport"])).toEqual(["teleport", "wetware"]);
    expect(undriven(["teleport", "wetware"])).toEqual(["teleport", "wetware"]);
  });

  it("names a capability once however often it was declared", () => {
    expect(undriven(["fork", "fork", "models", "fork"])).toEqual(["fork"]);
  });

  it("says nothing where every declared capability has a control", () => {
    expect(undriven(["abort", "models", "steer"])).toEqual([]);
    expect(undriven([])).toEqual([]);
  });
});

describe("what earns a control", () => {
  it("needs the capability declared and a control this build has", () => {
    expect(drives(["models", "permissionModes"], "models")).toBe(true);
    expect(drives(["permissionModes"], "models")).toBe(false);
    expect(drives([], "abort")).toBe(false);
  });

  it("never drives a capability with no entry in the account", () => {
    // The table is load-bearing: a capability missing from it renders no control, so deleting an
    // entry cannot leave a control that the reported line then denies (STIG-97).
    for (const capability of CAPABILITIES) {
      const listed = CONTROLS.some((held) => held.capability === capability);
      expect(drives([...CAPABILITIES], capability)).toBe(listed);
    }
  });
});
