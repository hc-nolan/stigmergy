// The hub's half of a harness companion (ADR 0032): the bytes go to the host by hash, and the spawn
// names the hash the hub computed. Two properties matter and neither is visible from the outside:
// a hash is installed once, and a bundle this build cannot read is refused before a session exists.

import { existsSync } from "node:fs";
import { CLAUDE_COMPANION_FILE, claudeHarness } from "@stigmergy-dev/harness-claude";
import { piHarness } from "@stigmergy-dev/harness-pi";
import { type Harness, type HostdParams, MAX_CHUNK_BYTES } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { Companions } from "../src/companion.ts";

/** A host that records what it was sent, and can refuse one chunk. */
function stubHost() {
  const sent: HostdParams<"companion.install">[] = [];
  let refuse = false;
  return {
    sent,
    refuseNext(): void {
      refuse = true;
    },
    request(_op: "companion.install", params: HostdParams<"companion.install">) {
      if (refuse) {
        refuse = false;
        return { result: Promise.reject(new Error("the host went away")) };
      }
      sent.push(params);
      return { result: Promise.resolve({ stored: params.last }) };
    },
  };
}

/** A harness whose companion is whatever `bytes()` answers, and nothing else. */
function harnessWith(bytes: () => Uint8Array): Harness {
  return {
    ...piHarness,
    name: "fake",
    companion: { name: "fake", bundle: bytes },
  };
}

/** What the host was told, joined back into the bundle it would have written. */
function assembled(host: ReturnType<typeof stubHost>): Buffer {
  return Buffer.concat(host.sent.map((chunk) => Buffer.from(chunk.chunk, "base64")));
}

/** A bundle of `size` bytes that is not a run of the same byte, so a hash is a real one. */
function bundle(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = index % 251;
  return bytes;
}

describe("installing a companion", () => {
  it("sends nothing for a harness that runs its agent directly", async () => {
    const host = stubHost();
    expect(await new Companions(host).ensure(piHarness)).toBeUndefined();
    expect(host.sent).toEqual([]);
  });

  it("sends a bundle in order, and names it by the hash of the bytes it sent", async () => {
    const host = stubHost();
    const bytes = bundle(MAX_CHUNK_BYTES + 1);
    const ref = await new Companions(host).ensure(harnessWith(() => bytes));

    expect(host.sent).toHaveLength(2);
    expect(host.sent.map((chunk) => chunk.index)).toEqual([0, 1]);
    // Only the last chunk says last: hostd compares the whole bundle's hash when it arrives.
    expect(host.sent.map((chunk) => chunk.last)).toEqual([false, true]);
    expect(host.sent.every((chunk) => chunk.encoding === "base64")).toBe(true);
    expect(host.sent.every((chunk) => chunk.name === "fake")).toBe(true);

    expect(assembled(host).equals(Buffer.from(bytes))).toBe(true);
    expect(ref?.hash).toMatch(/^sha384-[0-9a-f]{96}$/);
    expect(new Set(host.sent.map((chunk) => chunk.hash))).toEqual(new Set([ref?.hash]));
  });

  it("installs a hash once, however many sessions ask for it", async () => {
    const host = stubHost();
    const companions = new Companions(host);
    const harness = harnessWith(() => bundle(64));
    const [first, second] = await Promise.all([
      companions.ensure(harness),
      companions.ensure(harness),
    ]);

    expect(host.sent).toHaveLength(1);
    expect(first).toEqual(second);
  });

  it("installs again when the bytes change, because a rebuild is a new version", async () => {
    const host = stubHost();
    const companions = new Companions(host);
    const first = await companions.ensure(harnessWith(() => bundle(64)));
    const second = await companions.ensure(harnessWith(() => bundle(65)));

    expect(second?.hash).not.toBe(first?.hash);
    expect(host.sent.map((chunk) => chunk.hash)).toEqual([first?.hash, second?.hash]);
  });

  it("does not remember an install the host refused", async () => {
    const host = stubHost();
    const companions = new Companions(host);
    const harness = harnessWith(() => bundle(64));

    host.refuseNext();
    await expect(companions.ensure(harness)).rejects.toThrow(/went away/);
    const retried = await companions.ensure(harness);
    const again = await companions.ensure(harness);

    // The retry went out and the third call reused it: a failure is not cached, a success is.
    expect(retried).toEqual(again);
    expect(await companions.ensure(harness)).toEqual(again);
  });

  it("says why a harness cannot be shipped, and nothing when it can", () => {
    const companions = new Companions(stubHost());
    expect(companions.cannotShip(piHarness)).toBeUndefined();
    expect(companions.cannotShip(harnessWith(() => bundle(8)))).toBeUndefined();
    expect(
      companions.cannotShip(
        harnessWith(() => {
          throw new Error("the fake companion is not built here");
        }),
      ),
    ).toMatch(/not built here/);
  });

  it("hashes what it ships, so a hash it cannot check is never used", async () => {
    const host = stubHost();
    const ref = await new Companions(host).ensure(harnessWith(() => new Uint8Array(0)));
    // An empty bundle is one empty chunk, not nothing: hostd needs a `last` to store it.
    expect(host.sent).toHaveLength(1);
    expect(host.sent[0]).toMatchObject({ index: 0, last: true, chunk: "" });
    expect(ref?.hash).toMatch(/^sha384-[0-9a-f]{96}$/);
  });
});

describe("the claude harness's companion", () => {
  it("is the bundle the build writes, and its absence names the build", () => {
    // Both states are real: a clone has no `dist/` until `pnpm build:companions` runs, and CI runs
    // it. Either way the harness says which one this is, and a session started without one is
    // refused with the command that fixes it instead of a relay with nothing in front of its argv.
    const built = existsSync(CLAUDE_COMPANION_FILE);
    if (built) {
      const bytes = claudeHarness.companion?.bundle();
      expect(bytes?.length ?? 0).toBeGreaterThan(1_000);
    } else {
      expect(() => claudeHarness.companion?.bundle()).toThrow(/pnpm build:companions/);
    }
  });
});
