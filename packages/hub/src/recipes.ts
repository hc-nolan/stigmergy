// Config recipes: the catalog the hub reads from disk, and the per-host checklist it keeps.
//
// A recipe is one thing installed on a host — a skill, an MCP server, an extension, a repo, a
// harness or a runtime — declared as YAML. The catalog is every `*.yaml` file under the hub's
// recipes directory, one or more entries per file separated by `---`. The deployment repository
// owns that directory; a missing directory is an empty catalog so a fresh machine still starts.
//
// The checklist is durable hub state: which catalog entries are chosen for a host, the outcome of
// the last check for each (missing, installed or behind), and the steps of the last install or
// update run, as far as it got. Commands run on the host through hostd's `exec`; this module only
// stores and reads what they reported. Rows are not pruned or re-checked when the catalog changes:
// whoever lists a checklist reconciles it against the current catalog.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAllDocuments } from "yaml";
import { type Database, transaction } from "./db.ts";
import { recipesDir } from "./paths.ts";

/** The kinds of catalog entry a recipe can describe. */
export const RECIPE_KINDS = ["skill", "mcp", "extension", "repo", "harness", "runtime"] as const;
export type RecipeKind = (typeof RECIPE_KINDS)[number];

/** One recipe's commands. `install` and `update` are steps run in order. */
export interface RecipeCommands {
  /** A command that prints what is installed; a non-zero exit reads as missing. */
  check?: string;
  /** A command that prints what the remote has; `behind` is when it differs from `check`. */
  remote?: string;
  install?: readonly string[];
  update?: readonly string[];
}

/** A catalog entry as the loader holds it. */
export interface Recipe {
  id: string;
  kind: RecipeKind;
  /** Harnesses a list-form entry targets; empty means any harness. */
  harnesses: readonly string[];
  /** Top-level commands; a variant replaces any field it declares. */
  commands: RecipeCommands;
  /**
   * Per-harness command overrides, from a map-form `harnesses`. Non-empty only for map form, so
   * a harness with no entry here is not covered by the recipe.
   */
  variants: Readonly<Record<string, RecipeCommands>>;
}

/** Something the loader could not accept, named by the file it was in. */
export interface RecipeProblem {
  file: string;
  message: string;
}

export interface RecipeCatalog {
  recipes: Recipe[];
  problems: RecipeProblem[];
}

/** The commands that apply to `harness`, or `undefined` when the entry does not cover it. */
export function commandsFor(recipe: Recipe, harness: string): RecipeCommands | undefined {
  if (Object.keys(recipe.variants).length > 0) {
    if (!Object.hasOwn(recipe.variants, harness)) return undefined;
    const variant = recipe.variants[harness];
    return variant === undefined ? undefined : mergeCommands(recipe.commands, variant);
  }
  if (recipe.harnesses.length > 0 && !recipe.harnesses.includes(harness)) return undefined;
  return mergeCommands(recipe.commands, {});
}

function mergeCommands(base: RecipeCommands, override: RecipeCommands): RecipeCommands {
  const check = override.check ?? base.check;
  const remote = override.remote ?? base.remote;
  const install = override.install ?? base.install;
  const update = override.update ?? base.update;
  return {
    ...(check === undefined ? {} : { check }),
    ...(remote === undefined ? {} : { remote }),
    ...(install === undefined ? {} : { install }),
    ...(update === undefined ? {} : { update }),
  };
}

/**
 * Read the catalog from `dir`, which is this machine's recipes directory by default. A file the
 * loader cannot read is reported rather than fatal: the entries that are well formed still load,
 * and each problem names the file and the document it came from.
 */
export function loadRecipeCatalog(dir: string = recipesDir()): RecipeCatalog {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".yaml"))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { recipes: [], problems: [] };
    throw error;
  }

  const recipes: Recipe[] = [];
  const problems: RecipeProblem[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    const file = join(dir, name);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      problems.push({ file, message: describe(error) });
      continue;
    }
    let documents: ReturnType<typeof parseAllDocuments>;
    try {
      documents = parseAllDocuments(text);
    } catch (error) {
      problems.push({ file, message: describe(error) });
      continue;
    }
    documents.forEach((document, index) => {
      const entry = `entry ${index + 1}`;
      if (document.errors.length > 0) {
        problems.push({
          file,
          message: `${entry}: ${document.errors[0]?.message ?? "invalid YAML"}`,
        });
        return;
      }
      let value: unknown;
      try {
        value = document.toJS();
      } catch (error) {
        problems.push({ file, message: `${entry}: ${describe(error)}` });
        return;
      }
      // An empty document — a trailing `---`, say — is skipped rather than reported.
      if (value === null || value === undefined) return;
      try {
        const recipe = parseRecipe(value);
        const previous = seen.get(recipe.id);
        if (previous !== undefined) {
          throw new RecipeError(
            `recipe id ${JSON.stringify(recipe.id)} is already defined in ${previous}`,
          );
        }
        seen.set(recipe.id, name);
        recipes.push(recipe);
      } catch (error) {
        if (!(error instanceof RecipeError)) throw error;
        problems.push({ file, message: `${entry}: ${error.message}` });
      }
    });
  }
  return { recipes, problems };
}

class RecipeError extends Error {}

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  "id",
  "kind",
  "harnesses",
  "check",
  "remote",
  "install",
  "update",
]);
const COMMAND_KEYS: readonly string[] = ["check", "remote", "install", "update"];

function parseRecipe(value: unknown): Recipe {
  if (!isMapping(value)) throw new RecipeError("an entry must be a mapping");
  for (const key of Object.keys(value)) {
    if (!ENTRY_KEYS.has(key)) throw new RecipeError(`unknown field ${JSON.stringify(key)}`);
  }
  const id = parseId(value.id);
  const kind = parseKind(value.kind);
  const commands = parseCommands(value);
  const { harnesses, variants } = parseTargets(value.harnesses);
  if (Object.keys(variants).length === 0 && !hasCommands(commands)) {
    throw new RecipeError("declares no check, remote, install or update commands");
  }
  return { id, kind, harnesses, commands, variants };
}

function parseId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RecipeError("id must be a non-empty string");
  }
  return value.trim();
}

function parseKind(value: unknown): RecipeKind {
  if (typeof value !== "string" || !(RECIPE_KINDS as readonly string[]).includes(value)) {
    throw new RecipeError(`kind must be one of ${RECIPE_KINDS.join(", ")}`);
  }
  return value as RecipeKind;
}

function parseTargets(value: unknown): {
  harnesses: string[];
  variants: Record<string, RecipeCommands>;
} {
  if (value === undefined) return { harnesses: [], variants: {} };
  if (Array.isArray(value)) {
    if (value.length === 0) throw new RecipeError("harnesses must name at least one harness");
    const harnesses: string[] = [];
    value.forEach((item, index) => {
      if (typeof item !== "string" || item.trim() === "") {
        throw new RecipeError(`harnesses[${index}] must be a harness name`);
      }
      const name = item.trim();
      if (!harnesses.includes(name)) harnesses.push(name);
    });
    return { harnesses, variants: {} };
  }
  if (!isMapping(value)) {
    throw new RecipeError(
      "harnesses must be a list of harness names or a mapping of per-harness commands",
    );
  }
  const entries = Object.entries(value);
  if (entries.length === 0) throw new RecipeError("harnesses must name at least one harness");
  // A null-prototype map, so a harness name like `constructor` or `toString` cannot collide with
  // anything inherited.
  const variants: Record<string, RecipeCommands> = Object.create(null);
  for (const [name, raw] of entries) {
    const harness = name.trim();
    if (harness === "") throw new RecipeError("a harness variant needs a harness name");
    if (!isMapping(raw)) {
      throw new RecipeError(`harnesses.${name} must be a mapping of commands`);
    }
    for (const key of Object.keys(raw)) {
      if (!COMMAND_KEYS.includes(key)) {
        throw new RecipeError(`harnesses.${name} has unknown field ${JSON.stringify(key)}`);
      }
    }
    const variant = parseCommands(raw);
    if (!hasCommands(variant)) throw new RecipeError(`harnesses.${name} declares no commands`);
    variants[harness] = variant;
  }
  return { harnesses: [], variants };
}

function parseCommands(value: Record<string, unknown>): RecipeCommands {
  const check = parseCommand("check", value.check);
  const remote = parseCommand("remote", value.remote);
  const install = parseSteps("install", value.install);
  const update = parseSteps("update", value.update);
  return {
    ...(check === undefined ? {} : { check }),
    ...(remote === undefined ? {} : { remote }),
    ...(install === undefined ? {} : { install }),
    ...(update === undefined ? {} : { update }),
  };
}

function parseCommand(key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new RecipeError(`${key} must be a command string`);
  const command = value.trim();
  if (command === "") throw new RecipeError(`${key} must not be empty`);
  return command;
}

function parseSteps(key: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) {
    throw new RecipeError(`${key} must be a command or a list of commands`);
  }
  if (list.length === 0) throw new RecipeError(`${key} must name at least one command`);
  return list.map((item, index) => {
    if (typeof item !== "string") {
      throw new RecipeError(`${key}[${index}] must be a command string`);
    }
    const command = item.trim();
    if (command === "") throw new RecipeError(`${key}[${index}] must not be empty`);
    return command;
  });
}

function hasCommands(commands: RecipeCommands): boolean {
  return Object.keys(commands).length > 0;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The per-host checklist --------------------------------------------------------------------

/**
 * What the last check found: never checked or no exit to read, missing on the host, installed, or
 * installed and behind.
 */
export type RecipeStatus = "unknown" | "missing" | "installed" | "behind";

/** One catalog entry chosen for a host and the outcome of its last check. */
export interface HostRecipe {
  host: string;
  recipeId: string;
  status: RecipeStatus;
  localOutput?: string;
  remoteOutput?: string;
  checkedAt?: number;
}

/** One command's outcome: its exit code and what it printed. */
export interface RecipeCommandOutcome {
  exitCode: number | null;
  output: string;
}

/** What a check command and, when the recipe declares one, its remote command reported. */
export interface RecipeCheck {
  local: RecipeCommandOutcome;
  remote?: RecipeCommandOutcome;
}

/** The status a check implies. A failed remote leaves the entry installed: it is not evidence of behind. */
export function statusForCheck(check: RecipeCheck): RecipeStatus {
  // No exit code means the command was killed, timed out or cancelled, so nothing was learned.
  if (check.local.exitCode === null) return "unknown";
  if (check.local.exitCode !== 0) return "missing";
  if (check.remote === undefined || check.remote.exitCode !== 0) return "installed";
  return check.local.output.trim() === check.remote.output.trim() ? "installed" : "behind";
}

/** Put a recipe on a host's checklist, unchecked. Returns false when it was already there. */
export function addRecipeToHost(db: Database, host: string, recipeId: string): boolean {
  const result = db
    .prepare("insert or ignore into host_recipe (host, recipe_id, status) values (?, ?, 'unknown')")
    .run(host, recipeId);
  return Number(result.changes) > 0;
}

/** Take a recipe off a host's checklist, with any steps recorded for it. */
export function removeRecipeFromHost(db: Database, host: string, recipeId: string): boolean {
  const result = db
    .prepare("delete from host_recipe where host = ? and recipe_id = ?")
    .run(host, recipeId);
  return Number(result.changes) > 0;
}

/** The recipes chosen for a host, in id order. */
export function listHostRecipes(db: Database, host: string): HostRecipe[] {
  const rows = db
    .prepare(
      "select host, recipe_id, status, local_output, remote_output, checked_at from host_recipe where host = ? order by recipe_id asc",
    )
    .all(host) as unknown as HostRecipeRow[];
  return rows.map(toHostRecipe);
}

/** Record what a check reported for a recipe on a host. `undefined` when it is not on the checklist. */
export function recordRecipeCheck(
  db: Database,
  host: string,
  recipeId: string,
  check: RecipeCheck,
  now: number = Date.now(),
): HostRecipe | undefined {
  const status = statusForCheck(check);
  return transaction(db, () => {
    const result = db
      .prepare(
        "update host_recipe set status = ?, local_output = ?, remote_output = ?, checked_at = ? where host = ? and recipe_id = ?",
      )
      .run(status, check.local.output, check.remote?.output ?? null, now, host, recipeId);
    if (Number(result.changes) === 0) return undefined;
    return {
      host,
      recipeId,
      status,
      localOutput: check.local.output,
      ...(check.remote === undefined ? {} : { remoteOutput: check.remote.output }),
      checkedAt: now,
    };
  });
}

/** Which action a recorded step belongs to. */
export type RecipeAction = "install" | "update";

/** A finished step of an install or update run. */
export interface RecipeStepResult {
  action: RecipeAction;
  /** Index of the step in the action's command list. */
  position: number;
  command: string;
  state: "done" | "failed";
  exitCode: number | null;
  finishedAt: number;
}

/** Forget the steps recorded for a recipe's install or update, before a new run starts. */
export function clearRecipeSteps(
  db: Database,
  host: string,
  recipeId: string,
  action?: RecipeAction,
): void {
  if (action === undefined) {
    db.prepare("delete from host_recipe_step where host = ? and recipe_id = ?").run(host, recipeId);
  } else {
    db.prepare("delete from host_recipe_step where host = ? and recipe_id = ? and action = ?").run(
      host,
      recipeId,
      action,
    );
  }
}

/**
 * Record that one step finished, overwriting an earlier result for the same step. Returns false
 * when the recipe is not on that host's checklist.
 */
export function recordRecipeStep(
  db: Database,
  host: string,
  recipeId: string,
  step: {
    action: RecipeAction;
    position: number;
    command: string;
    state: "done" | "failed";
    exitCode?: number | null;
  },
  now: number = Date.now(),
): boolean {
  return transaction(db, () => {
    const parent = db
      .prepare("select 1 as found from host_recipe where host = ? and recipe_id = ?")
      .get(host, recipeId);
    if (parent === undefined) return false;
    db.prepare(
      "insert or replace into host_recipe_step (host, recipe_id, action, position, command, state, exit_code, finished_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      host,
      recipeId,
      step.action,
      step.position,
      step.command,
      step.state,
      step.exitCode ?? null,
      now,
    );
    return true;
  });
}

/** The recorded steps for a recipe, in position order within each action. */
export function listRecipeSteps(
  db: Database,
  host: string,
  recipeId: string,
  action?: RecipeAction,
): RecipeStepResult[] {
  const rows = (action === undefined
    ? db
        .prepare(
          "select action, position, command, state, exit_code, finished_at from host_recipe_step where host = ? and recipe_id = ? order by action asc, position asc",
        )
        .all(host, recipeId)
    : db
        .prepare(
          "select action, position, command, state, exit_code, finished_at from host_recipe_step where host = ? and recipe_id = ? and action = ? order by position asc",
        )
        .all(host, recipeId, action)) as unknown as RecipeStepRow[];
  return rows.map((row) => ({
    action: row.action as RecipeAction,
    position: row.position,
    command: row.command,
    state: row.state as "done" | "failed",
    exitCode: row.exit_code,
    finishedAt: row.finished_at,
  }));
}

interface HostRecipeRow {
  host: string;
  recipe_id: string;
  status: string;
  local_output: string | null;
  remote_output: string | null;
  checked_at: number | null;
}

function toHostRecipe(row: HostRecipeRow): HostRecipe {
  return {
    host: row.host,
    recipeId: row.recipe_id,
    status: row.status as RecipeStatus,
    ...(row.local_output === null ? {} : { localOutput: row.local_output }),
    ...(row.remote_output === null ? {} : { remoteOutput: row.remote_output }),
    ...(row.checked_at === null ? {} : { checkedAt: row.checked_at }),
  };
}

interface RecipeStepRow {
  action: string;
  position: number;
  command: string;
  state: string;
  exit_code: number | null;
  finished_at: number;
}
