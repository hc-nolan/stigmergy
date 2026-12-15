import type { SessionId, SessionInfo } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import TabStrip from "../src/lib/TabStrip.svelte";

// The tab strip, mounted: one chip per open session, the one in front marked, and each chip's two
// controls doing their own thing without the close reaching the pick.

afterEach(cleanup);

const A = "box:11111111-1111-4111-8111-111111111111" as SessionId;
const B = "box:22222222-2222-4222-8222-222222222222" as SessionId;

const SESSIONS = [
  { id: A, title: "work" },
  { id: B, title: "docs" },
] as unknown as SessionInfo[];

function strip(tabs: SessionId[], opened: SessionId | undefined = A) {
  const onopen = vi.fn<(sessionId: SessionId) => void>();
  const onclose = vi.fn<(sessionId: SessionId) => void>();
  render(TabStrip, { props: { tabs, opened, sessions: SESSIONS, onopen, onclose } });
  return { onopen, onclose };
}

describe("the tab strip", () => {
  it("renders no strip when the page keeps no sessions open", () => {
    strip([]);
    expect(screen.queryByTestId("tabs")).toBeNull();
  });

  it("marks the tab in front and switches when another chip is picked", async () => {
    const { onopen } = strip([A, B], A);
    const chips = screen.getAllByTestId("tab");
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual(["work", "docs"]);
    expect(chips[0]?.getAttribute("aria-current")).toBe("true");
    expect(chips[1]?.getAttribute("aria-current")).toBeNull();

    await fireEvent.click(chips[1] as HTMLElement);
    expect(onopen).toHaveBeenCalledWith(B);
  });

  it("closes a tab without picking it", async () => {
    const { onopen, onclose } = strip([A, B], A);
    const closes = screen.getAllByTestId("tab-close");
    expect(closes.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Close work",
      "Close docs",
    ]);

    await fireEvent.click(closes[1] as HTMLElement);
    expect(onclose).toHaveBeenCalledWith(B);
    expect(onopen).not.toHaveBeenCalled();
  });

  it("shortens the id when the hub lists no title for a tab", () => {
    strip([A, "box:99999999-9999-4999-8999-999999999999" as SessionId], A);
    expect(screen.getAllByTestId("tab")[1]?.textContent?.trim()).toBe("99999999");
  });
});
