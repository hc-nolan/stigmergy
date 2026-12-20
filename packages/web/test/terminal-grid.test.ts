import { describe, expect, it } from "vitest";
import { clampGrid, initialGrid } from "../src/lib/terminal-grid.ts";

describe("a terminal's starting grid", () => {
  it("clamps a grid to the bounds the companion applies", () => {
    expect(clampGrid(0, 0)).toEqual({ cols: 20, rows: 4 });
    expect(clampGrid(9999, 9999)).toEqual({ cols: 500, rows: 300 });
    expect(clampGrid(80.9, 24.9)).toEqual({ cols: 80, rows: 24 });
  });

  it("leaves room for the list and details rail at the breakpoints they appear at", () => {
    const phone = initialGrid({ width: 390, height: 844, rootFontSize: 16 });
    const desk = initialGrid({ width: 1536, height: 960, rootFontSize: 16 });

    expect(phone.cols).toBeGreaterThan(0);
    expect(desk.cols).toBeGreaterThan(phone.cols);
    expect(desk.rows).toBeGreaterThan(phone.rows);
    expect(phone.rows).toBeGreaterThanOrEqual(4);

    // The list takes 20rem from 900px, and the details rail takes 17rem more from 1100px.
    const atList = initialGrid({ width: 900, height: 800, rootFontSize: 16 });
    const justBelowList = initialGrid({ width: 899, height: 800, rootFontSize: 16 });
    expect(atList.cols).toBeLessThan(justBelowList.cols);
    const atRail = initialGrid({ width: 1100, height: 800, rootFontSize: 16 });
    const justBelowRail = initialGrid({ width: 1099, height: 800, rootFontSize: 16 });
    expect(atRail.cols).toBeLessThan(justBelowRail.cols);
  });
});
