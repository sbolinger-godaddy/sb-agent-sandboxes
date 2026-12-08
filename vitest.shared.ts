import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript sources (the
// "@sb-agent-sandboxes/source" export condition) so tests never depend on a
// stale `dist/`. The condition is namespaced because some dependencies (Pi)
// publish a plain "source" condition pointing at files they do not ship. The
// rest of the list is Vite's default server conditions minus "module": the
// AWS SDK's "module" builds use extensionless imports that Node cannot load,
// so tests take its "node" build, as Node itself does.
export default defineConfig({
  ssr: {
    resolve: {
      conditions: ["@sb-agent-sandboxes/source", "node", "development|production"],
    },
  },
  test: { include: ["src/**/*.test.ts"] },
});
