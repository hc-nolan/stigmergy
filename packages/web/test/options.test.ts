import type { Capability, ModelInfo, SessionInfo } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Options from "../src/lib/Options.svelte";

// The session's model and thinking controls, mounted rather than reasoned about: which control an
// operator is offered, what it is selected on and what changing it sends are all markup and the
// agent's own answers — never a harness's name (G9).

afterEach(cleanup);

const MODELS: ModelInfo[] = [
  { value: "fake/fake-model", label: "Fake Model", provider: "fake" },
  { value: "fake/other-model", label: "Other", provider: "fake" },
];

/** The capabilities a pi session has, minus whatever a test is asking about. */
const PI: readonly Capability[] = [
  "steer",
  "abort",
  "models",
  "thinkingLevels",
  "permissions",
  "questions",
];

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "box:11111111-1111-4111-8111-111111111111",
    host: "box",
    harness: "pi",
    capabilities: [...PI],
    cwd: "/work",
    title: "work",
    createdAt: 1_000,
    status: "idle",
    busy: false,
    ...overrides,
  };
}

function options(
  overrides: {
    session?: Partial<SessionInfo>;
    models?: ModelInfo[];
    thinkingLevels?: string[];
  } = {},
) {
  const onmodel = vi.fn<(value: string) => void>();
  const onthinking = vi.fn<(level: string) => void>();
  render(Options, {
    props: {
      session: session(overrides.session),
      models: overrides.models ?? MODELS,
      thinkingLevels: overrides.thinkingLevels ?? ["off", "low", "high"],
      onmodel,
      onthinking,
    },
  });
  return { onmodel, onthinking };
}

const picker = (id: string): HTMLSelectElement => screen.getByTestId(id) as HTMLSelectElement;

describe("the model control", () => {
  it("is selected on the model the agent reports, and sends the one chosen", async () => {
    const { onmodel } = options({ session: { model: "fake/other-model" } });

    expect(picker("model-picker").value).toBe("fake/other-model");
    await fireEvent.change(picker("model-picker"), { target: { value: "fake/fake-model" } });
    expect(onmodel).toHaveBeenCalledWith("fake/fake-model");
  });

  it("marks a model the agent reports by the id it resolved to, not the alias offered", () => {
    // A claude list offers `opus` and the session reports `claude-opus-…`: neither value matches the
    // other, and a picker that marks nothing would read as "no model is running".
    options({
      session: { harness: "claude", model: "claude-opus-5-5" },
      models: [{ value: "opus", label: "Opus", resolvedModel: "claude-opus-5-5" }],
    });
    expect(picker("model-picker").value).toBe("opus");
  });

  it("shows what is running, unanswerable, when the agent has listed nothing yet", () => {
    options({ models: [], session: { model: "fake/fake-model" } });
    expect(screen.queryByTestId("model-picker")).toBeNull();
    expect(screen.getByTestId("model-reported").textContent).toContain("fake/fake-model");
  });

  it("is absent for a harness that claims no models", () => {
    options({ session: { capabilities: PI.filter((held) => held !== "models") } });
    expect(screen.queryByTestId("model-picker")).toBeNull();
    expect(screen.queryByTestId("model-reported")).toBeNull();
  });
});

describe("the thinking control", () => {
  it("offers only the levels the model reported, and sends the one chosen", async () => {
    const { onthinking } = options({
      session: { thinkingLevel: "high" },
      thinkingLevels: ["off", "low"],
    });

    const select = picker("thinking-picker");
    // The reported level is not in this model's list, so the first entry is the placeholder that
    // says what runs, and it cannot be chosen.
    expect([...select.options].map((option) => option.value)).toEqual(["", "off", "low"]);
    expect(select.options[0]?.disabled).toBe(true);
    // The reported level is not in this model's list, so the select says what is running instead of
    // claiming one of the entries is current.
    expect(select.value).toBe("");
    expect(select.selectedOptions[0]?.textContent?.trim()).toBe("high");

    await fireEvent.change(select, { target: { value: "low" } });
    expect(onthinking).toHaveBeenCalledWith("low");
  });

  it("shows the level as reported when there is no list to pick from", () => {
    options({ thinkingLevels: [], session: { thinkingLevel: "medium" } });
    expect(screen.queryByTestId("thinking-picker")).toBeNull();
    expect(screen.getByTestId("thinking-reported").textContent).toContain("medium");
  });

  it("is absent for a harness that claims no levels", () => {
    options({ session: { capabilities: PI.filter((held) => held !== "thinkingLevels") } });
    expect(screen.queryByTestId("thinking-picker")).toBeNull();
    expect(screen.queryByTestId("thinking-reported")).toBeNull();
  });
});
