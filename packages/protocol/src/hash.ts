// Content hashes: the version of a hostd or companion bundle is the hash of its bytes, and hostd
// checks a companion bundle against its hash before storing it. See docs/decisions/0011.

/** The algorithm in use, as the prefix of every hash. A new algorithm is a new prefix. */
export const CONTENT_HASH_ALGORITHM = "sha384";

const CONTENT_HASH = /^sha384-[0-9a-f]{96}$/;

/** `sha384-<96 lowercase hex digits>`. Safe as part of a file name and a systemd unit name. */
export type ContentHash = `${typeof CONTENT_HASH_ALGORITHM}-${string}`;

export function isContentHash(value: unknown): value is ContentHash {
  return typeof value === "string" && CONTENT_HASH.test(value);
}

/** The content hash of some bytes. Web Crypto, so it runs in Node and in a browser alike. */
export async function contentHash(bytes: Uint8Array): Promise<ContentHash> {
  // A copy, so the digest gets a plain ArrayBuffer whatever backs the caller's view.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-384", new Uint8Array(bytes)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return `${CONTENT_HASH_ALGORITHM}-${hex}`;
}
