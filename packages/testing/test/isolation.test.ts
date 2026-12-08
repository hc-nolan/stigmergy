import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { alive, isolate, markedPids, TEST_ID_ENV } from "../src/index.ts";

/** Poll until `check` holds, or fail after `ms`. */
async function eventually(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Start a detached process that ignores SIGTERM and starts a grandchild of its own that does
 * too, then exits: what a detached relay and its agent look like to a teardown. Resolves with
 * the grandchild's pid.
 */
async function leakDetached(env: Record<string, string>, dir: string): Promise<number> {
  const pidFile = join(dir, "grandchild.pid");
  const grandchild = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
  const parent = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { detached: true, stdio: "ignore" });
    child.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  `;
  const child = spawn(process.execPath, ["-e", parent], { env, detached: true, stdio: "ignore" });
  child.unref();
  await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0);
  return Number(readFileSync(pidFile, "utf8"));
}

describe("isolation", () => {
  it("gives each test its own directories, and none of the developer's state", () => {
    const a = isolate();
    const b = isolate();
    try {
      expect(a.dir).not.toBe(b.dir);
      expect(a.env.HOME).toBe(a.home);
      expect(a.env.XDG_STATE_HOME?.startsWith(a.dir)).toBe(true);
      expect(a.env.XDG_CONFIG_HOME?.startsWith(a.dir)).toBe(true);
      expect(a.env[TEST_ID_ENV]).not.toBe(b.env[TEST_ID_ENV]);
    } finally {
      void a.cleanup();
      void b.cleanup();
    }
  });

  it("drops STIGMERGY_ and FAKE_ variables from the environment it hands out", () => {
    process.env.STIGMERGY_TOKEN = "secret";
    process.env.FAKE_PI_SCRIPT = "/elsewhere.json";
    try {
      const iso = isolate();
      expect(iso.env.STIGMERGY_TOKEN).toBeUndefined();
      expect(iso.env.FAKE_PI_SCRIPT).toBeUndefined();
      expect(process.env.HOME).not.toBe(iso.home);
      void iso.cleanup();
    } finally {
      delete process.env.STIGMERGY_TOKEN;
      delete process.env.FAKE_PI_SCRIPT;
    }
  });

  it.runIf(existsSync("/proc/self/environ"))(
    "kills detached processes that ignore SIGTERM, grandchildren included, then removes the dir",
    async () => {
      const iso = isolate();
      writeFileSync(join(iso.dir, "file"), "x");
      const pid = await leakDetached(iso.env, iso.dir);
      expect(alive(pid)).toBe(true);
      expect(markedPids(iso.id)).toContain(pid);

      await iso.cleanup();
      await eventually(() => !alive(pid));
      expect(existsSync(iso.dir)).toBe(false);
    },
  );

  it.runIf(existsSync("/proc/self/environ"))(
    "kills only its own processes, never another isolation's or this one",
    async () => {
      const mine = isolate();
      const theirs = isolate();
      const other = await leakDetached(theirs.env, theirs.dir);
      try {
        await mine.cleanup();
        expect(alive(other)).toBe(true);
        expect(alive(process.pid)).toBe(true);
      } finally {
        await theirs.cleanup();
      }
      await eventually(() => !alive(other));
    },
  );

  it("is safe to clean up twice", async () => {
    const iso = isolate();
    await Promise.all([iso.cleanup(), iso.cleanup()]);
    await iso.cleanup();
    expect(existsSync(iso.dir)).toBe(false);
  });
});
