// The built companion, held to what ADR 0003 and ADR 0032 promise about it: one file that carries
// its own code, and a host without the Agent SDK told so in one frame instead of a process that dies
// quietly. `pnpm build:companions` writes it; a clone has no `dist/` until then, so there is nothing
// to check and nothing to pretend about.

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import { CLAUDE_COMPANION_FILE } from "../src/hub/harness.ts";

const run = promisify(execFile);

/** The one package the companion expects the host to provide, rather than bundling. */
const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

const built = existsSync(CLAUDE_COMPANION_FILE);

describe.skipIf(!built)("the built companion", () => {
  it("imports nothing but node's own modules", () => {
    const source = readFileSync(CLAUDE_COMPANION_FILE, "utf8");
    const specifiers = [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]);

    // One file, no node_modules beside it: hostd runs it as `node <bundle> <argv>` on a machine that
    // has neither this repository nor its dependencies.
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:/);
    // The SDK is deliberately not resolved at build time (ADR 0032 §1): it is a host tool, imported
    // through a variable so no bundler rewrites it.
    expect(source).toContain(SDK_PACKAGE);
  });

  it("tells a host without the SDK which package is missing, and exits", async () => {
    // Isolation, because this starts a process: a private HOME and XDG dirs, and the fakes first on
    // PATH. The bundle is copied out of the repository first, so node cannot resolve an SDK installed
    // anywhere above this checkout — the absence under test is the bundle's own, not the machine's.
    const iso = useIsolation();
    const bundle = join(iso.dir, "claude.mjs");
    copyFileSync(CLAUDE_COMPANION_FILE, bundle);

    const result = await run(process.execPath, [bundle, "--cwd", iso.dir], { env: iso.env }).catch(
      (error) => error,
    );
    const frame = JSON.parse(String(result.stdout).trim().split("\n")[0] ?? "{}") as {
      type?: string;
      message?: string;
    };

    expect(frame.type).toBe("host_error");
    expect(frame.message).toContain(SDK_PACKAGE);
    // A spawn that cannot load the SDK is a session that fails in one visible sentence, so the
    // process has to end rather than sit under a relay holding a quiet stdin.
    expect(result.code).toBe(1);
  });
});
