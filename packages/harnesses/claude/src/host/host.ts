// The claude companion: the Agent SDK's `query()`, living under a relay instead of in the hub
// (ADR 0032).
//
// `query()` belongs to the process that created it, so a hub that owned it would end the turn on
// every deploy or adoption. This process owns it instead: the relay spawns it detached, it speaks
// JSON lines on stdin and stdout exactly as `pi --mode rpc` does, and its stdout is the session's
// raw log. Nothing above it can tell a companion from an agent, which is the point — the relay, the
// raw log, adoption, reindex and the exit record need no new case, and the translator reads frames
// it could have read from an agent.
//
//   claude-host --cwd <dir> [--mode <mode>] [--model <id>] [--mcp-config <path>]
//               [--resume <id> [--fork]] [--append-system-prompt <text>]...
//
// in   {type:"prompt", content}                 a string or Anthropic content blocks
//      {type:"permission_response", id, decision}   allow | allow-always | deny | cancelled
//      {type:"request", id, method, params}     interrupt, setModel, setPermissionMode, models,
//                                               commands, context, limits
// out  the SDK's own records (`system`, `stream_event`, `assistant`, `user`, `result`,
//      `rate_limit_event`) forwarded as they arrive, so a replayed record and a live one are the
//      same bytes
//      {type:"turn_start"} / {type:"agent_settled"}   the turn in flight, which the relay's busy
//                                               flag and the hub's idle sweep read
//      {type:"permission_request", id, tool, input, suggestions?}
//      {type:"permission_settled", id, decision}
//      {type:"response", id, ok, result|error}
//      {type:"skill", name, text, session_id}   a slash command's expanded SKILL.md
//      {type:"host_error", message} / {type:"host_exit"}
//
// Nothing here needs a client attached: a permission waits, the turn waits with it, and both are in
// the raw log for whichever client comes next.

import { randomUUID } from "node:crypto";
import {
  invokedSkill,
  SKILL_WAIT_MS,
  type SkillLookup,
  transcriptSkillExpansion,
} from "./transcript.ts";

type Json = Record<string, unknown>;

/**
 * Given to every claude session (v0.1's rule, kept because it is a fact about this harness and not
 * about Stigmergy). With tool search on, the CLI defers some built-ins behind `ToolSearch` without
 * naming them in its list of deferred tools, so the model sees no `Agent` tool anywhere, concludes
 * it cannot spawn a subagent, and works around a request for one with a background shell.
 */
export const DEFERRED_BUILTINS_PROMPT =
  "Some built-in tools are deferred behind ToolSearch and may be missing from both your tool list " +
  "and the list of deferred tools: Agent (subagents), AskUserQuestion and ListAgents among them. " +
  'They are available: load one with ToolSearch (query "select:Agent") before concluding it does not exist.';

/** The slice of the SDK query handle this companion drives. */
export type QueryHandle = AsyncIterable<unknown> & {
  interrupt?: () => Promise<unknown>;
  setModel?: (model?: string) => Promise<void>;
  setPermissionMode?: (mode: string) => Promise<void>;
  getContextUsage?: (options?: { detail?: "summary" | "full" }) => Promise<unknown>;
  supportedCommands?: () => Promise<unknown[]>;
  supportedModels?: () => Promise<unknown[]>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (options?: {
    skipBehaviors?: boolean;
  }) => Promise<unknown>;
};

/** How the query is created: the one seam a test replaces, so no test drives a real agent. */
export type QueryFactory = (options: Json, prompt: AsyncIterable<Json>) => QueryHandle;

export interface HostOptions {
  cwd: string;
  /** The permission mode to start in, from the CLI's own list. */
  mode?: string;
  /** The model the query starts on (an alias or a full id); absent is the CLI's default. */
  model?: string;
  resume?: string;
  fork?: boolean;
  /**
   * The session's MCP config, as a path (ADR 0032). The SDK's `mcpServers` option maps to an inline
   * `--mcp-config '<json>'`, which would put the bearer token in `ps`; the file refers to
   * `${STIGMERGY_MCP_TOKEN}` and the CLI expands it from the environment. `strictMcpConfig` is
   * deliberately not set, so the operator's own servers still load beside it.
   */
  mcpConfig?: string;
  /** Text for the append-system-prompt channel: the harness's own line, then whatever the hub sent. */
  appendSystemPrompt?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Where the frames go: one JSON line per frame. */
  out(line: string): void;
  /** Creates the query; `prompt` is the input stream this companion feeds messages into. */
  query: QueryFactory;
  /**
   * The query ended (the CLI exited, auth failed, it was killed). The companion has no work left: a
   * process that outlived its agent would keep a dead session adoptable, and every prompt sent to it
   * would queue behind a stream nobody reads.
   */
  onDone?(): void;
  /** Finds the expanded body of a skill invocation; defaults to reading the CLI's transcript. */
  skillExpansion?: SkillLookup;
  /** How long to hold output behind a skill lookup. Only a test sets this; the cap is 2 s. */
  skillWaitMs?: number;
}

const DECISION_ALLOW = "allow";
const DECISION_ALLOW_ALWAYS = "allow-always";

interface PendingPermission {
  resolve: (result: Json) => void;
  input: Json;
  suggestions?: unknown;
}

/**
 * The hub's side of a claude session, in a process of its own. Exported so a test can drive the
 * protocol against a fake query: spawning the real SDK would need an API key and a bill, and a test
 * must never drive a real agent.
 */
export class ClaudeHost {
  readonly #options: HostOptions;
  #query: QueryHandle | undefined;
  #mode: string;
  #sessionId: string | undefined;
  #queue: Json[] = [];
  #waiters: ((message: Json | null) => void)[] = [];
  #inputClosed = false;
  #closed = false;
  #busy = false;
  /**
   * Prompts this process has sent and the CLI has not reported a `result` for. One prompt is one
   * turn, and a message sent while a turn runs is queued by the CLI for the next one, so a single
   * boolean would report the session idle between them — which is exactly what the relay's reap and
   * the hub's idle sweep must not see while an agent is working (ADR 0032).
   */
  #outstanding = 0;
  readonly #pending = new Map<string, PendingPermission>();
  /** Skill names from `init`: only these slash commands have an expansion to wait for. */
  #skills = new Set<string>();
  /** Output held behind a pending skill lookup, so the skill lands before the reply it belongs to. */
  #outQueue: (Json | Promise<Json | undefined>)[] = [];
  #draining: Promise<void> | undefined;
  readonly #settled$: Promise<void>;
  #finish = (): void => {};

  constructor(options: HostOptions) {
    this.#options = options;
    this.#mode = options.mode ?? "default";
    this.#settled$ = new Promise((done) => {
      this.#finish = done;
    });
  }

  /** Start the query and pump its records out. Resolves once the query exists. */
  async start(): Promise<void> {
    const sdkOptions: Json = {
      cwd: this.#options.cwd,
      includePartialMessages: true,
      permissionMode: this.#mode,
      ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
      appendSystemPrompt: [
        DEFERRED_BUILTINS_PROMPT,
        ...(this.#options.appendSystemPrompt ?? []),
      ].join("\n\n"),
      canUseTool: (toolName: string, input: Json, options: Json) =>
        this.#canUseTool(toolName, input, options),
      // The CLI echoes each submitted prompt back (`isReplay`): the only place a skill invocation
      // shows up in the stream, and the key to its expansion.
      extraArgs: {
        "replay-user-messages": null,
        ...(this.#options.mcpConfig === undefined ? {} : { "mcp-config": this.#options.mcpConfig }),
      },
      ...(this.#options.resume === undefined ? {} : { resume: this.#options.resume }),
      ...(this.#options.resume !== undefined && this.#options.fork === true
        ? { forkSession: true }
        : {}),
      ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
    };
    this.#query = this.#options.query(sdkOptions, this.#inputStream());
    void this.#consume();
  }

  /** A frame from the hub, already parsed. */
  onFrame(frame: Json): void {
    const type = typeof frame.type === "string" ? frame.type : "";
    if (type === "prompt") {
      this.#prompt(frame.content);
      return;
    }
    if (type === "permission_response") {
      const id = typeof frame.id === "string" ? frame.id : "";
      const updated = frame.updatedInput;
      this.#settlePermission(
        id,
        typeof frame.decision === "string" ? frame.decision : "deny",
        isRecord(updated) ? updated : undefined,
      );
      return;
    }
    if (type === "request") void this.#onRequest(frame);
  }

  /** The relay is stopping us: give the CLI the chance to end its turn cleanly. */
  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const id of [...this.#pending.keys()]) this.#settlePermission(id, "cancelled");
    this.#endInput();
    try {
      await this.#query?.interrupt?.();
    } catch {
      // the CLI is already on its way out
    }
  }

  #emit(payload: Json | Promise<Json | undefined>): void {
    if (this.#outQueue.length === 0 && !(payload instanceof Promise)) {
      this.#options.out(JSON.stringify(payload));
      return;
    }
    this.#outQueue.push(payload);
    this.#draining ??= this.#drain();
  }

  async #drain(): Promise<void> {
    for (;;) {
      const next = this.#outQueue[0];
      if (next === undefined) break;
      let payload: Json | undefined;
      try {
        payload = await next;
      } catch {
        // A lookup that failed is not a frame: silence is what an expansion that never arrived
        // gets, and one bad entry must not wedge the queue behind it.
        payload = undefined;
      }
      this.#outQueue.shift();
      if (payload !== undefined) this.#options.out(JSON.stringify(payload));
    }
    this.#draining = undefined;
  }

  async #lookupSkill(name: string, uuid: string, sessionId: unknown): Promise<Json | undefined> {
    const session =
      typeof sessionId === "string" && sessionId.length > 0 ? sessionId : this.#sessionId;
    if (session === undefined || session.length === 0) return undefined;
    const find = this.#options.skillExpansion ?? transcriptSkillExpansion;
    // Raced with the cap rather than trusting the lookup to keep it: an injected or wedged lookup
    // must cost its own slot in the output queue and nothing behind it (ADR 0032).
    const find$ = find(session, this.#options.cwd, uuid);
    const capped$ = find$.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), this.#options.skillWaitMs ?? SKILL_WAIT_MS);
      timer.unref?.();
    });
    try {
      const text = await Promise.race([capped$, deadline]);
      return text === undefined ? undefined : { type: "skill", name, text, session_id: session };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Resolves once the query is over and everything it wrote has been handed to the transport. */
  settled(): Promise<void> {
    return this.#settled$;
  }

  /** The turn in flight, as this process knows it: the relay reaps on these two frames. */
  #setBusy(busy: boolean): void {
    if (this.#busy === busy) return;
    this.#busy = busy;
    this.#emit({ type: busy ? "turn_start" : "agent_settled" });
  }

  #prompt(content: unknown): void {
    if (this.#closed) return;
    this.#outstanding += 1;
    // Straight through: in streaming-input mode the CLI emits `system/init` only *after* it has a
    // user record, so waiting for the id it carries stalled every first turn for the whole timeout.
    // An empty `session_id` is accepted, and the id from `init` is what the records after it carry.
    this.#setBusy(true);
    this.#push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.#sessionId ?? "",
    });
  }

  #push(message: Json): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(message);
    else this.#queue.push(message);
  }

  #nextMessage(): Promise<Json | null> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.#inputClosed) return Promise.resolve(null);
    return new Promise((done) => this.#waiters.push(done));
  }

  #endInput(): void {
    this.#inputClosed = true;
    for (const waiter of this.#waiters.splice(0)) waiter(null);
  }

  #inputStream(): AsyncIterable<Json> {
    const self = this;
    return (async function* generate() {
      for (;;) {
        const next = await self.#nextMessage();
        if (next === null) return;
        yield next;
      }
    })();
  }

  /** The records the adapter used to read from the iterator in-process. */
  async #consume(): Promise<void> {
    const query = this.#query;
    if (query === undefined) {
      this.#finish();
      return;
    }
    try {
      for await (const message of query as unknown as AsyncIterable<Json>) {
        this.#onMessage(message);
      }
    } catch (error) {
      if (!this.#closed) {
        this.#emit({
          type: "host_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      // The CLI is gone: nothing can be prompted any more, so a prompt must be refused rather than
      // queued, and the process must not linger (see `onDone`).
      this.#closed = true;
      for (const id of [...this.#pending.keys()]) this.#settlePermission(id, "cancelled");
      this.#endInput();
      this.#outstanding = 0;
      this.#setBusy(false);
      this.#emit({ type: "host_exit" });
      await this.#draining;
      this.#finish();
      this.#options.onDone?.();
    }
  }

  #onMessage(message: Json): void {
    if (message === null || typeof message !== "object") return;
    if (message.type === "system" && typeof message.session_id === "string") {
      this.#sessionId = message.session_id;
    }
    if (message.type === "system" && message.subtype === "init" && Array.isArray(message.skills)) {
      this.#skills = new Set(
        message.skills.filter((name): name is string => typeof name === "string"),
      );
    }
    if (message.type === "user" && message.isReplay === true) {
      // Our own prompt coming back: the client already drew it. A skill command is the exception —
      // the CLI expands it into the SKILL.md the model reads, but that record never reaches the
      // stream (it is `isMeta`), only the transcript.
      const name = invokedSkill(message.message);
      if (name !== undefined && this.#skills.has(name) && typeof message.uuid === "string") {
        this.#emit(this.#lookupSkill(name, message.uuid, message.session_id));
      }
      return;
    }
    // Forwarded as-is: the translator speaks the SDK's vocabulary, so a replayed record and a live
    // one are the same bytes.
    this.#emit(message);
    if (message.type === "result") {
      // One `result` is one turn ending. A follow-up queued behind it is a turn of its own, so the
      // session stays busy rather than blinking idle between two records the CLI sent back to back.
      this.#outstanding = Math.max(0, this.#outstanding - 1);
      this.#setBusy(this.#outstanding > 0);
    }
  }

  async #onRequest(frame: Json): Promise<void> {
    const id = typeof frame.id === "string" ? frame.id : "";
    const method = typeof frame.method === "string" ? frame.method : "";
    const params = (frame.params ?? {}) as Json;
    try {
      const result = await this.#handleRequest(method, params);
      this.#emit({ type: "response", id, ok: true, result: result ?? null });
    } catch (error) {
      this.#emit({
        type: "response",
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #handleRequest(method: string, params: Json): Promise<unknown> {
    const query = this.#query;
    if (query === undefined) throw new Error("this Claude session is not ready");
    switch (method) {
      case "interrupt":
        await query.interrupt?.();
        for (const id of [...this.#pending.keys()]) this.#settlePermission(id, "cancelled");
        // The interrupted turn is accounted for by its own `result`, so nothing is zeroed here: a
        // prompt already queued behind it (`steer` writes the interrupt and the prompt together) is a
        // turn of its own, and reporting the session idle while it runs is the state the relay's reap
        // and the hub's sweep must never see.
        this.#setBusy(this.#outstanding > 0);
        return null;
      case "setModel": {
        const value = typeof params.value === "string" ? params.value : "";
        if (query.setModel === undefined)
          throw new Error("this Claude session cannot switch models");
        await query.setModel(value);
        return null;
      }
      case "setPermissionMode": {
        const mode = params.mode;
        if (typeof mode !== "string" || mode.length === 0) {
          throw new Error(`unknown permission mode: ${String(mode)}`);
        }
        if (query.setPermissionMode === undefined) {
          throw new Error("this Claude session cannot change permission mode");
        }
        await query.setPermissionMode(mode);
        return null;
      }
      case "models":
        return query.supportedModels === undefined ? [] : await query.supportedModels();
      case "commands":
        return query.supportedCommands === undefined ? [] : await query.supportedCommands();
      case "context":
        return (await query.getContextUsage?.({ detail: "summary" })) ?? null;
      case "limits":
        // The plan's usage windows behind /usage. Experimental in the SDK, so a missing method
        // answers null and the translator falls back to the stream's own `rate_limit_event`.
        return (
          (await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({
            skipBehaviors: true,
          })) ?? null
        );
      default:
        throw new Error(`unknown request: ${method}`);
    }
  }

  async #canUseTool(toolName: string, input: Json, options: Json): Promise<Json> {
    if (this.#closed) return { behavior: "deny", message: "session closed" };
    const id = randomUUID();
    const suggestions = options.suggestions;
    const pending = new Promise<Json>((done) => {
      this.#pending.set(id, {
        resolve: done,
        input,
        ...(suggestions === undefined ? {} : { suggestions }),
      });
    });
    this.#emit({
      type: "permission_request",
      id,
      tool: toolName,
      input,
      ...(Array.isArray(suggestions) ? { suggestions } : {}),
    });

    // The CLI aborted the request on its own (an interrupt, a turn that ended): answer it, or the
    // closure is held for the life of the session. Checked as well as subscribed, because a signal
    // that was already aborted when the callback was called never fires and would leave the card and
    // the closure both open for ever.
    const signal = options.signal as AbortSignal | undefined;
    const aborted = (): void => {
      const entry = this.#pending.get(id);
      if (entry === undefined) return;
      this.#pending.delete(id);
      this.#emit({ type: "permission_settled", id, decision: "aborted" });
      entry.resolve({ behavior: "deny", message: "request aborted" });
    };
    if (signal?.aborted === true) aborted();
    else signal?.addEventListener("abort", aborted, { once: true });
    return pending;
  }

  /**
   * `updated` is the card's answer in the SDK's own shape: the input the tool runs with, merged over
   * what it asked. It is how an `AskUserQuestion` is answered — `{...input, answers}` — and there is
   * deliberately no second vocabulary for it.
   */
  #settlePermission(id: string, decision: string, updated?: Json): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    let input = updated === undefined ? pending.input : { ...pending.input, ...updated };
    // An answer arrives keyed by the card's own indices — `q0: "o1,o2"` — because that is what the
    // hub's question card carries. The CLI wants question text to answer, so it is rewritten here,
    // where the questions are (ADR 0032).
    const answers = input.answers;
    if (isRecord(answers)) input = { ...input, answers: answersFor(pending.input, answers) };
    let result: Json;
    if (decision === DECISION_ALLOW) {
      result = { behavior: "allow", updatedInput: input };
    } else if (decision === DECISION_ALLOW_ALWAYS) {
      result = {
        behavior: "allow",
        updatedInput: input,
        ...(pending.suggestions === undefined ? {} : { updatedPermissions: pending.suggestions }),
      };
    } else {
      result = { behavior: "deny", message: "Denied by the operator" };
    }
    // Told first (ADR 0032): a client that attaches later can skip a card nothing waits on.
    this.#emit({ type: "permission_settled", id, decision });
    pending.resolve(result);
  }
}

/**
 * The card's index-keyed answer as the CLI's own shape: question text to answer, several labels
 * separated by a comma, free text as itself. A key that is already question text passes through.
 */
function answersFor(cardInput: Json, answers: Json): Record<string, string> {
  const questions = Array.isArray(cardInput.questions) ? (cardInput.questions as Json[]) : [];
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    if (typeof value !== "string") continue;
    const keyed = /^q(\d+)$/.exec(key);
    const question = keyed === null ? undefined : questions[Number(keyed[1])];
    const text =
      typeof question?.question === "string" ? question.question : keyed === null ? key : undefined;
    if (text === undefined || text.length === 0) continue;
    const options = Array.isArray(question?.options) ? (question.options as Json[]) : [];
    const labels = value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => {
        const option = /^o(\d+)$/.exec(part);
        if (option === null) return part;
        const chosen = options[Number(option[1])];
        return typeof chosen?.label === "string" ? chosen.label : part;
      });
    if (labels.length > 0) out[text] = labels.join(", ");
  }
  return out;
}

/** A JSON object, which is what an `updatedInput` has to be to merge into a tool's input. */
function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
