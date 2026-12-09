import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { projectPaths } from "./scripts/vitest-projects.mjs";

// Every package is its own project. The discovery lives in `scripts/vitest-projects.mjs` so a test
// can hold it to the rule, because the two simpler spellings both failed silently — a harness's
// tests ran nowhere at all — and nothing said so.
const projects = projectPaths(join(import.meta.dirname, "packages"));

export default defineConfig({
  test: {
    projects: [
      ...projects,
      // The guard scripts sit outside the workspace, because CI runs them with nothing installed.
      // Their tests run with everything else.
      { test: { name: "scripts", include: ["scripts/**/*.test.mjs"] } },
    ],
    // Packages start empty. Drop this once every package has a test.
    passWithNoTests: true,
  },
});
