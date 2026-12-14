// Shapes the events and commands carry. Every harness translates into these; none of them is
// one harness's own format.

export interface PermissionOption {
  value: string;
  label: string;
}

/** The dialogs a harness can raise on the host's own screen; `custom` is an extension's own. */
export type DeskPromptKind = "select" | "confirm" | "input" | "editor" | "custom";

/** The dialogs a permission card can be. Unlike a desk prompt, the client can answer every one. */
export type PermissionKind = Exclude<DeskPromptKind, "custom">;

/** One option of a question the agent put to the operator. */
export interface QuestionOption {
  label: string;
  description?: string;
  /**
   * Markdown shown beside the option while it is picked: a mockup, a diff, a table, a diagram,
   * or HTML in a ```html fence. The client renders that HTML in a sandboxed iframe, never inline.
   */
  preview?: string;
  /** The option has rich preview content that the harness did not send. */
  hasPreview?: boolean;
}

/** One question of a questionnaire; `multiSelect` allows several distinct option indexes. */
export interface QuestionData {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

/** One question's answer. */
export interface QuestionAnswer {
  questionIndex: number;
  optionIndexes?: number[];
  /** A typed answer instead of an option. Never blank. */
  text?: string;
}

/** One child agent a subagent tool call is running: a capped snapshot of its progress. */
export interface SubagentInfo {
  agent: string;
  status: string;
  /** The child's tool call in flight right now. */
  tool?: string;
  /** That tool's arguments, flattened to one line. */
  toolArgs?: string;
  toolCount?: number;
  tokens?: number;
  durationMs?: number;
  model?: string;
  /** The child's most recent output lines, capped. */
  output?: string;
  /** `needs_attention` when the child wants the parent to look. */
  activity?: string;
}

/** One line of the agent's own to-do list. Harnesses name these fields differently; all map here. */
export interface TodoItem {
  subject: string;
  status: "pending" | "in_progress" | "completed";
}

/** One entry for slash-command autocomplete. */
export interface CommandInfo {
  name: string;
  description?: string;
  source?: string;
  argumentHint?: string;
}

/**
 * One entry for the model picker; `value` is what the model command accepts, in the harness's own
 * words. Which one is running is not part of the entry: the session's `model` says that, and a
 * client marks the match.
 */
export interface ModelInfo {
  value: string;
  label: string;
  provider?: string;
  /**
   * The id the agent reports for this model, when it is not the same words it offers. A claude list
   * offers an alias (`opus`) and answers with the wire id it resolved to (`…-opus-…`), so a client
   * matching only `value` would mark nothing as current.
   */
  resolvedModel?: string;
}

/**
 * The thinking levels Stigmergy offers, in the order the client cycles them. A harness maps them
 * onto its own. A level the model does not support is refused when asked for, never silently
 * clamped to another one.
 */
export const THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** An image sent inline with a prompt. */
export interface ImageAttachment {
  data: string;
  mimeType: string;
  name?: string;
}

/**
 * A message waiting behind the turn in flight. The hub holds it, not the agent, so it can be
 * edited or dropped until it is sent.
 */
export interface QueuedMessage {
  id: string;
  text: string;
  /** How many images ride with it; the image data stays on the hub. */
  images?: number;
}

/** One usage window of a metered plan (for example a 5-hour or weekly meter). */
export interface LimitWindow {
  /** Short label for the meter: `5h`, `week`, `week · <model>`. */
  label: string;
  /** Share of the window used, 0-100. */
  percent: number;
  /** ISO 8601 time the window resets. */
  resetsAt?: string;
}
