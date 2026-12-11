import { defineConfig } from "tsdown";

/**
 * The claude companion, as one file (ADR 0003).
 *
 * `src/host/main.ts` is what hostd runs — `node <bundle> <the harness's argv>` — so the file has to
 * carry its own code: every dependency is bundled, and no `node_modules` travels to the host with
 * it. The one import deliberately left alone is the Agent SDK, which is resolved on the machine
 * that owns the session rather than installed by this repository (ADR 0032 §1). It is imported
 * through a variable, so the bundler never sees a specifier to resolve and a host without it gets
 * the companion's own `host_error`, not a bundle that failed to build here.
 *
 * The file keeps a stable name. Its version is the hash of its bytes, taken by the hub when it ships
 * them, and the name a host stores it under is `<name>-<hash>.mjs` (hostd's `companion.install`).
 */
export default defineConfig({
  entry: { claude: "src/host/main.ts" },
  outDir: "dist",
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  deps: { alwaysBundle: [/.*/] },
  outExtensions: () => ({ js: ".mjs" }),
});
