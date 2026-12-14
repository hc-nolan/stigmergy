import type { Capability } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Composer from "../src/lib/Composer.svelte";

// The composer is mounted rather than reasoned about: which control an operator is offered, what a
// button is called and what a keypress does are all markup, and a rules module holding a copy of
// them would still pass with the markup changed. What decides them is a turn in flight and the
// harness's capability list — never a harness's name.

afterEach(cleanup);

/** A composer with both callbacks recorded, and the props a test cares about. */
function composer(overrides: { busy?: boolean; capabilities?: readonly Capability[] } = {}) {
  const onsend = vi.fn<() => Promise<boolean>>(async () => true);
  const onsteer = vi.fn<() => Promise<boolean>>(async () => true);
  render(Composer, {
    props: { onsend, onsteer, busy: false, capabilities: [], ...overrides },
  });
  return { onsend, onsteer };
}

function box(): HTMLTextAreaElement {
  return screen.getByTestId("composer") as HTMLTextAreaElement;
}

describe("the composer while a turn is in flight", () => {
  it("offers the interrupt when the harness declares steer", () => {
    composer({ busy: true, capabilities: ["steer", "abort"] });
    expect(screen.queryByTestId("composer-steer")).not.toBeNull();
    expect(screen.getByTestId("send").textContent?.trim()).toBe("Queue");
    expect(box().placeholder).toBe("Message the agent — it waits for this turn to end");
  });

  it("offers no interrupt where the harness cannot be steered, and still queues", () => {
    composer({ busy: true, capabilities: ["abort"] });
    expect(screen.queryByTestId("composer-steer")).toBeNull();
    expect(screen.getByTestId("send").textContent?.trim()).toBe("Queue");
  });

  it("offers no interrupt when nothing is running: the plain send already starts a turn", () => {
    composer({ busy: false, capabilities: ["steer"] });
    expect(screen.queryByTestId("composer-steer")).toBeNull();
    expect(screen.getByTestId("send").textContent?.trim()).toBe("Send");
    expect(box().placeholder).toBe("Message the agent");
  });
});

describe("sending from the composer", () => {
  it("queues on Enter, leaving the interrupt for the modifier", async () => {
    const { onsend, onsteer } = composer({ busy: true, capabilities: ["steer"] });
    await fireEvent.input(box(), { target: { value: "and then this" } });
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(onsend).toHaveBeenCalledWith("and then this");
    expect(onsteer).not.toHaveBeenCalled();
    expect(box().value).toBe("");
  });

  it("steers on Control+Enter and on the button, without sending a prompt", async () => {
    const byKey = composer({ busy: true, capabilities: ["steer"] });
    await fireEvent.input(box(), { target: { value: "stop, go left" } });
    await fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    expect(byKey.onsteer).toHaveBeenCalledWith("stop, go left");
    expect(byKey.onsend).not.toHaveBeenCalled();

    cleanup();
    const byButton = composer({ busy: true, capabilities: ["steer"] });
    await fireEvent.input(box(), { target: { value: "stop, go left" } });
    await fireEvent.click(screen.getByTestId("composer-steer"));
    expect(byButton.onsteer).toHaveBeenCalledWith("stop, go left");
    expect(byButton.onsend).not.toHaveBeenCalled();
  });

  it("keeps the words when the hub refuses them", async () => {
    const { onsteer } = composer({ busy: true, capabilities: ["steer"] });
    onsteer.mockResolvedValueOnce(false);
    await fireEvent.input(box(), { target: { value: "keep me" } });
    await fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    expect(onsteer).toHaveBeenCalledWith("keep me");
    expect(box().value).toBe("keep me");
  });

  it("is a new line on Shift+Enter, and sends nothing", async () => {
    const { onsend, onsteer } = composer({ busy: true, capabilities: ["steer"] });
    await fireEvent.input(box(), { target: { value: "half a thought" } });
    await fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
    expect(onsend).not.toHaveBeenCalled();
    expect(onsteer).not.toHaveBeenCalled();
  });
});
