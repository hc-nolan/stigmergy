import { CLAUDE_FRAME_TYPES, CLAUDE_INPUT_TYPES } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import { ClaudeHost, type QueryHandle } from "../src/host/host.ts";

// ADR 0032's contract, held from both ends: the fake companion the hub's tests drive and the real
// companion must write the same vocabulary, or the translator is written against something the
// other half never sends. A frame outside this list is a change, not an accident.

type Json = Record<string, unknown>;

/** The SDK's own permission callback, as the companion passes it into the options. */
type CanUseTool = (tool: string, input: Json, options: Json) => Promise<Json>;

/**
 * A query that yields no records and answers no controls: this file only sends frames in, and reads
 * what came out. The permission callback is wired through, because a card is one of the frames.
 */
class SilentQuery implements QueryHandle {
  readonly #canUseTool: CanUseTool;

  constructor(options: Json) {
    this.#canUseTool = options.canUseTool as CanUseTool;
  }

  async next(): Promise<IteratorResult<Json>> {
    // Never resolves while the test runs: a real query ends when the CLI exits, and this one is only
    // here to keep the consumer waiting.
    return new Promise<IteratorResult<Json>>(() => undefined);
  }

  [Symbol.asyncIterator](): AsyncIterator<Json> {
    return this;
  }

  permission(tool: string, input: Json): Promise<Json> {
    return this.#canUseTool(tool, input, {});
  }

  async interrupt(): Promise<unknown> {
    return null;
  }

  async setModel(): Promise<void> {}

  async setPermissionMode(): Promise<void> {}

  async supportedModels(): Promise<unknown[]> {
    return [];
  }

  async supportedCommands(): Promise<unknown[]> {
    return [];
  }

  async getContextUsage(): Promise<unknown> {
    return null;
  }

  async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(): Promise<unknown> {
    return null;
  }
}

async function companion(options: { skillExpansion?: () => Promise<string | undefined> } = {}) {
  const frames: Json[] = [];
  let query: SilentQuery | undefined;
  const host = new ClaudeHost({
    cwd: "/tmp/project",
    ...options,
    out: (line) => frames.push(JSON.parse(line) as Json),
    query: (sdkOptions) => {
      query = new SilentQuery(sdkOptions);
      return query;
    },
  });
  await host.start();
  if (query === undefined) throw new Error("the query was never created");
  return { host, query, frames, types: () => frames.map((frame) => String(frame.type)) };
}

/** Every frame the companion can be made to write, given a scripted sequence of inputs. */
async function everyFrame(): Promise<string[]> {
  const named = await companion({ skillExpansion: async () => "expanded" });
  named.host.onFrame({ type: "prompt", content: "hello" });
  named.host.onFrame({ type: "request", id: "r", method: "models", params: {} });
  const held = named.query.permission("Bash", { command: "ls" });
  await new Promise((done) => setTimeout(done, 20));
  const id = String(named.frames.find((frame) => frame.type === "permission_request")?.id);
  named.host.onFrame({ type: "permission_response", id, decision: "allow" });
  await held;
  await new Promise((done) => setTimeout(done, 20));
  return named.types();
}

describe("the frames a companion writes", () => {
  it("stays inside the vocabulary the fake companion and the hub's tests share", async () => {
    const types = await everyFrame();
    const known = new Set<string>(CLAUDE_FRAME_TYPES);

    expect(types.length).toBeGreaterThan(0);
    for (const type of types) expect(known.has(type), `unknown frame: ${type}`).toBe(true);
  });

  it("reads only the frames the hub sends it", async () => {
    const types = await everyFrame();
    // The input vocabulary is the other half of the contract: a frame the hub sends and the
    // companion silently ignores is a control the operator was shown and could not use.
    expect(new Set(CLAUDE_INPUT_TYPES)).toEqual(
      new Set(["prompt", "permission_response", "request"]),
    );
    expect(types).toContain("response");
  });

  it("keeps the SDK's own record types in the list, because they are forwarded untouched", () => {
    for (const type of ["system", "stream_event", "assistant", "user", "result"]) {
      expect(CLAUDE_FRAME_TYPES).toContain(type);
    }
  });
});
