import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectPaths } from "./vitest-projects.mjs";

// The failure this guards: a package whose tests never run, because the project glob missed it. It
// happened once and nothing said so, so the rule is checked rather than remembered.

const PACKAGES = join(import.meta.dirname, "..", "packages");

function directories(path) {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

describe("vitest projects", () => {
  it("has a project for every package, and no project for a slot folder", () => {
    const projects = projectPaths(PACKAGES);
    const seen = new Set(projects);

    for (const name of directories(PACKAGES)) {
      const dir = join(PACKAGES, name);
      const isPackage = existsSync(join(dir, "package.json"));
      if (isPackage) {
        expect(seen.has(dir), `${name} is a package but is not a project`).toBe(true);
        continue;
      }
      // A slot folder: its packages are the projects, it is not one itself.
      expect(seen.has(dir), `${name} is a slot folder but was made a project`).toBe(false);
      for (const child of directories(dir)) {
        const nested = join(dir, child);
        if (existsSync(join(nested, "package.json"))) {
          expect(seen.has(nested), `${name}/${child} is a package but is not a project`).toBe(true);
        }
      }
    }
  });

  it("lists each project once, so its tests cannot run twice", () => {
    const projects = projectPaths(PACKAGES);
    expect(new Set(projects).size).toBe(projects.length);
    // The regression in one line: the pi harness is a project.
    expect(projects).toContain(join(PACKAGES, "harnesses", "pi"));
  });
});
