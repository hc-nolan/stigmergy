import { defineConfig } from "tsdown";

/**
 * The pty companion, as one file. It imports nothing but Node, so the bundle is its own code; the
 * hub hashes the bytes when it ships them, and the host stores them as `pty-<hash>.mjs`.
 */
export default defineConfig({
  entry: { pty: "src/host/main.ts" },
  outDir: "dist",
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  outExtensions: () => ({ js: ".mjs" }),
});
