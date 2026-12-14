// The models each harness last said it offers, kept for the new-session sheet.
//
// The sheet opens before there is a session to ask, and neither harness can enumerate a catalog
// without one: pi answers `get_available_models` over its rpc channel, and claude's list comes from
// a live query. So the hub remembers the last list any session of that harness reported. Models
// move rarely, and a slightly stale list beats no choice at all (ADR 0037).
//
// Per harness, not per directory: a catalog belongs to the installed agent, not to where it runs.
// On disk, because a hub that has just restarted has rows nobody has opened yet.

import type { ModelInfo } from "@stigmergy-dev/protocol";
import type { Database } from "./db.ts";
import { transaction } from "./db.ts";

/**
 * Remember what a harness said it offers. Rewritten whole: a list is what the agent knows now, and
 * an empty answer is an agent that could not tell us rather than a harness with no models, so it
 * never erases a list that worked a minute ago.
 */
export function rememberModels(db: Database, harness: string, models: readonly ModelInfo[]): void {
  const clean = models.filter((model) => model.value.length > 0);
  if (clean.length === 0) return;
  transaction(db, () => {
    db.prepare("delete from harness_model where harness = ?").run(harness);
    const insert = db.prepare(
      "insert or replace into harness_model (harness, position, value, label, provider, resolved_model) values (?, ?, ?, ?, ?, ?)",
    );
    clean.forEach((model, position) => {
      insert.run(
        harness,
        position,
        model.value,
        model.label,
        model.provider ?? null,
        model.resolvedModel ?? null,
      );
    });
  });
}

/** What that harness last offered, in the order the agent listed it. Empty when it never has. */
export function listModels(db: Database, harness: string): ModelInfo[] {
  const rows = db
    .prepare(
      "select value, label, provider, resolved_model from harness_model where harness = ? order by position asc",
    )
    .all(harness) as unknown as {
    value: string;
    label: string;
    provider: string | null;
    resolved_model: string | null;
  }[];
  return rows.map((row) => ({
    value: row.value,
    label: row.label,
    ...(row.provider === null ? {} : { provider: row.provider }),
    ...(row.resolved_model === null ? {} : { resolvedModel: row.resolved_model }),
  }));
}
