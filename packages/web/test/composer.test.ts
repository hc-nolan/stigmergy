import type { Capability, CommandInfo } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Composer from "../src/lib/Composer.svelte";

// The composer is mounted rather than reasoned about: which control an operator is offered, what a
// button is called and what a keypress does are all markup, and a rules module holding a copy of
// them would still pass with the markup changed. What decides them is a turn in flight and the
// harness's capability list — never a harness's name.

afterEach(cleanup);

/** A composer with both callbacks recorded, and the props a test cares about. */
function composer(
  overrides: {
    busy?: boolean;
    disabled?: boolean;
    terminal?: boolean;
    capabilities?: readonly Capability[];
    commands?: readonly CommandInfo[];
  } = {},
) {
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

  it("says it sends a line when the session is a terminal", () => {
    composer({ terminal: true, capabilities: ["terminal", "abort"] });
    expect(box().placeholder).toBe("Send a line to the terminal");
    expect(box().getAttribute("aria-label")).toBe("Send a line to the terminal");
  });
});

describe("sending from the composer", () => {
  it("queues on Enter, leaving the interrupt for the modifier", async () => {
    const { onsend, onsteer } = composer({ busy: true, capabilities: ["steer"] });
    await fireEvent.input(box(), { target: { value: "and then this" } });
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(onsend).toHaveBeenCalledWith("and then this", []);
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

  it("sends nothing while the composer is disabled, by click or by Enter", async () => {
    const { onsend, onsteer } = composer({ disabled: true, capabilities: ["steer"] });
    await fireEvent.input(box(), { target: { value: "no longer running" } });
    await fireEvent.keyDown(box(), { key: "Enter" });
    await fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    await fireEvent.click(screen.getByTestId("send"));
    expect(onsend).not.toHaveBeenCalled();
    expect(onsteer).not.toHaveBeenCalled();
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

describe("completing a slash command", () => {
  const COMMANDS: CommandInfo[] = [
    { name: "compact", description: "Summarise the conversation" },
    { name: "review", description: "Review the diff", argumentHint: "[pr]" },
    { name: "skill:preview", description: "Preview a page", source: "skill" },
  ];

  /** The names the open menu lists, in order. */
  function listed(): string[] {
    return screen
      .queryAllByTestId("command")
      .map((row) => row.querySelector(".name")?.textContent ?? "");
  }

  function selected(): string | undefined {
    const row = screen
      .queryAllByTestId("command")
      .find((held) => held.getAttribute("aria-selected") === "true");
    return row?.querySelector(".name")?.textContent ?? undefined;
  }

  it("lists every command the agent reported when the box holds a slash", async () => {
    composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    expect(screen.queryByTestId("commands")).toBeNull();
    await fireEvent.input(box(), { target: { value: "/" } });
    expect(listed()).toEqual(["/compact", "/review", "/skill:preview"]);
    expect(screen.getByTestId("commands").textContent).toContain("Review the diff");
    expect(screen.getByTestId("commands").textContent).toContain("[pr]");
  });

  it("narrows to the typed word, the names that start with it first", async () => {
    composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/rev" } });
    expect(listed()).toEqual(["/review", "/skill:preview"]);
    await fireEvent.input(box(), { target: { value: "/nothing" } });
    expect(screen.queryByTestId("commands")).toBeNull();
  });

  it("offers nothing where the harness does not declare slashCommands", async () => {
    composer({ capabilities: ["steer"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/" } });
    expect(screen.queryByTestId("commands")).toBeNull();
  });

  it("puts the chosen command in the box on Enter, and sends nothing yet", async () => {
    const { onsend } = composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/" } });
    await fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(selected()).toBe("/review");
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().value).toBe("/review ");
    expect(onsend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("commands")).toBeNull();

    // With the menu closed, Enter is a send again, and the command goes as the words typed.
    await fireEvent.input(box(), { target: { value: "/review 42" } });
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(onsend).toHaveBeenCalledWith("/review 42", []);
  });

  it("wraps the highlight, takes Tab, and takes a pointer", async () => {
    composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/" } });
    await fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(selected()).toBe("/skill:preview");
    await fireEvent.keyDown(box(), { key: "Tab" });
    expect(box().value).toBe("/skill:preview ");

    await fireEvent.input(box(), { target: { value: "/c" } });
    await fireEvent.mouseDown(screen.getAllByTestId("command")[0] as HTMLElement);
    expect(box().value).toBe("/compact ");
  });

  it("starts the highlight at the top again when the typed word changes", async () => {
    composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/" } });
    await fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(selected()).toBe("/review");
    await fireEvent.input(box(), { target: { value: "/e" } });
    expect(selected()).toBe("/review");
    expect(listed()[0]).toBe("/review");
    await fireEvent.input(box(), { target: { value: "/p" } });
    expect(selected()).toBe("/compact");
  });

  it("closes on Escape until the box changes, and then sends on Enter", async () => {
    const { onsend } = composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/review" } });
    await fireEvent.keyDown(box(), { key: "Escape" });
    expect(screen.queryByTestId("commands")).toBeNull();
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(onsend).toHaveBeenCalledWith("/review", []);

    await fireEvent.input(box(), { target: { value: "/c" } });
    expect(listed()).toEqual(["/compact"]);
  });
});

describe("the command menu and the composer's other keys", () => {
  const COMMANDS: CommandInfo[] = [{ name: "compact" }, { name: "review" }];

  it("still steers on Control+Enter while the menu is open", async () => {
    const { onsteer } = composer({
      busy: true,
      capabilities: ["steer", "slashCommands"],
      commands: COMMANDS,
    });
    await fireEvent.input(box(), { target: { value: "/rev" } });
    expect(screen.queryByTestId("commands")).not.toBeNull();
    await fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    expect(onsteer).toHaveBeenCalledWith("/rev");
  });

  it("sends a command typed out in full on Enter, where Tab would complete it", async () => {
    const { onsend } = composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    await fireEvent.input(box(), { target: { value: "/compact" } });
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(onsend).toHaveBeenCalledWith("/compact", []);
  });

  it("keeps an Escape for the menu to itself", async () => {
    composer({ capabilities: ["slashCommands"], commands: COMMANDS });
    const seen = vi.fn();
    window.addEventListener("keydown", seen);
    await fireEvent.input(box(), { target: { value: "/" } });
    await fireEvent.keyDown(box(), { key: "Escape" });
    window.removeEventListener("keydown", seen);
    expect(seen).not.toHaveBeenCalled();
    expect(screen.queryByTestId("commands")).toBeNull();
  });

  it("lists two commands that share a name", async () => {
    composer({
      capabilities: ["slashCommands"],
      commands: [
        { name: "audit", source: "skill" },
        { name: "audit", source: "prompt" },
      ],
    });
    await fireEvent.input(box(), { target: { value: "/au" } });
    expect(screen.getAllByTestId("command")).toHaveLength(2);
  });
});

/** A clipboard holding these files, shaped the way a paste event hands it over. */
function clipboard(...files: File[]) {
  return {
    clipboardData: {
      items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
    },
  };
}

const PNG = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
const PNG_BASE64 = "iVBORw==";

describe("pasting an image into the composer", () => {
  it("attaches it, shows it, and sends it with the words", async () => {
    const { onsend } = composer({ capabilities: ["images"] });
    await fireEvent.paste(box(), clipboard(PNG));
    const strip = await screen.findByTestId("composer-images");
    expect(strip.querySelectorAll("img")).toHaveLength(1);

    await fireEvent.input(box(), { target: { value: "why is this red?" } });
    await fireEvent.keyDown(box(), { key: "Enter" });
    expect(onsend).toHaveBeenCalledWith("why is this red?", [
      { data: PNG_BASE64, mimeType: "image/png", name: "shot.png" },
    ]);
    // Sent, so the next message starts empty.
    expect(screen.queryByTestId("composer-images")).toBeNull();
  });

  it("sends an image with no words", async () => {
    const { onsend } = composer({ capabilities: ["images"] });
    expect((screen.getByTestId("send") as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.paste(box(), clipboard(PNG));
    await screen.findByTestId("composer-images");
    expect((screen.getByTestId("send") as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(screen.getByTestId("send"));
    expect(onsend).toHaveBeenCalledWith("", [expect.objectContaining({ data: PNG_BASE64 })]);
  });

  it("drops one on its remove button, and keeps them when the hub refuses", async () => {
    const { onsend } = composer({ capabilities: ["images"] });
    onsend.mockResolvedValueOnce(false);
    await fireEvent.paste(box(), clipboard(PNG, PNG));
    await screen.findByTestId("composer-images");
    await fireEvent.click(screen.getByRole("button", { name: "Remove image 2" }));
    expect(screen.getByTestId("composer-images").querySelectorAll("img")).toHaveLength(1);

    await fireEvent.click(screen.getByTestId("send"));
    expect(onsend).toHaveBeenCalledWith("", [expect.objectContaining({ data: PNG_BASE64 })]);
    expect(screen.getByTestId("composer-images").querySelectorAll("img")).toHaveLength(1);
  });

  it("keeps an image pasted while the last message was still sending", async () => {
    const { onsend } = composer({ capabilities: ["images"] });
    let accept: (taken: boolean) => void = () => {};
    onsend.mockImplementationOnce(() => new Promise<boolean>((resolve) => (accept = resolve)));
    await fireEvent.input(box(), { target: { value: "first" } });
    await fireEvent.keyDown(box(), { key: "Enter" });

    await fireEvent.paste(box(), clipboard(PNG));
    await screen.findByTestId("composer-images");
    accept(true);
    await vi.waitFor(() => expect(box().value).toBe(""));
    expect(onsend).toHaveBeenCalledWith("first", []);
    expect(screen.getByTestId("composer-images").querySelectorAll("img")).toHaveLength(1);
  });

  it("will not send it now, because an interrupt carries words only", async () => {
    composer({ busy: true, capabilities: ["images", "steer"] });
    await fireEvent.input(box(), { target: { value: "look" } });
    expect((screen.getByTestId("composer-steer") as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.paste(box(), clipboard(PNG));
    await screen.findByTestId("composer-images");
    expect((screen.getByTestId("composer-steer") as HTMLButtonElement).disabled).toBe(true);
  });

  it("leaves a paste alone where the harness takes no images", async () => {
    composer({ capabilities: [] });
    await fireEvent.paste(box(), clipboard(PNG));
    await Promise.resolve();
    expect(screen.queryByTestId("composer-images")).toBeNull();
  });
});
