import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript sources (the "source" export
// condition) so tests never depend on a stale `dist/`. The rest of the list
// is Vite's default server conditions.
export default defineConfig({
  ssr: { resolve: { conditions: ["source", "module", "node", "development|production"] } },
  test: { include: ["src/**/*.test.ts"] },
});
