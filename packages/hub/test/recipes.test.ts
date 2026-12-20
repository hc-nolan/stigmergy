import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useIsolation } from "@stigmergy-dev/testing";
import { describe, expect, it } from "vitest";
import {
  addRecipeToHost,
  clearRecipeSteps,
  commandsFor,
  listHostRecipes,
  listRecipeSteps,
  loadRecipeCatalog,
  openDatabase,
  type Recipe,
  type RecipeCatalog,
  recipesDir,
  recordRecipeCheck,
  recordRecipeStep,
  removeRecipeFromHost,
  statusForCheck,
} from "../src/index.ts";

function recipeNamed(catalog: RecipeCatalog, id: string): Recipe {
  const recipe = catalog.recipes.find((item) => item.id === id);
  if (recipe === undefined) throw new Error(`no recipe ${id}`);
  return recipe;
}

function catalogWith(files: Record<string, string>): string {
  const isolation = useIsolation();
  const dir = join(isolation.dir, "recipes");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

describe("the recipe catalog", () => {
  it("loads one or more entries per file, normalizing commands and per-harness variants", () => {
    const dir = catalogWith({
      "extensions.yaml": `
id: my-extension
kind: extension
harnesses: [pi]
check: "git -C ~/src/my-extension rev-parse HEAD"
remote: "git ls-remote https://example.com/my-extension HEAD"
install: ["git clone https://example.com/my-extension ~/src/my-extension", "pi install ~/src/my-extension"]
update: "git -C ~/src/my-extension pull --ff-only"
---
id: my-mcp
kind: mcp
harnesses:
  claude: { install: "claude mcp add --scope user my-mcp", check: "claude mcp get my-mcp" }
  pi:     { install: "writes pi's MCP config entry" }
`,
    });

    const catalog = loadRecipeCatalog(dir);
    expect(catalog.problems).toEqual([]);
    expect(catalog.recipes).toHaveLength(2);

    const extension = recipeNamed(catalog, "my-extension");
    expect(extension).toEqual({
      id: "my-extension",
      kind: "extension",
      harnesses: ["pi"],
      commands: {
        check: "git -C ~/src/my-extension rev-parse HEAD",
        remote: "git ls-remote https://example.com/my-extension HEAD",
        install: [
          "git clone https://example.com/my-extension ~/src/my-extension",
          "pi install ~/src/my-extension",
        ],
        update: ["git -C ~/src/my-extension pull --ff-only"],
      },
      variants: {},
    });
    // A list-form entry covers only the harnesses it names.
    expect(commandsFor(extension, "pi")).toEqual(extension.commands);
    expect(commandsFor(extension, "claude")).toBeUndefined();

    const mcp = recipeNamed(catalog, "my-mcp");
    expect(mcp.harnesses).toEqual([]);
    expect(mcp.commands).toEqual({});
    expect(mcp.variants.claude).toEqual({
      install: ["claude mcp add --scope user my-mcp"],
      check: "claude mcp get my-mcp",
    });
    // A map-form entry covers only the harnesses it has a variant for, with variants merged over
    // the top-level commands.
    expect(commandsFor(mcp, "claude")).toEqual(mcp.variants.claude);
    expect(commandsFor(mcp, "pi")).toEqual({ install: ["writes pi's MCP config entry"] });
    expect(commandsFor(mcp, "opencode")).toBeUndefined();
  });

  it("merges a per-harness variant over shared top-level commands", () => {
    const dir = catalogWith({
      "shared.yaml": `
id: shared
kind: skill
check: "check-it"
install: ["install-it"]
harnesses:
  pi: { check: "check-pi" }
`,
    });
    const recipe = recipeNamed(loadRecipeCatalog(dir), "shared");
    expect(commandsFor(recipe, "pi")).toEqual({ check: "check-pi", install: ["install-it"] });
    expect(recipe.variants.pi).toEqual({ check: "check-pi" });
  });

  it("applies an entry with no harnesses to any harness", () => {
    const dir = catalogWith({
      "repo.yaml": `
id: my-repo
kind: repo
install: "git clone https://example.com/my-repo ~/src/my-repo"
`,
    });
    const recipe = recipeNamed(loadRecipeCatalog(dir), "my-repo");
    expect(commandsFor(recipe, "pi")).toEqual({
      install: ["git clone https://example.com/my-repo ~/src/my-repo"],
    });
    expect(commandsFor(recipe, "claude")).toEqual({
      install: ["git clone https://example.com/my-repo ~/src/my-repo"],
    });
  });

  it("is empty when the directory is missing, so a fresh machine still starts", () => {
    const isolation = useIsolation();
    expect(loadRecipeCatalog(join(isolation.dir, "no-recipes-yet"))).toEqual({
      recipes: [],
      problems: [],
    });
  });

  it("reads every .yaml file in name order and ignores other files", () => {
    const dir = catalogWith({
      "b.yaml": "id: second\nkind: repo\ninstall: b\n",
      "a.yaml": "id: first\nkind: repo\ninstall: a\n",
      "notes.txt": "not a recipe\n",
    });
    expect(loadRecipeCatalog(dir).recipes.map((recipe) => recipe.id)).toEqual(["first", "second"]);
  });

  it("reports malformed entries with their file and keeps the valid ones", () => {
    const dir = catalogWith({
      "broken.yaml": `
id: good
kind: repo
install: "echo ok"
---
kind: repo
install: "echo no id"
---
id: bad-kind
kind: widget
install: "echo no"
---
id: typo
kind: repo
instal: "echo typo"
---
id: no-commands
kind: repo
harnesses: [pi]
---
id: empty-steps
kind: repo
install: []
`,
      "syntax.yaml": "id: [unterminated\n",
      "duplicate.yaml": `
id: good
kind: repo
install: "echo again"
`,
    });

    const catalog = loadRecipeCatalog(dir);
    expect(catalog.recipes.map((recipe) => recipe.id)).toEqual(["good"]);
    expect(catalog.recipes[0]?.commands.install).toEqual(["echo ok"]);

    const broken = catalog.problems.filter((problem) => problem.file.endsWith("broken.yaml"));
    expect(broken).toHaveLength(5);
    expect(broken.map((problem) => problem.message)).toEqual([
      "entry 2: id must be a non-empty string",
      "entry 3: kind must be one of skill, mcp, extension, repo, harness, runtime",
      'entry 4: unknown field "instal"',
      "entry 5: declares no check, remote, install or update commands",
      "entry 6: install must name at least one command",
    ]);
    const syntax = catalog.problems.find((problem) => problem.file.endsWith("syntax.yaml"));
    expect(syntax?.message).toMatch(/^entry 1: .+/);
    expect(catalog.problems).toContainEqual({
      file: join(dir, "duplicate.yaml"),
      message: 'entry 1: recipe id "good" is already defined in broken.yaml',
    });
  });

  it("reports a duplicate id inside one file too", () => {
    const dir = catalogWith({
      "twice.yaml": `
id: same
kind: repo
install: a
---
id: same
kind: repo
install: b
`,
    });
    const catalog = loadRecipeCatalog(dir);
    expect(catalog.recipes.map((recipe) => recipe.id)).toEqual(["same"]);
    expect(catalog.problems).toHaveLength(1);
    expect(catalog.problems[0]?.message).toBe(
      'entry 2: recipe id "same" is already defined in twice.yaml',
    );
  });

  it("treats a harness name that is an object prototype key as an ordinary name", () => {
    const dir = catalogWith({
      "weird.yaml": `
id: weird
kind: repo
harnesses:
  constructor: { install: "echo hi" }
`,
    });
    const recipe = recipeNamed(loadRecipeCatalog(dir), "weird");
    expect(commandsFor(recipe, "constructor")).toEqual({ install: ["echo hi"] });
    expect(commandsFor(recipe, "toString")).toBeUndefined();
  });

  it("rejects bad command and harness shapes with a useful message", () => {
    const dir = catalogWith({
      "bad.yaml": `
id: a
kind: repo
check: 42
---
id: b
kind: repo
check: "  "
---
id: c
kind: repo
install: [ok, ""]
---
id: d
kind: repo
harnesses: []
---
id: e
kind: repo
harnesses: {}
---
id: f
kind: repo
harnesses:
  pi: {}
---
id: g
kind: repo
install: ok
extra: nope
---
id: h
kind: repo
harnesses: pi
---
id: i
kind: repo
harnesses:
  pi: { instal: "oops" }
`,
    });
    const messages = loadRecipeCatalog(dir).problems.map((problem) => problem.message);
    expect(messages).toEqual([
      "entry 1: check must be a command string",
      "entry 2: check must not be empty",
      "entry 3: install[1] must not be empty",
      "entry 4: harnesses must name at least one harness",
      "entry 5: harnesses must name at least one harness",
      "entry 6: harnesses.pi declares no commands",
      'entry 7: unknown field "extra"',
      "entry 8: harnesses must be a list of harness names or a mapping of per-harness commands",
      'entry 9: harnesses.pi has unknown field "instal"',
    ]);
  });

  it("finds the catalog under the XDG config home, or ~/.config when it is unset", () => {
    expect(recipesDir({ XDG_CONFIG_HOME: "/xdg/config", HOME: "/var/lib/host" })).toBe(
      "/xdg/config/stigmergy/recipes",
    );
    expect(recipesDir({ HOME: "/var/lib/host" })).toBe("/var/lib/host/.config/stigmergy/recipes");
  });
});

describe("the per-host recipe checklist", () => {
  function freshDb(): { db: ReturnType<typeof openDatabase> } {
    const isolation = useIsolation();
    return { db: openDatabase(join(isolation.dir, "hub.db")) };
  }

  it("holds a separate checklist per host, unchecked until a check runs", () => {
    const { db } = freshDb();
    expect(addRecipeToHost(db, "desk", "pi-config")).toBe(true);
    expect(addRecipeToHost(db, "desk", "pi-config")).toBe(false);
    addRecipeToHost(db, "desk", "hyperfix-mcp");
    addRecipeToHost(db, "laptop", "pi-config");

    expect(listHostRecipes(db, "desk")).toEqual([
      { host: "desk", recipeId: "hyperfix-mcp", status: "unknown" },
      { host: "desk", recipeId: "pi-config", status: "unknown" },
    ]);
    expect(listHostRecipes(db, "laptop").map((recipe) => recipe.recipeId)).toEqual(["pi-config"]);
    expect(removeRecipeFromHost(db, "desk", "pi-config")).toBe(true);
    expect(removeRecipeFromHost(db, "desk", "pi-config")).toBe(false);
    expect(listHostRecipes(db, "desk").map((recipe) => recipe.recipeId)).toEqual(["hyperfix-mcp"]);
  });

  it("reads missing, installed and behind from a check's exit codes and output", () => {
    expect(statusForCheck({ local: { exitCode: 1, output: "" } })).toBe("missing");
    // A check that never exited (killed, timed out or cancelled) says nothing about the host.
    expect(statusForCheck({ local: { exitCode: null, output: "" } })).toBe("unknown");
    expect(statusForCheck({ local: { exitCode: 0, output: "abc" } })).toBe("installed");
    expect(
      statusForCheck({
        local: { exitCode: 0, output: "abc\n" },
        remote: { exitCode: 0, output: "abc" },
      }),
    ).toBe("installed");
    expect(
      statusForCheck({
        local: { exitCode: 0, output: "abc" },
        remote: { exitCode: 0, output: "def" },
      }),
    ).toBe("behind");
    // A remote command that could not run does not make an installed entry look behind.
    expect(
      statusForCheck({
        local: { exitCode: 0, output: "abc" },
        remote: { exitCode: 128, output: "" },
      }),
    ).toBe("installed");
  });

  it("records the last check and refuses one for a recipe not on the checklist", () => {
    const { db } = freshDb();
    expect(
      recordRecipeCheck(db, "desk", "pi-config", { local: { exitCode: 1, output: "" } }),
    ).toBeUndefined();

    addRecipeToHost(db, "desk", "pi-config");
    const checked = recordRecipeCheck(
      db,
      "desk",
      "pi-config",
      {
        local: { exitCode: 0, output: "abc" },
        remote: { exitCode: 0, output: "def" },
      },
      5_000,
    );
    expect(checked).toEqual({
      host: "desk",
      recipeId: "pi-config",
      status: "behind",
      localOutput: "abc",
      remoteOutput: "def",
      checkedAt: 5_000,
    });
    expect(listHostRecipes(db, "desk")).toEqual([checked]);

    const missing = recordRecipeCheck(
      db,
      "desk",
      "pi-config",
      { local: { exitCode: 2, output: "not found" } },
      6_000,
    );
    expect(missing).toEqual({
      host: "desk",
      recipeId: "pi-config",
      status: "missing",
      localOutput: "not found",
      checkedAt: 6_000,
    });
  });

  it("records which steps of an install or update finished, and clears them per action", () => {
    const { db } = freshDb();
    expect(
      recordRecipeStep(db, "desk", "pi-config", {
        action: "install",
        position: 0,
        command: "git clone",
        state: "done",
        exitCode: 0,
      }),
    ).toBe(false);

    addRecipeToHost(db, "desk", "pi-config");
    recordRecipeStep(
      db,
      "desk",
      "pi-config",
      { action: "install", position: 1, command: "pi install", state: "done", exitCode: 0 },
      2_000,
    );
    recordRecipeStep(
      db,
      "desk",
      "pi-config",
      { action: "install", position: 0, command: "git clone", state: "done", exitCode: 0 },
      1_000,
    );
    recordRecipeStep(
      db,
      "desk",
      "pi-config",
      { action: "update", position: 0, command: "git pull", state: "failed", exitCode: 1 },
      3_000,
    );

    expect(listRecipeSteps(db, "desk", "pi-config")).toEqual([
      {
        action: "install",
        position: 0,
        command: "git clone",
        state: "done",
        exitCode: 0,
        finishedAt: 1_000,
      },
      {
        action: "install",
        position: 1,
        command: "pi install",
        state: "done",
        exitCode: 0,
        finishedAt: 2_000,
      },
      {
        action: "update",
        position: 0,
        command: "git pull",
        state: "failed",
        exitCode: 1,
        finishedAt: 3_000,
      },
    ]);

    clearRecipeSteps(db, "desk", "pi-config", "install");
    expect(listRecipeSteps(db, "desk", "pi-config").map((step) => step.action)).toEqual(["update"]);
    clearRecipeSteps(db, "desk", "pi-config");
    expect(listRecipeSteps(db, "desk", "pi-config")).toEqual([]);
  });

  it("overwrites an earlier result for the same step when it is recorded again", () => {
    const { db } = freshDb();
    addRecipeToHost(db, "desk", "pi-config");
    recordRecipeStep(
      db,
      "desk",
      "pi-config",
      { action: "install", position: 0, command: "git clone", state: "done", exitCode: 0 },
      1_000,
    );
    recordRecipeStep(
      db,
      "desk",
      "pi-config",
      { action: "install", position: 0, command: "git clone", state: "failed", exitCode: 2 },
      2_000,
    );
    expect(listRecipeSteps(db, "desk", "pi-config")).toEqual([
      {
        action: "install",
        position: 0,
        command: "git clone",
        state: "failed",
        exitCode: 2,
        finishedAt: 2_000,
      },
    ]);
  });

  it("removing a recipe from the checklist drops its steps too", () => {
    const { db } = freshDb();
    addRecipeToHost(db, "desk", "pi-config");
    recordRecipeStep(db, "desk", "pi-config", {
      action: "install",
      position: 0,
      command: "git clone",
      state: "done",
    });
    removeRecipeFromHost(db, "desk", "pi-config");
    expect(listRecipeSteps(db, "desk", "pi-config")).toEqual([]);
  });

  it("survives a hub restart: the checklist, the last checks and the steps are all on disk", () => {
    const isolation = useIsolation();
    const file = join(isolation.dir, "hub.db");
    const first = openDatabase(file);
    addRecipeToHost(first, "desk", "pi-config");
    recordRecipeCheck(
      first,
      "desk",
      "pi-config",
      { local: { exitCode: 0, output: "abc" }, remote: { exitCode: 0, output: "abc" } },
      10,
    );
    recordRecipeStep(
      first,
      "desk",
      "pi-config",
      { action: "install", position: 0, command: "git clone", state: "done", exitCode: 0 },
      11,
    );
    first.close();

    const second = openDatabase(file);
    expect(listHostRecipes(second, "desk")).toEqual([
      {
        host: "desk",
        recipeId: "pi-config",
        status: "installed",
        localOutput: "abc",
        remoteOutput: "abc",
        checkedAt: 10,
      },
    ]);
    expect(listRecipeSteps(second, "desk", "pi-config")).toEqual([
      {
        action: "install",
        position: 0,
        command: "git clone",
        state: "done",
        exitCode: 0,
        finishedAt: 11,
      },
    ]);
    second.close();
  });
});
