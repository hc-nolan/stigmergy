import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HostdClient } from "@stigmergy-dev/hostd";
import { contentHash } from "@stigmergy-dev/protocol";
import {
  FAKE_SSH_ENV,
  FAKE_SYSTEMCTL_ENV,
  type Isolation,
  useIsolation,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ensureHostd, type HostdBundle } from "../src/install.ts";

// The remote install path, driven through the fake ssh first on the isolated PATH: the remote
// commands run locally in the isolation's HOME, and a test hostd bundle is the real hostd code
// importing a test fixture. No systemd is present unless the test enables the fake systemctl.

const FIXTURE = resolve(import.meta.dirname, "..", "..", "hostd", "test", "fixture-main.ts");

let iso: Isolation | undefined;
const clients: HostdClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

async function bundleFor(protocolVersion: number): Promise<HostdBundle> {
  const source = [
    `process.env.STIGMERGY_TEST_PROTOCOL_VERSION = ${JSON.stringify(String(protocolVersion))};`,
    `await import(${JSON.stringify(FIXTURE)});`,
    "",
  ].join("\n");
  const bytes = Buffer.from(source, "utf8");
  return { bytes, hash: await contentHash(bytes) };
}

function hostdPath(isolation: Isolation, hash: string): string {
  return join(isolation.dataDir, "stigmergy", `hostd-${hash}.mjs`);
}

function unitPath(isolation: Isolation): string {
  return join(isolation.configDir, "systemd", "user", "stigmergy-hostd@.service");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitGone(pid: number, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`process ${pid} is still alive`);
}

describe("installing hostd over ssh", () => {
  it("writes the bundle by content hash, starts it with nohup, and does not rewrite it", async () => {
    iso = useIsolation();
    const bundle = await bundleFor(2);
    const record = join(iso.dir, "ssh.jsonl");
    const env = { ...iso.env, [FAKE_SSH_ENV.record]: record };
    const first = await ensureHostd({ ssh: "desk", bundle, env });
    expect(first.runtime).toBe("nohup");
    expect(first.descriptor).toMatchObject({ hostdHash: bundle.hash, protocolVersion: 2 });
    expect(existsSync(unitPath(iso))).toBe(false);

    const path = hostdPath(iso, bundle.hash);
    expect(readFileSync(path)).toEqual(Buffer.from(bundle.bytes));
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const client = await HostdClient.connect(first.descriptor.url, first.descriptor.token);
    clients.push(client);
    expect((await client.call("inventory", {})).hostdHash).toBe(bundle.hash);

    const before = statSync(path).mtimeMs;
    const second = await ensureHostd({ ssh: "desk", bundle, env });
    expect(second.runtime).toBe("existing");
    expect(second.descriptor.pid).toBe(first.descriptor.pid);
    expect(readFileSync(path)).toEqual(Buffer.from(bundle.bytes));
    expect(statSync(path).mtimeMs).toBe(before);

    const starts = readFileSync(record, "utf8").trim().split("\n");
    expect(starts).toHaveLength(2);
    const argv = JSON.parse(starts[0] ?? "{}").argv as string[];
    expect(argv).toContain("BatchMode=yes");
    expect(argv).toContain("StrictHostKeyChecking=yes");
    expect(argv.some((arg) => arg.startsWith("KexAlgorithms="))).toBe(true);
    expect(argv.some((arg) => arg.includes("mlkem768x25519-sha256"))).toBe(true);
  }, 20_000);

  it("starts under the per-hash user unit when systemd is present, keeping relays out of its group", async () => {
    iso = useIsolation();
    const bundle = await bundleFor(2);
    const record = join(iso.dir, "systemctl.jsonl");
    const env = {
      ...iso.env,
      [FAKE_SYSTEMCTL_ENV.enabled]: "1",
      [FAKE_SYSTEMCTL_ENV.record]: record,
    };
    const ensured = await ensureHostd({ ssh: "desk", bundle, env });
    expect(ensured.runtime).toBe("systemd");
    expect(ensured.descriptor.hostdHash).toBe(bundle.hash);

    const unit = readFileSync(unitPath(iso), "utf8");
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain('hostd-%i.mjs" --hostd --hash %i');
    expect(unit).toContain(`Environment="XDG_DATA_HOME=${iso.dataDir}"`);
    expect(unit).toContain(`Environment="XDG_STATE_HOME=${iso.stateDir}"`);

    const calls = readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).argv as string[]);
    expect(calls.some((argv) => argv.includes("daemon-reload"))).toBe(true);
    const start = calls.find((argv) => argv.includes("start"));
    expect(start).toContain(`stigmergy-hostd@${bundle.hash}`);

    const client = await HostdClient.connect(ensured.descriptor.url, ensured.descriptor.token);
    clients.push(client);
    expect((await client.call("inventory", {})).hostdHash).toBe(bundle.hash);
  }, 20_000);

  it("rejects a bundle whose bytes do not match its hash and replaces a wrong file", async () => {
    iso = useIsolation();
    const bundle = await bundleFor(2);
    await expect(
      ensureHostd({
        ssh: "desk",
        bundle: { ...bundle, bytes: Buffer.from("not the hostd bundle", "utf8") },
        env: iso.env,
      }),
    ).rejects.toThrow(/do not match/);

    const path = hostdPath(iso, bundle.hash);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not hostd\n");
    const ensured = await ensureHostd({ ssh: "desk", bundle, env: iso.env });
    expect(ensured.descriptor.hostdHash).toBe(bundle.hash);
    expect(readFileSync(path)).toEqual(Buffer.from(bundle.bytes));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  }, 20_000);

  it("installs a new hash next to the old one and lets the old daemon drain away", async () => {
    iso = useIsolation();
    const oldBundle = await bundleFor(1);
    const newBundle = await bundleFor(2);
    const env = iso.env;
    const old = await ensureHostd({ ssh: "desk", bundle: oldBundle, env });
    expect(old.descriptor.protocolVersion).toBe(1);
    expect(existsSync(hostdPath(iso, oldBundle.hash))).toBe(true);

    const next = await ensureHostd({ ssh: "desk", bundle: newBundle, env });
    expect(next.descriptor.hostdHash).toBe(newBundle.hash);
    expect(next.descriptor.protocolVersion).toBe(2);
    expect(existsSync(hostdPath(iso, newBundle.hash))).toBe(true);
    expect(existsSync(hostdPath(iso, oldBundle.hash))).toBe(true);
    await waitGone(old.descriptor.pid);
  }, 20_000);
});
