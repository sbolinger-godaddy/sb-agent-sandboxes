import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";
import { contentSecurityPolicy } from "./src/shared/csp.js";

/** Writes the CSP meta tag: strict in a build, relaxed for the dev server. */
function csp(): Plugin {
  let devOrigin: string | undefined;
  return {
    name: "sb-csp",
    configureServer(server) {
      server.httpServer?.once("listening", () => {
        const address = server.httpServer?.address();
        if (typeof address === "object" && address) devOrigin = `http://localhost:${address.port}`;
      });
    },
    transformIndexHtml: (html, ctx) =>
      html.replace("__SB_CSP__", contentSecurityPolicy(ctx.server ? devOrigin : undefined)),
  };
}

// The main process's dependencies stay external and load from node_modules
// at run time; workspace packages from their built `dist/` (`pnpm dev` and
// `pnpm build` build them first). Nothing is packaged in this slice.
export default defineConfig({
  main: {},
  preload: {
    // Sandboxed preloads cannot `require` anything but `electron`: bundle it
    // all into one CommonJS file.
    build: {
      externalizeDeps: false,
      rolldownOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
    },
  },
  renderer: {
    plugins: [react(), csp()],
  },
});
