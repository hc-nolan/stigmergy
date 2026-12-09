// Which workspace directories are Vitest projects.
//
// Every package is a project. A *slot* folder (`harnesses`, `forges`, `trackers`) groups packages
// rather than being one, and is recognised by the absence of a `package.json`. That rule is the
// whole of this module so a test can hold the config to it: the alternative spellings both failed
// silently — `packages/*` also matched the slot folder, whose default include then recursed and ran
// its children's tests twice, and excluding the folder with a `!` pattern dropped its children too,
// which is how a harness's tests ran nowhere at all.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The projects under `packages`: one per package, one level into a slot folder. */
export function projectPaths(packagesDir) {
  const projects = [];
  for (const name of directories(packagesDir)) {
    const dir = join(packagesDir, name);
    if (existsSync(join(dir, "package.json"))) {
      projects.push(dir);
      continue;
    }
    for (const child of directories(dir)) {
      const nested = join(dir, child);
      if (existsSync(join(nested, "package.json"))) projects.push(nested);
    }
  }
  return projects;
}

/** Every package directory the same walk can see, whether or not it became a project. */
export function packageDirs(packagesDir) {
  return projectPaths(packagesDir);
}

function directories(path) {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}
