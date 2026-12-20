// A test hostd entry point: the same daemon and relay, at the protocol version a test names.
// A copied bundle wrapper imports this file so the install path runs real processes.

import { runCli } from "../src/cli.ts";

const raw = process.env.STIGMERGY_TEST_PROTOCOL_VERSION;
const protocolVersion = raw === undefined ? undefined : Number(raw);
await runCli(process.argv.slice(2), {
  ...(protocolVersion !== undefined && Number.isInteger(protocolVersion)
    ? { protocolVersion }
    : {}),
});
