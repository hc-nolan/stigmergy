// Installing a harness's companion on the host (ADR 0032).
//
// The hub holds the bundle, so the hub is the party that hashes it and names the hash a host should
// run: `companion: {name, hash}` on a spawn spec, after `companion.install` has put the bytes there.
// A hash is an identity, so an installation is per name and hash and an installed bundle is
// immutable: a rebuild is a new installation under a new hash, and a running session keeps the one
// its argv already names (G7).
//
// Nothing here knows a harness. A harness that has no companion installs nothing, and one whose
// bundle this build cannot read is refused before a session row exists, rather than spawned into a
// relay that would fail with no explanation.

import {
  type ContentHash,
  chunkBytes,
  contentHash,
  type Harness,
  type HostdParams,
  type HostdResult,
} from "@stigmergy-dev/protocol";

/** The one host operation installing a companion needs. `HostdClient` satisfies it. */
export interface CompanionInstallHost {
  request(
    op: "companion.install",
    params: HostdParams<"companion.install">,
  ): { result: Promise<HostdResult<"companion.install">> };
}

/** What a spawn spec carries when the agent runs under a companion. */
export interface CompanionRef {
  name: string;
  hash: ContentHash;
}

export class Companions {
  readonly #host: CompanionInstallHost;
  /** Installations by name and hash: the same bytes are sent once, however many sessions want them. */
  readonly #installed = new Map<string, Promise<CompanionRef>>();

  constructor(host: CompanionInstallHost) {
    this.#host = host;
  }

  /**
   * Why this build cannot ship `harness`'s companion, or `undefined` when it can. A client has to be
   * told this before it offers the harness: a session started with no companion has nothing in front
   * of its argv, and a harness that only works after someone runs a build is not installed (ADR 0032).
   */
  cannotShip(harness: Harness): string | undefined {
    if (harness.companion === undefined) return undefined;
    try {
      harness.companion.bundle();
      return undefined;
    } catch (error) {
      return describe(error);
    }
  }

  /**
   * Put `harness`'s companion on the host and say what to attach to the spawn, or nothing when the
   * harness has none. The bytes are read and hashed here, so a host is only ever told a hash this hub
   * computed from the file it actually sent.
   */
  async ensure(harness: Harness): Promise<CompanionRef | undefined> {
    const companion = harness.companion;
    if (companion === undefined) return undefined;
    const bytes = companion.bundle();
    const hash = await contentHash(bytes);
    const key = `${companion.name}\u0000${hash}`;
    const known = this.#installed.get(key);
    if (known !== undefined) return known;
    const install = this.#install(companion.name, hash, bytes);
    this.#installed.set(key, install);
    // A refused install is not remembered: the next spawn tries again, rather than inheriting a
    // failure from a host that may since have been replaced.
    void install.catch(() => this.#installed.delete(key));
    return install;
  }

  /**
   * Forget an installation. Called when a host says it does not have one this hub thought it had
   * installed — a wiped state directory, or a host that was replaced under a running hub — so the
   * next spawn re-sends the bytes instead of inheriting that failure for the process's life.
   */
  forget(companion: CompanionRef): void {
    this.#installed.delete(`${companion.name}\u0000${companion.hash}`);
  }

  /** One bundle in `companion.install` chunks, in order, as hostd requires them. */
  async #install(name: string, hash: ContentHash, bytes: Uint8Array): Promise<CompanionRef> {
    const chunks = chunkBytes(bytes);
    for (const [index, chunk] of chunks.entries()) {
      await this.#host.request("companion.install", {
        name,
        hash,
        index,
        last: index === chunks.length - 1,
        encoding: "base64",
        chunk: Buffer.from(chunk).toString("base64"),
      }).result;
    }
    return { name, hash };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
