#!/usr/bin/env node
// Runs the built CLI. From the repository: `pnpm build`, then `node packages/egress-broker/bin/sb-egress.mjs`.
import { main } from "../dist/main.js";

process.exitCode = await main(process.argv.slice(2));
