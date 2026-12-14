import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Row from "../src/lib/Row.svelte";

// The usage row is mounted rather than reasoned about: what a turn cost, what it cached and
// whether the figure is a bill are all markup, and a copy of the rule in a test would pass with
// the markup changed (STIG-88).

afterEach(cleanup);

function line(props: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
  sessionUsd?: number;
}): string {
  render(Row, {
    props: {
      row: { key: "7", type: "usage", ...props },
      oncommand: vi.fn(),
    },
  });
  return (screen.getByTestId("row-usage").textContent ?? "").replace(/\s+/g, " ").trim();
}

describe("a usage row", () => {
  it("shows the cached tokens beside the plain ones, in thousands, spelled out", () => {
    const text = line({ input: 2, output: 19, cacheRead: 18570, cacheWrite: 0 });

    // `↓`/`↑` need a legend, and a legend in a `title` never opens on a phone.
    expect(text).toBe("usage · in 2 · out 19 · cache 18.6k read · 0 written");
  });

  it("calls the cost an estimate, and shows the session's own figure beside it", () => {
    const text = line({ input: 2, output: 19, costUsd: 0.0391, sessionUsd: 0.1489 });

    // It is the harness's arithmetic over the usage it reported, not a bill: a proxy in front of
    // the provider can make the two differ.
    expect(text).toBe("usage · in 2 · out 19 · est. $0.0391 · session $0.1489");
    expect(screen.getByTestId("row-usage").getAttribute("title")).toContain("not a bill");
  });

  it("shows a cost too small for four decimals as small rather than as free", () => {
    expect(line({ input: 2, output: 19, costUsd: 0.00001 })).toContain("est. <$0.0001");
  });

  it("labels a session total it could not difference as an estimate too", () => {
    // The first row of a page the client has not scrolled past holds no earlier figure to subtract,
    // so the session total is the row's only money — and it is exactly the row every session view
    // opens with.
    const text = line({ input: 2, output: 19, sessionUsd: 0.1489 });

    expect(text).toBe("usage · in 2 · out 19 · est. session $0.1489");
    expect(screen.getByTestId("row-usage").getAttribute("title")).toContain("not a bill");
  });

  it("shows whole thousands from a hundred thousand up", () => {
    expect(line({ input: 123456, output: 1 })).toBe("usage · in 123k · out 1");
  });
});
