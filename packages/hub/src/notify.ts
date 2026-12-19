// When to interrupt the operator, and with what words.
//
// The decision lives on the hub rather than in the page because the interesting case is a phone in
// a pocket: nothing is attached, no page can decide anything, and only the hub knows a turn ended.
// The page still gets the same words over its socket, so an open console and a locked phone say the
// same thing.

import type { SessionEvent, SessionStatus } from "@stigmergy-dev/protocol";

/** One notification, as both delivery channels take it. */
export interface NotifyPayload {
  /** The session it is about: what a tap opens. */
  id: string;
  title: string;
  body: string;
  /** Same tag for everything about one session, so a card and a turn replace each other. */
  tag: string;
}

export interface NotifyInput {
  id: string;
  title: string;
  /** A terminal has no turns and no cards: only its death and its close are news. */
  terminal: boolean;
  event: SessionEvent;
  /** The status before this event, so `idle` can be told apart from a finished turn. */
  previous: SessionStatus;
  /** How long the turn ran, when the hub knows when it began. */
  turnMs?: number;
  /** Whether any page is holding this session in front of the operator. */
  watchingAnywhere: boolean;
  /** Events re-derived from the raw log are history, not news. */
  replaying?: boolean;
  /** The idle sweep stopped this session: a close the operator asked to hear about. */
  idleClosed?: boolean;
}

/** Nobody needs two banners about one session a minute apart; the second replaces the first. */
export const NOTIFY_RATE_MS = 20_000;

function clip(value: unknown, max: number): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** 8s, 42s, 3m12s: the same shape the transcript's timers use. */
function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "";
  const seconds = Math.round(ms / 1000);
  // "finished · 0s" for a turn that took a third of a second reads as a bug.
  if (seconds < 1) return "";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes}m${rest}s` : `${minutes}m`;
}

/**
 * What to say about one event, or null for "nothing the operator must hear". Only the session's
 * name, the fact that it needs attention and the turn's duration travel; the card's own words and
 * the session's content stay on the machine.
 */
export function notificationFor(input: NotifyInput): NotifyPayload | null {
  const id = typeof input.id === "string" ? input.id : "";
  if (id.length === 0) return null;
  if (input.replaying === true) return null;
  const title = clip(input.title, 60) || "session";
  const payload = { id, tag: `session:${id}` };
  if (input.idleClosed === true) {
    return { ...payload, title, body: "closed after inactivity" };
  }
  const event = input.event;
  if (event.type === "status") {
    if (event.status === "exited" || event.status === "error") {
      return { ...payload, title, body: event.status === "error" ? "failed" : "exited" };
    }
    if (input.terminal) return null;
    if (event.status !== "idle" || input.previous !== "running") return null;
    const took = duration(input.turnMs);
    return { ...payload, title, body: took ? `finished · ${took}` : "finished" };
  }
  if (input.terminal) return null;
  if (event.type === "permission") {
    return { ...payload, title, body: "waiting for you" };
  }
  if (event.type === "question") {
    const count = Array.isArray(event.questions) ? event.questions.length : 1;
    return {
      ...payload,
      title,
      body: count > 1 ? `has ${count} questions for you` : "has a question for you",
    };
  }
  return null;
}

export interface NotifierOptions {
  /** Show it on every console page that has a socket open and is not looking at this session. */
  page: (payload: NotifyPayload) => void;
  /** Reach a device with no page open at all. */
  push: (payload: NotifyPayload) => void;
  now?: () => number;
  rateMs?: number;
  log?: (line: string) => void;
}

/**
 * The stateful half: one notification per session per `rateMs`, whatever fired it. `notificationFor`
 * says what to say; this says how often the operator may be interrupted.
 */
export class Notifier {
  readonly #last = new Map<string, number>();
  readonly #options: NotifierOptions;

  constructor(options: NotifierOptions) {
    this.#options = options;
  }

  /** Deliver it if it survives the judgement and the rate limit. */
  notify(input: NotifyInput): NotifyPayload | undefined {
    const payload = notificationFor(input);
    if (payload === null) return undefined;
    // A card is waiting on the operator: an earlier turn notice must not drown it. Cards still
    // have a window of their own, so a loop of cards does not alert once per event.
    const card = input.event.type === "permission" || input.event.type === "question";
    const key = card ? `card:${payload.id}` : `turn:${payload.id}`;
    const now = this.#options.now?.() ?? Date.now();
    const rate = this.#options.rateMs ?? NOTIFY_RATE_MS;
    const last = this.#last.get(key);
    if (last !== undefined && now - last < rate) return undefined;
    this.#last.set(key, now);
    // Forget sessions that went away, or a long-lived hub keeps a map of ids.
    if (this.#last.size > 200) {
      for (const [held, at] of this.#last) if (now - at > 3_600_000) this.#last.delete(held);
    }
    this.#deliver(payload, "page");
    // Push is the only channel when no page holds this session in front of the operator; when one
    // does, that page is showing it already, and a second banner on the phone is noise.
    if (input.watchingAnywhere !== true) this.#deliver(payload, "push");
    return payload;
  }

  #deliver(payload: NotifyPayload, channel: "page" | "push"): void {
    try {
      this.#options[channel](payload);
    } catch (error) {
      // A failed notification must not take down the event that caused it.
      const message = error instanceof Error ? error.message : String(error);
      this.#options.log?.(`could not deliver a notification on the ${channel} channel: ${message}`);
    }
  }
}
