// A stand-in for `systemctl --user` in tests. It is disabled unless FAKE_SYSTEMCTL=1, so a test
// host without systemd falls through to the nohup path by default. When enabled, `start` launches
// the bundle named by a stigmergy-hostd@<hash> unit detached, and every call is recorded.

import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { FAKE_SYSTEMCTL_ENV } from "./env.ts";

const argv = process.argv.slice(2);
const record = process.env[FAKE_SYSTEMCTL_ENV.record];
if (record !== undefined && record !== "") {
  appendFileSync(record, `${JSON.stringify({ argv, pid: process.pid })}\n`);
}
if (process.env[FAKE_SYSTEMCTL_ENV.enabled] !== "1") {
  process.stderr.write("fake systemctl: no user systemd here\n");
  process.exit(1);
}

const user = argv.includes("--user");
if (!user) {
  process.stderr.write("fake systemctl: only --user is supported\n");
  process.exit(1);
}

const action = argv.find((arg) => !arg.startsWith("-"));
if (action === "show-environment" || action === "daemon-reload") {
  process.exit(0);
}
if (action === "start") {
  const unit = argv.find((arg) => arg.startsWith("stigmergy-hostd@"));
  const hash = unit?.slice("stigmergy-hostd@".length);
  if (hash === undefined || !/^sha384-[0-9a-f]{96}$/.test(hash)) {
    process.stderr.write(`fake systemctl: not a hostd unit: ${unit ?? ""}\n`);
    process.exit(1);
  }
  const data = join(
    process.env.XDG_DATA_HOME ?? join(process.env.HOME ?? ".", ".local", "share"),
    "stigmergy",
  );
  const state = join(
    process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? ".", ".local", "state"),
    "stigmergy",
  );
  const bundle = join(data, `hostd-${hash}.mjs`);
  const log = openSync(join(state, `hostd-${hash}.log`), "a", 0o600);
  const child = spawn(process.execPath, [bundle, "--hostd", "--hash", hash], {
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env,
  });
  closeSync(log);
  child.unref();
  process.exit(0);
}
process.stderr.write(`fake systemctl: unsupported action ${action ?? ""}\n`);
process.exit(1);
