// Redaction at the hub's write path.
//
// `docs/architecture.md` (Safety) says secrets are redacted at write time into `event`: tool output
// contains them, and the hub's log is durable and full-text searchable, while the raw log stays on
// the host. This module is that write path's only opinion about what a secret looks like. The list
// is deliberately conservative — a token's own prefix, an assignment to a name that says what it is,
// and whatever credentials the caller passes verbatim — because over-redacting an agent's output
// loses context and under-redacting loses the secret.

import type { SessionEvent } from "@stigmergy-dev/protocol";

/** What a redacted span becomes. No punctuation, so it cannot break the JSON the log stores. */
export const REDACTED = "[redacted]";

/**
 * Token shapes that are secrets wherever they appear. Each one is a prefix the vendor chose, so a
 * plain word cannot match: an AWS key id, a GitHub/GitLab/npm token, an OpenAI-style `sk-`, a Slack
 * or Stripe key, a Google API key, a JWT, or a PEM private key block.
 */
const SHAPES: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const PEM_BEGIN = "-----BEGIN ";
const PEM_MARK = "-----";

/**
 * Private key blocks, redacted by scanning rather than by one regex: a lazy `[\s\S]*?` between two
 * repetitive patterns is quadratic on a hostile string, and tool output is hostile input. This
 * walks each `-----BEGIN …-----` header once, so the cost is linear in the text.
 */
function redactPrivateKeys(text: string): string {
  let out = "";
  let rest = text;
  for (;;) {
    const begin = rest.indexOf(PEM_BEGIN);
    if (begin < 0) return out + rest;
    const headerEnd = rest.indexOf(PEM_MARK, begin + PEM_BEGIN.length);
    // An unterminated header is not a key block; leave it and keep looking past it.
    if (headerEnd < 0) return out + rest;
    const header = rest.slice(begin + PEM_BEGIN.length, headerEnd);
    const marker = `${PEM_MARK}END ${header}${PEM_MARK}`;
    if (!header.includes("PRIVATE KEY")) {
      out += rest.slice(0, headerEnd + PEM_MARK.length);
      rest = rest.slice(headerEnd + PEM_MARK.length);
      continue;
    }
    const end = rest.indexOf(marker, headerEnd + PEM_MARK.length);
    out += rest.slice(0, begin) + REDACTED;
    // A truncated block is still a key: everything after it goes rather than leaking the tail.
    if (end < 0) return out;
    rest = rest.slice(end + marker.length);
  }
}

/**
 * A name that says it holds a secret, assigned something: `API_TOKEN=…`, `"client_secret": "…"`,
 * `password: …`. The name is kept so the trace still reads as what happened.
 */
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&"'}]+)/gi;

/** Deeper than any agent's tool args go; past it, strings are left alone rather than chased. */
const MAX_DEPTH = 32;

/**
 * One string with every secret in it replaced. `secrets` are literal credentials — the hub's own
 * tokens — and are matched before the shapes, so a short custom token is not left behind.
 */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = redactPrivateKeys(text);
  for (const secret of secrets) {
    // A one-character "secret" would shred the text; credentials are never that short.
    if (secret.length < 8) continue;
    out = out.replaceAll(secret, REDACTED);
  }
  for (const shape of SHAPES) out = out.replace(shape, REDACTED);
  return out.replace(ASSIGNMENT, (_match, name: string, separator: string) => {
    return `${name}${separator}${REDACTED}`;
  });
}

/**
 * The event as the log will store it: every string in it redacted, including inside `args` and
 * `questions`, which are arbitrary JSON. The translator gets this copy back, so what a follower
 * sees and what the log holds are the same thing.
 */
export function redactEvent(event: SessionEvent, secrets: readonly string[] = []): SessionEvent {
  return asValue(event, secrets, 0) as SessionEvent;
}

function asValue(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => asValue(item, secrets, depth + 1));
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = asValue(item, secrets, depth + 1);
  return out;
}
