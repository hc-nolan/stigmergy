import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import Reported from "../src/lib/Reported.svelte";

// The header line is mounted rather than reasoned about: it is markup on a screen, and the question
// is whether an operator sees it. What decides it is the session's capability list and nothing
// else — never a harness's name (G9). The list is `readonly string[]` and not `Capability[]` because
// a hub on a newer protocol can name one this client has never heard of.

afterEach(cleanup);

function reported(capabilities: readonly string[]): HTMLElement | null {
  render(Reported, { props: { capabilities } });
  return screen.queryByTestId("reported-not-answerable");
}

describe("the reported-not-answerable line", () => {
  it("names a capability this build has no control for", () => {
    const line = reported(["permissionModes", "models"]);
    expect(line?.textContent).toContain("permissionModes");
  });

  it("does not name a capability whose control is on screen", () => {
    // The drift this guards against: a session with a model picker that also says it has no
    // control for models.
    const line = reported(["permissionModes", "models", "abort", "thinkingLevels"]);
    expect(line?.textContent).not.toContain("models");
    expect(line?.textContent).not.toContain("thinkingLevels");
  });

  it("names a capability from a newer protocol rather than swallowing it", () => {
    expect(reported(["teleport"])?.textContent).toContain("teleport");
  });

  it("says nothing where every declared capability has a control", () => {
    expect(reported(["models", "abort", "steer", "permissions", "questions"])).toBeNull();
  });

  it("says nothing for a session that has declared nothing", () => {
    expect(reported([])).toBeNull();
  });
});
