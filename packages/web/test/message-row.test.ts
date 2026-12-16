import type { SessionEvent, StoredEvent } from "@stigmergy-dev/protocol";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Row from "../src/lib/Row.svelte";
import { buildRows } from "../src/lib/rows.ts";

// A pasted image is shown from the stored message, so a reload, another tab and a phone all draw
// it from the event the hub served them; the page keeps no copy of its own.

afterEach(cleanup);

const png = { data: "iVBORw==", mimeType: "image/png" };

function show(event: SessionEvent): HTMLElement {
  const [row] = buildRows([{ ...event, seq: 1, ts: 0 } as StoredEvent]);
  if (row === undefined) throw new Error("no row");
  render(Row, { props: { row, oncommand: vi.fn() } });
  return screen.getByTestId("message-user");
}

describe("an operator's message with an image", () => {
  it("shows the words and the picture the hub stored", () => {
    const row = show({
      type: "message",
      id: "u1",
      role: "user",
      text: "why is this red?",
      images: [png],
    });
    expect(row.textContent).toContain("why is this red?");
    const images = screen.getAllByTestId("message-image") as HTMLImageElement[];
    expect(images.map((image) => image.getAttribute("src"))).toEqual([
      "data:image/png;base64,iVBORw==",
    ]);
  });

  it("shows the picture alone when there were no words", () => {
    const row = show({ type: "message", id: "u1", role: "user", text: "", images: [png] });
    expect(row.querySelector(".text")).toBeNull();
    expect(screen.getAllByTestId("message-image")).toHaveLength(1);
  });
});
