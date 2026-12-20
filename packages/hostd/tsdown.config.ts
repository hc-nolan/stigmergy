import { defineConfig } from "tsdown";

/**
 * The host daemon and relay, as one file. It carries the protocol package inside it, so a host that
 * receives the bundle needs Node and nothing else. The file keeps a stable name; the hub hashes
 * the bytes it ships and stores them as `hostd-<hash>.mjs` on the host.
 */
export default defineConfig({
  entry: { hostd: "src/main.ts" },
  outDir: "dist",
  format: "esm",
  platform: "node",
  target: "node22",
  dts: false,
  clean: true,
  deps: { alwaysBundle: [/.*/] },
  outExtensions: () => ({ js: ".mjs" }),
});
