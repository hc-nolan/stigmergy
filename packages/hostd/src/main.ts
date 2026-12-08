// The hostd bundle's entry point: one file, dispatched by its first flag.
//
// `--relay` is a session's relay (ADR 0020). With no flag it is hostd itself, whose operations
// arrive with the host daemon's own work; until then it says so rather than pretending.

import { parseRelayArgs, type RelayMainOptions, runRelay } from "./relay/main.ts";

const argv = process.argv.slice(2);

if (argv[0] !== "--relay") {
  process.stderr.write(
    "hostd: only --relay is implemented so far; the daemon's operations come with the hub.\n",
  );
  process.exit(2);
}

let options: RelayMainOptions;
try {
  options = parseRelayArgs(argv.slice(1));
} catch (error) {
  process.stderr.write(`relay: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}

try {
  // Not process.exit: an answer already written to a peer's socket still has to reach it, and the
  // loop is empty once the relay has closed everything it opened.
  process.exitCode = (await runRelay(options)) ?? 0;
} catch (error) {
  process.stderr.write(`relay: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
