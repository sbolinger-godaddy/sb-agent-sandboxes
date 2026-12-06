import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript sources (the
// "@sb-agent-sandboxes/source" export condition) so tests never depend on a
// stale `dist/`. The condition is namespaced because some dependencies (Pi)
// publish a plain "source" condition pointing at files they do not ship. The
// rest of the list is Vite's default server conditions.
export default defineConfig({
  ssr: {
    resolve: {
      conditions: ["@sb-agent-sandboxes/source", "module", "node", "development|production"],
    },
  },
  test: { include: ["src/**/*.test.ts"] },
});
