import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

// The web package's tests run in jsdom, because half of what this client does is markup: which
// control an operator is offered for a given capability list, what a button is called, what a
// keypress does. A rules module can be held to that only by mirroring the markup, so the component
// is mounted instead and the test asserts on what it rendered.
//
// jsdom rather than a real browser: `check` is the fast gate that runs on every PR and installs no
// browser (ADR 0014), and everything asserted here — an element exists, a click calls back, a
// modified Enter sends now — jsdom models faithfully.
export default defineConfig({
  // The plain Svelte plugin, not `sveltekit()`: a component test mounts one component and needs no
  // routes, adapter or app shell. A component that reaches for `$app/*` would have to move this to
  // `sveltekit()`, and none does.
  plugins: [svelte({ configFile: false })],
  // Svelte ships a server build beside the client one; without the browser condition Vitest picks
  // the server entry and `mount` refuses to exist.
  resolve: { conditions: ["browser"] },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.ts"],
    // The testing library's mount helper is a `.svelte.js` module, so the Svelte plugin has to see
    // it: left as an externalised dependency it reaches the test uncompiled and `$props()` throws
    // as a rune outside a component.
    server: { deps: { inline: [/@testing-library\/svelte/] } },
  },
});
