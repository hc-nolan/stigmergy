import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Every package is its own project; the slot folders only group packages.
    projects: [
      "packages/*",
      "!packages/{harnesses,forges,trackers}",
      "packages/{harnesses,forges,trackers}/*",
      // The guard scripts sit outside the workspace, because CI runs them with nothing installed.
      // Their tests run with everything else.
      { test: { name: "scripts", include: ["scripts/**/*.test.mjs"] } },
    ],
    // Packages start empty. Drop this once every package has a test.
    passWithNoTests: true,
  },
});
