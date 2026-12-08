import { describe, expect, it } from "vitest";
import { CONTENT_HASH_ALGORITHM, contentHash, isContentHash } from "../src/index.ts";

describe("content hashes", () => {
  it("are sha384 in lowercase hex, behind the algorithm's name", async () => {
    // The published SHA-384 test vector for "abc" (FIPS 180-2, appendix D).
    const hash = await contentHash(new TextEncoder().encode("abc"));
    expect(hash).toBe(
      "sha384-cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
    );
    expect(hash.startsWith(`${CONTENT_HASH_ALGORITHM}-`)).toBe(true);
    expect(isContentHash(hash)).toBe(true);
  });

  it("hash only the view's own bytes", async () => {
    const backing = new TextEncoder().encode("xxabcxx");
    expect(await contentHash(backing.subarray(2, 5))).toBe(
      await contentHash(new TextEncoder().encode("abc")),
    );
  });

  it("refuse other algorithms, upper case and truncated digests", () => {
    expect(isContentHash(`sha256-${"0".repeat(64)}`)).toBe(false);
    expect(isContentHash(`sha384-${"A".repeat(96)}`)).toBe(false);
    expect(isContentHash(`sha384-${"0".repeat(95)}`)).toBe(false);
    expect(isContentHash(42)).toBe(false);
  });
});
