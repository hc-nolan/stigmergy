// The built companion: one file that carries its own code, because hostd runs it as
// `node <bundle> <argv>` on a machine with neither this repository nor its dependencies.
// `pnpm build:companions` writes it, and a clone has no `dist/` until then.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PTY_COMPANION_FILE } from "../src/index.ts";

describe.skipIf(!existsSync(PTY_COMPANION_FILE))("the built companion", () => {
  it("imports nothing but node's own modules", () => {
    const source = readFileSync(PTY_COMPANION_FILE, "utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:/);
  });
});
