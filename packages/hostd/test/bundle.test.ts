// The built hostd bundle: one file that carries its own code, because the hub ships it to a host
// as bytes and runs it with node. `pnpm build:hostd` writes it, and a clone has no dist/ until then.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contentHash } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";

const BUNDLE = resolve(import.meta.dirname, "..", "dist", "hostd.mjs");

describe.skipIf(!existsSync(BUNDLE))("the built hostd bundle", () => {
  it("imports only node's own modules and reports its own content hash", async () => {
    const bytes = readFileSync(BUNDLE);
    const source = bytes.toString("utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:/);

    const version = JSON.parse(
      execFileSync(process.execPath, [BUNDLE, "--version"], { encoding: "utf8" }).trim(),
    ) as { hostdHash: string; protocolVersion: number };
    expect(version.hostdHash).toBe(await contentHash(bytes));
    expect(version.protocolVersion).toBeGreaterThanOrEqual(1);
  });
});
