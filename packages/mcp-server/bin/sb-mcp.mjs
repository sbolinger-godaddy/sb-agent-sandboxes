#!/usr/bin/env node
import { main } from "../dist/index.js";

main().catch((error) => {
  process.stderr.write(`sb-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
