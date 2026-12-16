// What pi can do, as far as a client is concerned, and how the hub drives it (ADR 0023).
//
// Capabilities decide which controls show and nothing else: the client never branches on the
// harness's name (docs/architecture.md § Harness). The rest of this file maps the hub's commands
// onto pi's rpc frames, which is the half of a harness that lives on the hub.

import type {
  Capability,
  ClientCommand,
  CommandFrames,
  Harness,
  HarnessTranslator,
  ImageAttachment,
  Injection,
  Inventory,
  RelaySpec,
  SpawnRequest,
} from "@stigmergy-dev/protocol";
import { initialTranslateState, translate } from "./translate.ts";

export const PI_CAPABILITIES: readonly Capability[] = [
  "steer",
  "followUp",
  "abort",
  "permissions",
  "permissionModes",
  "models",
  "thinkingLevels",
  "fork",
  "resume",
  "slashCommands",
  "images",
  "subagents",
  "usageLimits",
];

/**
 * The command line the relay spawns. `--mode rpc` is what makes the frames JSON lines, and
 * `--no-session` stops pi from persisting its own session: the hub owns the session, and a pi that
 * resumed or handed off to its own session daemon would take its frames off the relay's stdio.
 */
export function piArgv(): string[] {
  return ["pi", "--mode", "rpc", "--no-session"];
}

/** What hostd's `inventory` runs to learn pi's version. */
const PI_PROBE: string[] = ["pi", "--version"];

/**
 * The standing instruction of docs/architecture.md § Memory. Nothing sends it yet: M1 has no channel
 * into pi's context, so this is the text a later slice injects. It names no memory tool because this
 * build has none to give a session, and an instruction promising tooling the session lacks is worse
 * than none. One text for every session, until there is an index to select from.
 */
const MEMORY_PROMPT =
  "Stigmergy keeps a transcript of every session. Before working something out from scratch, and " +
  "when you are stuck, search your earlier sessions for someone who has solved it: ask the " +
  "operator for that search rather than guessing. When you solve something non-obvious, say so in " +
  "your reply, with the conditions under which it stops being true, so it can be recorded.";

export const piHarness: Harness = {
  name: "pi",
  capabilities: PI_CAPABILITIES,
  probe: PI_PROBE,

  detect(inventory: Inventory): { installed: boolean; version?: string } {
    const version = inventory.harnesses.pi ?? undefined;
    return version === undefined ? { installed: false } : { installed: true, version };
  },

  /**
   * `pi --mode rpc --no-session`, plus the model. Nothing else has a flag in this build: `--mode` is already pi's
   * output mode, so its permission mode is switched over rpc instead, and neither a resume nor a
   * fork has an argv the fake pi could be held to. Rather than spawn a fresh session and silently
   * lose what the operator asked for, a request that names one of those is refused — reported, not
   * answerable — until the mapping exists.
   */
  spawn(req: SpawnRequest): RelaySpec {
    const unsupported = [
      req.resume !== undefined ? "resume" : undefined,
      req.fork !== undefined ? "fork" : undefined,
      req.mode !== undefined ? "mode" : undefined,
    ].filter((field): field is string => field !== undefined);
    if (unsupported.length > 0) {
      throw new Error(`pi cannot start a session with ${unsupported.join(", ")} yet`);
    }
    const argv = piArgv();
    if (req.model !== undefined && req.model !== "") argv.push("--model", req.model);
    return { argv, cwd: req.cwd };
  },

  translator(): HarnessTranslator<unknown> {
    return { initial: initialTranslateState, translate };
  },

  /**
   * Each command is the frame `translate.ts` reads back out of the log: a prompt, a steer and a
   * follow-up all put a message in the conversation, and a permission answer is stored from the
   * `in` frame rather than from pi's echo of it, so the operator's own words survive a reindex
   * (ADR 0023).
   */
  command(cmd: ClientCommand): CommandFrames {
    switch (cmd.type) {
      case "prompt":
        return [{ frame: withImages({ type: "prompt" }, cmd.text, cmd.images) }];
      case "steer":
        return [{ frame: { type: "steer", message: cmd.text } }];
      case "followUp":
        return [{ frame: withImages({ type: "follow_up" }, cmd.text, cmd.images) }];
      case "permission":
        // A card's verdict, in the shape `decisionOf` reads: cancelled, a chosen value, or a
        // yes/no. An answer with none of them still resolves the card as answered.
        return [
          {
            frame: {
              type: "extension_ui_response",
              id: cmd.id,
              ...(cmd.cancelled === true
                ? { cancelled: true }
                : cmd.value !== undefined
                  ? { value: cmd.value }
                  : { confirmed: cmd.confirmed }),
            },
          },
        ];
      case "abort":
        return [{ frame: { type: "abort" } }];
      case "mode":
        // pi's permission mode is rpc state, not argv. This fake has no command for it yet and
        // answers with a refusal, which the translator stores as a notice: the frame is in the log
        // either way, so the refusal is visible rather than assumed.
        return [{ frame: { type: "set_permission_mode", mode: cmd.mode } }];
      case "model": {
        // The list pi offers is `provider/id`, which is also what `--model` takes, so the value
        // travels as it came: a value with no provider is passed on and pi refuses it, visibly.
        const slash = cmd.value.indexOf("/");
        return [
          {
            frame:
              slash > 0
                ? {
                    type: "set_model",
                    id: MODEL_REQUEST,
                    provider: cmd.value.slice(0, slash),
                    modelId: cmd.value.slice(slash + 1),
                  }
                : { type: "set_model", id: MODEL_REQUEST, modelId: cmd.value },
          },
        ];
      }
      case "thinking":
        // pi clamps a level the model has no mapping for rather than refusing it (RA-67), so the
        // hub checks the level against the list the agent reported before it gets here.
        return [{ frame: { type: "set_thinking_level", id: THINKING_REQUEST, level: cmd.level } }];
      default:
        // `answer` needs a questionnaire channel this build has none of: pi has no built-in
        // questionnaire, and the extension that publishes one is not ported (ADR 0036).
        // `input`/`key`/`resize` are a terminal's; the queue commands are the hub's own.
        // Reported, not answerable.
        return { unsupported: true };
    }
  },

  memoryPrompt(): Injection {
    return { text: MEMORY_PROMPT };
  },

  /**
   * Four questions, each answered with frames the translator turns into a live patch: the models
   * pi can switch to, the levels the model it is on offers, the slash commands it takes, and
   * `get_state`, which is how a session that was already running reports its model and its level.
   */
  discover(): CommandFrames {
    return [
      { frame: { type: "get_available_models", id: MODELS_REQUEST } },
      { frame: { type: "get_available_thinking_levels", id: LEVELS_REQUEST } },
      { frame: { type: "get_commands", id: COMMANDS_REQUEST } },
      { frame: { type: "get_state", id: STATE_REQUEST } },
    ];
  },
};

/**
 * Deterministic request ids. The frames are in the log, so a reindex reads the same ones back; and
 * a reply is matched by the `command` it names rather than by its id, because that is what pi
 * echoes in both places.
 */
const MODELS_REQUEST = "models";
const LEVELS_REQUEST = "levels";
const COMMANDS_REQUEST = "commands";
const MODEL_REQUEST = "model";
const THINKING_REQUEST = "thinking";
const STATE_REQUEST = "state";

function withImages(
  frame: { type: string },
  message: string,
  images: ImageAttachment[] | undefined,
): Record<string, unknown> {
  if (images === undefined || images.length === 0) return { ...frame, message };
  // pi takes each image as a typed content block, the shape its own transcript stores them in.
  const blocks = images.map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
  return { ...frame, message, images: blocks };
}
