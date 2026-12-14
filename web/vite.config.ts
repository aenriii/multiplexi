import { defineConfig } from "vite";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  // `npm run dev` talks to `wrangler dev` for the API and sync socket.
  server: { proxy: { "/v1": { target: "http://127.0.0.1:8787", ws: true } } },
  build: { target: "es2022" },
});
