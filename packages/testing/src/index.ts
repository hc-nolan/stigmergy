// @stigmergy-dev/testing: fake harnesses, a fake hostd and test isolation. What the rest of the
// repo tests against; nothing here ships.

export {
  encodeMessage,
  HostdCallError,
  HostdClient,
  HostdClient as HostdTestClient,
  type HubConnection,
  type PendingRequest,
} from "@stigmergy-dev/hostd";
export * from "./fake-claude/index.ts";
export { FAKE_HOSTD_HASH, FakeHost, type FakeHostOptions } from "./fake-host/host.ts";
export { FakeRelay } from "./fake-host/relay.ts";
export { FakeOidc, type FakeOidcOptions } from "./fake-oidc.ts";
export * from "./fake-pi/index.ts";
export { FAKE_SSH_DEFAULT_KEX, FAKE_SSH_ENV } from "./fake-ssh/env.ts";
export { FAKE_SYSTEMCTL_ENV } from "./fake-systemctl/env.ts";
export {
  alive,
  FAKE_BIN,
  type Isolation,
  isolate,
  markedPids,
  reap,
  TEST_ID_ENV,
} from "./isolation.ts";
export {
  matches,
  type Script,
  type ScriptRule,
  type ScriptStep,
  substitute,
  writeScript,
} from "./script.ts";
export { useIsolation } from "./vitest.ts";
