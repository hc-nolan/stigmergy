#!/usr/bin/env node
// The hostd bundle's entry point. The dispatch lives in cli.ts so a test peer can run the same
// daemon and relay at an older protocol version without compiling another bundle.

import { runCli } from "./cli.ts";

void runCli(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`hostd: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
