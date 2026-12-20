import type { HarnessInfo, ModelInfo } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpawnOptions } from "../src/lib/hub.svelte.ts";
import SessionList from "../src/lib/SessionList.svelte";

// The new-session sheet, mounted: a session is started here before one exists to ask, so the model
// list comes from what that harness last reported and an empty one is stated rather than hidden
// (ADR 0037).

afterEach(cleanup);

const HARNESSES: HarnessInfo[] = [
  { name: "pi", capabilities: ["models"], installed: true },
  { name: "claude", capabilities: ["models"], installed: false },
];

const MODELS: ModelInfo[] = [
  { value: "fake/fake-model", label: "Fake Model" },
  { value: "fake/other-model", label: "Other" },
];

function sheet(models: ModelInfo[] = MODELS) {
  const onspawn = vi.fn<(harness: string, cwd: string, options?: SpawnOptions) => Promise<void>>(
    async () => {},
  );
  const onmodels = vi.fn<(harness: string) => Promise<ModelInfo[]>>(async () => models);
  render(SessionList, {
    props: {
      sessions: [],
      opened: undefined,
      onopen: () => {},
      harnesses: HARNESSES,
      onspawn,
      onmodels,
    },
  });
  return { onspawn, onmodels };
}

/** Open the sheet and pick the first installed harness, which is what asks for its models. */
async function choosePi(): Promise<void> {
  await fireEvent.click(screen.getByTestId("new-session"));
  await fireEvent.change(screen.getByTestId("harness-picker"), { target: { value: "pi" } });
}

describe("starting a session", () => {
  it("offers the models that harness last reported, and sends the one chosen", async () => {
    const { onspawn, onmodels } = sheet();
    await choosePi();

    const picker = (await screen.findByTestId("spawn-model")) as HTMLSelectElement;
    expect(onmodels).toHaveBeenCalledWith("pi");
    expect([...picker.options].map((option) => option.value)).toEqual([
      "",
      "fake/fake-model",
      "fake/other-model",
    ]);
    expect([...picker.options].map((option) => option.textContent?.trim())).toEqual([
      "The harness's own default",
      "Fake Model",
      "Other",
    ]);

    // A text input binds on `input`, not on `change`: typing is what a person does here.
    await fireEvent.input(screen.getByTestId("cwd-input"), { target: { value: "/work" } });
    await fireEvent.change(picker, { target: { value: "fake/other-model" } });
    // jsdom dips nothing of its own into a form: the submit is the event the page listens for.
    await fireEvent.submit(screen.getByTestId("new-session-form"));

    await waitFor(() =>
      expect(onspawn).toHaveBeenCalledWith("pi", "/work", { model: "fake/other-model" }),
    );
  });

  it("says the session runs the harness's own default when nothing has been reported yet", async () => {
    sheet([]);
    await choosePi();

    // A fresh hub has no list for a harness none of whose sessions has run: the sheet says so
    // instead of inventing a catalog or hiding the fact that it chose for the operator.
    expect(await screen.findByTestId("spawn-model-default")).not.toBeNull();
    expect(screen.queryByTestId("spawn-model")).toBeNull();
  });

  it("starts on the harness default when the operator chooses nothing", async () => {
    const { onspawn } = sheet();
    await choosePi();
    // A text input binds on `input`, not on `change`: typing is what a person does here.
    await fireEvent.input(screen.getByTestId("cwd-input"), { target: { value: "/work" } });
    await fireEvent.submit(screen.getByTestId("new-session-form"));

    await waitFor(() => expect(onspawn).toHaveBeenCalledWith("pi", "/work", {}));
  });
});

describe("a harness that claims no models", () => {
  it("gets no model control at all, whichever lists this hub happens to hold", async () => {
    // The control is the capability's, never what a harness once answered (G9): a harness whose
    // `models` is absent must not be offered a field a spawn would forward to something that cannot
    // take it.
    const onspawn = vi.fn<(harness: string, cwd: string, options?: SpawnOptions) => Promise<void>>(
      async () => {},
    );
    const onmodels = vi.fn<(harness: string) => Promise<ModelInfo[]>>(async () => MODELS);
    render(SessionList, {
      props: {
        sessions: [],
        opened: undefined,
        onopen: () => {},
        harnesses: [{ name: "pty", capabilities: [], installed: true }],
        onspawn,
        onmodels,
      },
    });

    await fireEvent.click(screen.getByTestId("new-session"));
    await fireEvent.change(screen.getByTestId("harness-picker"), { target: { value: "pty" } });

    expect(screen.queryByTestId("spawn-model")).toBeNull();
    expect(screen.queryByTestId("spawn-model-default")).toBeNull();
    expect(screen.queryByTestId("command-input")).toBeNull();
    expect(onmodels).not.toHaveBeenCalled();
  });
});

describe("starting a terminal session", () => {
  it("asks for the command and sends the pane's starting grid", async () => {
    const onspawn = vi.fn<(harness: string, cwd: string, options?: SpawnOptions) => Promise<void>>(
      async () => {},
    );
    const onmodels = vi.fn<(harness: string) => Promise<ModelInfo[]>>(async () => MODELS);
    render(SessionList, {
      props: {
        sessions: [],
        opened: undefined,
        onopen: () => {},
        harnesses: [{ name: "pty", capabilities: ["terminal", "abort"], installed: true }],
        onspawn,
        onmodels,
      },
    });

    await fireEvent.click(screen.getByTestId("new-session"));
    await fireEvent.change(screen.getByTestId("harness-picker"), { target: { value: "pty" } });
    await fireEvent.input(screen.getByTestId("cwd-input"), { target: { value: "/work" } });
    await fireEvent.input(screen.getByTestId("command-input"), { target: { value: " sh -l " } });
    await fireEvent.submit(screen.getByTestId("new-session-form"));

    await waitFor(() => expect(onspawn).toHaveBeenCalled());
    const call = onspawn.mock.calls[0];
    expect(call?.slice(0, 2)).toEqual(["pty", "/work"]);
    const options = call?.[2];
    expect(options?.command).toBe("sh -l");
    expect(options?.cols).toBeGreaterThanOrEqual(20);
    expect(options?.rows).toBeGreaterThanOrEqual(4);
    expect(onmodels).not.toHaveBeenCalled();
  });

  it("leaves the command out when it is empty, so the host picks its login shell", async () => {
    const onspawn = vi.fn<(harness: string, cwd: string, options?: SpawnOptions) => Promise<void>>(
      async () => {},
    );
    render(SessionList, {
      props: {
        sessions: [],
        opened: undefined,
        onopen: () => {},
        harnesses: [{ name: "pty", capabilities: ["terminal", "abort"], installed: true }],
        onspawn,
        onmodels: async () => [],
      },
    });

    await fireEvent.click(screen.getByTestId("new-session"));
    await fireEvent.change(screen.getByTestId("harness-picker"), { target: { value: "pty" } });
    await fireEvent.input(screen.getByTestId("cwd-input"), { target: { value: "/work" } });
    await fireEvent.submit(screen.getByTestId("new-session-form"));

    await waitFor(() => expect(onspawn).toHaveBeenCalled());
    expect(onspawn.mock.calls[0]?.[2]?.command).toBeUndefined();
  });
});
