import { defineConfig } from "vitest/config";

// Synthesizing four stacks with cdk-nag takes a few seconds.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 } });
