import { describe, expect, it } from "vitest";
import {
  ClaudeHost,
  DEFERRED_BUILTINS_PROMPT,
  type HostOptions,
  type QueryHandle,
} from "../src/host/host.ts";

// The companion against a fake query: the protocol and nothing else. No test here spawns the SDK,
// touches an API key or costs a turn (AGENTS.md § Tests), which is why `query` is an option rather
// than an import.

type Json = Record<string, unknown>;

/** One thing that happened, so ordering can be asserted rather than assumed. */
interface Step {
  at: number;
  type: string;
  [key: string]: unknown;
}

/** Where a test writes what happened, so ordering is asserted rather than assumed. */
type Trace = (step: Json) => void;

/** The SDK's own permission callback, as the companion passes it into the options. */
type CanUseTool = (tool: string, input: Json, options: Json) => Promise<Json>;

/**
 * A query as the CLI presents one: an async iterable of records, control methods, and a callback
 * the CLI calls before it runs a tool. Records appear only when the test pushes one, so every
 * ordering question has exactly one answer.
 */
class FakeQuery implements QueryHandle {
  readonly options: Json;
  /** What the companion pushed into the input stream, in order. */
  readonly input: Json[] = [];
  readonly #trace: Trace;
  readonly #queue: Json[] = [];
  readonly #waiters: ((message: Json | null) => void)[] = [];
  readonly #canUseTool: CanUseTool;
  readonly #prompt: AsyncIterable<Json>;
  #pumping = false;
  #ended = false;
  #failure: Error | undefined;

  constructor(options: Json, prompt: AsyncIterable<Json>, trace: Trace) {
    this.options = options;
    this.#trace = trace;
    this.#prompt = prompt;
    this.#canUseTool = options.canUseTool as CanUseTool;
  }

  /**
   * The CLI pulls the input stream. Started on the first pull rather than in the constructor, so the
   * pump cannot see a half-built query. Recording what it pulls is how "the first prompt went
   * straight in" becomes an assertion instead of a hope.
   */
  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    void (async () => {
      for await (const message of this.#prompt) {
        this.input.push(message);
        this.#trace({ type: "prompt_pushed" });
      }
      this.#trace({ type: "input_closed" });
    })();
  }

  /** Push one record as if the CLI had emitted it. */
  emit(message: Json): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(message);
    else this.#queue.push(message);
  }

  /** End the iterable, as the CLI does when it exits. */
  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) waiter(null);
  }

  /** Throw where the CLI would throw: a failed auth, a dead subprocess. */
  fail(error: Error): void {
    this.#failure = error;
    for (const waiter of this.#waiters.splice(0)) waiter(null);
  }

  /** Behave like `canUseTool`: the CLI blocks here until the host resolves. */
  async permission(tool: string, input: Json, options: Json = {}): Promise<Json> {
    const result = await this.#canUseTool(tool, input, options);
    this.#trace({ type: "tool_resolved", result });
    return result;
  }

  async next(): Promise<IteratorResult<Json>> {
    this.#pump();
    if (this.#failure !== undefined) throw this.#failure;
    const queued = this.#queue.shift();
    if (queued !== undefined) return { value: queued, done: false };
    if (this.#ended) return { value: undefined, done: true };
    const message = await new Promise<Json | null>((done) => this.#waiters.push(done));
    if (this.#failure !== undefined) throw this.#failure;
    return message === null ? { value: undefined, done: true } : { value: message, done: false };
  }

  [Symbol.asyncIterator](): AsyncIterator<Json> {
    return this;
  }

  async interrupt(): Promise<unknown> {
    this.#trace({ type: "interrupted" });
    return null;
  }

  async setModel(model?: string): Promise<void> {
    this.#trace({ type: "set_model", model });
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.#trace({ type: "set_mode", mode });
  }

  async supportedModels(): Promise<unknown[]> {
    return [{ value: "opus", displayName: "Opus" }];
  }

  async supportedCommands(): Promise<unknown[]> {
    return [{ name: "demo", description: "A demo skill" }];
  }

  async getContextUsage(): Promise<unknown> {
    return { totalTokens: 10, maxTokens: 100 };
  }

  async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(): Promise<unknown> {
    return { windows: [] };
  }
}

interface Driver {
  host: ClaudeHost;
  query: FakeQuery;
  /** Frames the companion wrote, in order. */
  frames: Json[];
  /** Everything that happened, frames and query-side effects, in one ordered list. */
  steps: Step[];
  /** The frame types written so far. */
  types(): string[];
  /** Wait until `predicate` is true, or fail with the frames so far. */
  until(predicate: () => boolean, what?: string): Promise<void>;
  /** The ordered step types, for the questions that are about ordering. */
  order(): string[];
}

async function drive(options: Partial<HostOptions> = {}): Promise<Driver> {
  const frames: Json[] = [];
  const steps: Step[] = [];
  // `steps` is everything that happened, in order; `frames` is only what the companion wrote, so a
  // query-side effect (a mode switch, a resolution) never passes for a frame.
  const trace: Trace = (step) => {
    steps.push({ at: steps.length, ...step } as Step);
  };

  let query: FakeQuery | undefined;
  const host = new ClaudeHost({
    cwd: "/tmp/project",
    ...options,
    out: (line) => {
      const frame = JSON.parse(line) as Json;
      frames.push(frame);
      trace(frame);
    },
    query: (sdkOptions, prompt) => {
      query = new FakeQuery(sdkOptions, prompt, trace);
      return query;
    },
  });
  await host.start();
  if (query === undefined) throw new Error("the query was never created");

  const driver: Driver = {
    host,
    query,
    frames,
    steps,
    types: () => frames.map((frame) => String(frame.type)),
    order: () => steps.map((step) => String(step.type)),
    async until(predicate, what = "the expected frames") {
      for (let turn = 0; turn < 500; turn += 1) {
        if (predicate()) return;
        await new Promise((done) => setTimeout(done, 2));
      }
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(frames)}`);
    },
  };
  return driver;
}

const tick = (): Promise<void> => new Promise((done) => setImmediate(done));

describe("starting the query", () => {
  it("gives the CLI the deferred-builtins line, then what the hub sent", async () => {
    const driver = await drive({ appendSystemPrompt: ["the memory line"] });

    const prompt = String(driver.query.options.appendSystemPrompt);
    expect(prompt.startsWith(DEFERRED_BUILTINS_PROMPT)).toBe(true);
    expect(prompt.endsWith("the memory line")).toBe(true);
    expect(driver.query.options.permissionMode).toBe("default");
  });

  it("passes the MCP config as a path, never as inline servers", async () => {
    const driver = await drive({ mcpConfig: "/state/mcp/session.json" });

    expect(driver.query.options.extraArgs).toMatchObject({
      "mcp-config": "/state/mcp/session.json",
      "replay-user-messages": null,
    });
    expect(driver.query.options.mcpServers).toBeUndefined();
  });

  it("forks only from a resume, which is the only way the CLI takes it", async () => {
    const resumed = await drive({ resume: "abc" });
    expect(resumed.query.options).toMatchObject({ resume: "abc" });
    expect(resumed.query.options.forkSession).toBeUndefined();

    const forked = await drive({ resume: "abc", fork: true });
    expect(forked.query.options).toMatchObject({ resume: "abc", forkSession: true });
  });
});

describe("a turn", () => {
  it("pushes the first prompt before init arrives, because init needs a user record first", async () => {
    const driver = await drive();
    driver.host.onFrame({ type: "prompt", content: "hello" });
    await driver.until(() => driver.query.input.length === 1);

    expect(driver.query.input[0]).toMatchObject({
      type: "user",
      session_id: "",
      message: { role: "user", content: "hello" },
    });
    expect(driver.types()).toEqual(["turn_start"]);
  });

  it("forwards the CLI's records as they are, and settles the turn on the result", async () => {
    const driver = await drive();
    driver.host.onFrame({ type: "prompt", content: "hello" });
    driver.query.emit({ type: "system", subtype: "init", session_id: "s1", skills: ["demo"] });
    driver.query.emit({ type: "assistant", message: { role: "assistant", content: [] } });
    driver.query.emit({ type: "result", subtype: "success", result: "done" });
    await driver.until(() => driver.types().includes("agent_settled"));

    expect(driver.types()).toEqual([
      "turn_start",
      "system",
      "assistant",
      "result",
      "agent_settled",
    ]);
  });

  it("stays busy across a follow-up queued behind a running turn", async () => {
    const driver = await drive();
    driver.host.onFrame({ type: "prompt", content: "one" });
    // The CLI queues a message sent mid-turn for the next turn: two prompts, two results.
    driver.host.onFrame({ type: "prompt", content: "two" });
    driver.query.emit({ type: "result", subtype: "success" });
    await driver.until(() => driver.types().includes("result"));
    // Between the two turns the session is still working, so nothing may say idle here.
    expect(driver.types()).toEqual(["turn_start", "result"]);

    driver.query.emit({ type: "result", subtype: "success" });
    await driver.until(() => driver.types().includes("agent_settled"));
    expect(driver.types()).toEqual(["turn_start", "result", "result", "agent_settled"]);
  });

  it("says the agent ended, and stops answering afterwards", async () => {
    const driver = await drive();
    driver.query.end();
    await driver.until(() => driver.types().includes("host_exit"));

    expect(driver.types()).toEqual(["host_exit"]);
    driver.host.onFrame({ type: "prompt", content: "too late" });
    await tick();
    expect(driver.query.input).toHaveLength(0);
  });

  it("reports a query that threw as a host_error, before the exit", async () => {
    const driver = await drive();
    driver.query.fail(new Error("auth failed"));
    await driver.until(() => driver.types().includes("host_exit"));

    const error = driver.frames.find((frame) => frame.type === "host_error");
    expect(error).toMatchObject({ type: "host_error", message: "auth failed" });
    expect(driver.types().at(-1)).toBe("host_exit");
  });

  it("lets a caller wait for the last frame before the process exits", async () => {
    const driver = await drive();
    driver.query.end();
    await driver.host.settled();
    // `settled()` is what a stop path waits on before exiting, so nothing written here can be lost.
    expect(driver.types().at(-1)).toBe("host_exit");
  });

  it("calls onDone once the query is over, so the process does not linger", async () => {
    let done = 0;
    const driver = await drive({
      onDone: () => {
        done += 1;
      },
    });
    driver.query.end();
    await driver.until(() => done === 1);
    expect(driver.types()).toContain("host_exit");
  });
});

describe("a permission", () => {
  it("settles the card before it resolves the SDK's promise", async () => {
    const driver = await drive();
    const held = driver.query.permission("Bash", { command: "ls" });
    await driver.until(() => driver.frames.length === 1);

    const request = driver.frames[0] ?? {};
    expect(request).toMatchObject({ type: "permission_request", tool: "Bash" });
    driver.host.onFrame({ type: "permission_response", id: String(request.id), decision: "allow" });

    await expect(held).resolves.toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    // ADR 0032: the frame lands first, then the CLI hears. A client that attaches next drops a card
    // nothing waits on; the operator's transcript still records what was decided.
    const order = driver.order();
    expect(order.indexOf("permission_settled")).toBeLessThan(order.indexOf("tool_resolved"));
    expect(order.indexOf("permission_settled")).toBeGreaterThan(
      order.indexOf("permission_request"),
    );
  });

  it("carries the CLI's own suggestions back on allow-always", async () => {
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }] }];
    const driver = await drive();
    const held = driver.query.permission("Bash", { command: "ls" }, { suggestions });
    await driver.until(() => driver.frames.length === 1);

    driver.host.onFrame({
      type: "permission_response",
      id: String(driver.frames[0]?.id),
      decision: "allow-always",
    });
    await expect(held).resolves.toEqual({
      behavior: "allow",
      updatedInput: { command: "ls" },
      updatedPermissions: suggestions,
    });
  });

  it("denies in words the model reads, and never leaves the closure held", async () => {
    const driver = await drive();
    const held = driver.query.permission("Write", { file_path: "/etc/hosts" });
    await driver.until(() => driver.frames.length === 1);

    driver.host.onFrame({
      type: "permission_response",
      id: String(driver.frames[0]?.id),
      decision: "deny",
    });
    await expect(held).resolves.toEqual({
      behavior: "deny",
      message: "Denied by the operator",
    });
  });

  it("settles as aborted when the CLI gives up on the request itself", async () => {
    const controller = new AbortController();
    const driver = await drive();
    const held = driver.query.permission("Bash", { command: "ls" }, { signal: controller.signal });
    await driver.until(() => driver.frames.length === 1);

    controller.abort();
    await driver.until(() => driver.types().includes("permission_settled"));
    await expect(held).resolves.toEqual({ behavior: "deny", message: "request aborted" });
    expect(driver.frames.at(-1)).toMatchObject({ type: "permission_settled", decision: "aborted" });
  });

  it("settles at once when the CLI's signal was aborted before it asked", async () => {
    const driver = await drive();
    const controller = new AbortController();
    controller.abort();
    const held = driver.query.permission("Bash", { command: "ls" }, { signal: controller.signal });
    await driver.until(() => driver.types().includes("permission_settled"));

    // An already-aborted signal never fires, so a listener alone would leave the card and the
    // closure open for the life of the session.
    await expect(held).resolves.toEqual({ behavior: "deny", message: "request aborted" });
    expect(driver.frames.at(-1)).toMatchObject({ type: "permission_settled", decision: "aborted" });
  });

  it("runs the tool with the answer the card carried, which is how a question is answered", async () => {
    const driver = await drive();
    const input = {
      questions: [{ question: "Which?", header: "Pick", options: [{ label: "one" }] }],
    };
    const held = driver.query.permission("AskUserQuestion", input);
    await driver.until(() => driver.frames.length === 1);

    const answers = { "Which?": "one" };
    driver.host.onFrame({
      type: "permission_response",
      id: String(driver.frames[0]?.id),
      decision: "allow",
      updatedInput: { answers },
    });
    // The SDK's own shape: the tool's input, with the answers merged in. Not a second vocabulary.
    await expect(held).resolves.toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers },
    });
  });

  it("turns the card's index-keyed answer into the question text the CLI expects", async () => {
    const input = {
      questions: [
        {
          question: "Which database?",
          header: "Database",
          options: [{ label: "Postgres" }, { label: "SQLite" }],
        },
      ],
    };
    const driver = await drive();
    const held = driver.query.permission("AskUserQuestion", input);
    await driver.until(() => driver.frames.length === 1);

    // The hub's card answers by index — it carries no question text — so the companion, which holds
    // the questions, writes the CLI's shape back (ADR 0032).
    driver.host.onFrame({
      type: "permission_response",
      id: String(driver.frames[0]?.id),
      decision: "allow",
      updatedInput: { answers: { q0: "o1" } },
    });
    await expect(held).resolves.toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Which database?": "SQLite" } },
    });
  });

  it("cancels every open card on an interrupt, and leaves the turn's end to its result", async () => {
    const driver = await drive();
    driver.host.onFrame({ type: "prompt", content: "run something" });
    const held = driver.query.permission("Bash", { command: "ls" });
    await driver.until(() => driver.frames.length === 2);

    driver.host.onFrame({ type: "request", id: "r1", method: "interrupt", params: {} });
    await expect(held).resolves.toEqual({ behavior: "deny", message: "Denied by the operator" });
    await driver.until(() => driver.types().includes("response"));
    expect(driver.frames.filter((frame) => frame.type === "permission_settled")).toHaveLength(1);
    // The interrupted turn is over when the CLI says so, not when the interrupt lands: a prompt
    // queued behind it is a turn of its own and the session is still working.
    expect(driver.types()).not.toContain("agent_settled");

    driver.query.emit({ type: "result", subtype: "error_during_execution" });
    await driver.until(() => driver.types().includes("agent_settled"));
    expect(driver.frames.at(-1)).toMatchObject({ type: "agent_settled" });
  });

  it("stays busy when a steer interrupts one turn to start another", async () => {
    const driver = await drive();
    driver.host.onFrame({ type: "prompt", content: "first" });
    // `steer` is interrupt-then-prompt (ADR 0032), and the companion reads frames in the order the
    // hub wrote them.
    driver.host.onFrame({ type: "request", id: "steer", method: "interrupt", params: {} });
    driver.host.onFrame({ type: "prompt", content: "instead" });
    driver.query.emit({ type: "result", subtype: "error_during_execution" });
    await driver.until(() => driver.types().filter((type) => type === "result").length === 1);

    // The steered turn has not reported yet, so the session is not idle: a reap here would kill it.
    expect(driver.types()).not.toContain("agent_settled");

    driver.query.emit({ type: "result", subtype: "success" });
    await driver.until(() => driver.types().includes("agent_settled"));
    expect(driver.types().filter((type) => type === "turn_start")).toHaveLength(1);
  });

  it("refuses a request that arrives after the session closed", async () => {
    const driver = await drive();
    driver.query.end();
    await driver.until(() => driver.types().includes("host_exit"));

    await expect(driver.query.permission("Bash", {})).resolves.toEqual({
      behavior: "deny",
      message: "session closed",
    });
  });
});

describe("a request from the hub", () => {
  it("answers each control with a response frame, ok or refused", async () => {
    const driver = await drive();
    const ask = async (method: string, params: Json = {}): Promise<Json | undefined> => {
      const before = driver.frames.length;
      driver.host.onFrame({ type: "request", id: method, method, params });
      await driver.until(() => driver.frames.length > before, `a response to ${method}`);
      return driver.frames.at(-1);
    };

    expect(await ask("models")).toMatchObject({ ok: true });
    expect((await ask("commands"))?.result).toEqual([
      { name: "demo", description: "A demo skill" },
    ]);
    expect(await ask("context")).toMatchObject({ ok: true });
    expect(await ask("limits")).toMatchObject({ ok: true, result: { windows: [] } });
    expect(await ask("setModel", { value: "opus" })).toMatchObject({ ok: true });
    expect(await ask("setPermissionMode", { mode: "plan" })).toMatchObject({ ok: true });
    expect(driver.order()).toContain("set_mode");
    expect(await ask("nonsense")).toMatchObject({
      ok: false,
      error: "unknown request: nonsense",
    });
  });

  it("refuses a mode the CLI never heard of, rather than guessing one", async () => {
    const driver = await drive();
    driver.host.onFrame({
      type: "request",
      id: "m",
      method: "setPermissionMode",
      params: { mode: "" },
    });
    await driver.until(() => driver.frames.length === 1);

    expect(driver.frames[0]).toMatchObject({
      type: "response",
      ok: false,
      error: "unknown permission mode: ",
    });
  });
});

describe("a skill's expansion", () => {
  it("waits for the transcript read, then writes the skill", async () => {
    const driver = await drive({
      skillExpansion: async () => "# Demo\n\nDo the demo thing.",
    });
    driver.query.emit({ type: "system", subtype: "init", session_id: "s1", skills: ["demo"] });
    await driver.until(() => driver.types().includes("system"));
    // The CLI echoes the prompt back: the only place an invocation shows up in the stream.
    driver.query.emit({
      type: "user",
      isReplay: true,
      uuid: "u1",
      session_id: "s1",
      message: { role: "user", content: "<command-name>/demo</command-name>" },
    });
    await driver.until(() => driver.types().includes("skill"));

    expect(driver.frames.at(-1)).toMatchObject({
      type: "skill",
      name: "demo",
      text: "# Demo\n\nDo the demo thing.",
      session_id: "s1",
    });
  });

  it("costs its own slot and nothing behind it when the expansion never arrives", async () => {
    let resolved: ((text: string | undefined) => void) | undefined;
    const driver = await drive({
      skillWaitMs: 5,
      skillExpansion: () =>
        new Promise<string | undefined>((done) => {
          resolved = done;
        }),
    });
    driver.query.emit({ type: "system", subtype: "init", session_id: "s1", skills: ["demo"] });
    await driver.until(() => driver.types().includes("system"));
    driver.query.emit({
      type: "user",
      isReplay: true,
      uuid: "u1",
      message: { role: "user", content: "<command-name>/demo</command-name>" },
    });
    driver.query.emit({ type: "assistant", message: { role: "assistant", content: [] } });

    // The cap releases the queue: the answer behind the lookup is written despite the lookup.
    await driver.until(() => driver.types().includes("assistant"), "the answer behind the lookup");
    expect(driver.types()).not.toContain("skill");
    resolved?.(undefined);
  });

  it("ignores a command that is not one of the CLI's own skills", async () => {
    let looked = false;
    const driver = await drive({
      skillExpansion: async () => {
        looked = true;
        return "nope";
      },
    });
    driver.query.emit({ type: "system", subtype: "init", session_id: "s1", skills: [] });
    await driver.until(() => driver.types().includes("system"));
    driver.query.emit({
      type: "user",
      isReplay: true,
      uuid: "u1",
      message: { role: "user", content: "<command-name>/not-a-skill</command-name>" },
    });
    await tick();

    expect(looked).toBe(false);
    expect(driver.types()).not.toContain("skill");
  });
});
