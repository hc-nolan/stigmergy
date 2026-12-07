import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      // A client-only SPA: the hub serves build/ and falls back to 200.html for app routes.
      adapter: adapter({ fallback: "200.html" }),
    }),
  ],
});
