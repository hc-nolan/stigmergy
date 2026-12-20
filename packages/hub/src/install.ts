// Getting hostd onto a machine over ssh, and finding the one that is running.
//
// The hub owns the bundle, hashes the bytes it is about to ship and runs one ssh command that
// verifies the remote copy, writes it only when it differs, starts it under a systemd user unit or
// nohup, and prints the live hostd descriptors. A previous hostd keeps running while its relays do.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { type HostdDescriptor, parseHostdDescriptor } from "@stigmergy-dev/hostd";
import { type ContentHash, contentHash, isContentHash } from "@stigmergy-dev/protocol";
import { connectSshHost, type HostLink, HostRouter } from "./host.ts";
import { hybridKex } from "./tunnel.ts";

const HOSTD_MARKER = "__STIGMERGY_HOSTD__ ";
const RUNTIME_MARKER = "__STIGMERGY_RUNTIME__ ";
const DEFAULT_TIMEOUT_MS = 40_000;
const MAX_CAPTURE = 64 * 1024;

export interface HostdBundle {
  bytes: Uint8Array;
  hash: ContentHash;
}

/** Read the built hostd bundle and hash the exact bytes an install will send. */
export async function readHostdBundle(path: string): Promise<HostdBundle> {
  const bytes = readFileSync(path);
  return { bytes, hash: await contentHash(bytes) };
}

export interface EnsureHostdOptions {
  /** Anything ssh takes as a destination: a ~/.ssh/config alias, or user@host. */
  ssh: string;
  bundle: HostdBundle;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface ConnectRemoteHostOptions extends EnsureHostdOptions {
  log?: (line: string) => void;
  remoteForward?: { localPort: number; remotePort: number };
  dialTimeoutMs?: number;
}

export interface ConnectedRemoteHost {
  router: HostRouter;
  descriptor: HostdDescriptor;
  descriptors: HostdDescriptor[];
}

export type HostdRuntime = "systemd" | "nohup" | "existing";

export interface EnsuredHostd {
  runtime: HostdRuntime;
  /** The descriptor for the bundle hash just ensured. */
  descriptor: HostdDescriptor;
  /** Every live hostd descriptor on the host, including the current one. */
  descriptors: HostdDescriptor[];
}

/**
 * Make sure the bundle is installed on the host by content hash, start it when it is not already
 * running, and return the live hostd descriptors. Existing bundles are not overwritten.
 */
export async function ensureHostd(options: EnsureHostdOptions): Promise<EnsuredHostd> {
  const { bundle, ssh } = options;
  if (!isContentHash(bundle.hash)) throw new TypeError("a hostd bundle needs a content hash");
  if ((await contentHash(bundle.bytes)) !== bundle.hash) {
    throw new Error("the hostd bundle's bytes do not match its hash");
  }
  const env = options.env ?? process.env;
  const kex = await hybridKex(env, new AbortController().signal);
  const script = hostdInstallScript(bundle.hash);
  const args = [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    `KexAlgorithms=${kex}`,
    ssh,
    `sh -c ${shellQuote(script)}`,
  ];
  const result = await runSsh(args, env, bundle.bytes, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || "no output";
    throw new Error(
      `could not install hostd on ${ssh} (ssh exited ${result.code}): ${redactTokens(detail)}`,
    );
  }
  const runtime = parseRuntime(result.stdout);
  const descriptors = parseDescriptors(result.stdout);
  const descriptor = descriptors.find((candidate) => candidate.hostdHash === bundle.hash);
  if (descriptor === undefined) {
    throw new Error(
      `hostd ${bundle.hash} was installed on ${ssh} but did not come up; ssh said: ${redactTokens(result.stdout.trim())}`,
    );
  }
  return { runtime, descriptor, descriptors };
}

/**
 * Ensure hostd by content hash on a remote host, dial the current hostd and any older live one, and
 * route sessions to the hostd that spawned them.
 */
export async function connectRemoteHost(
  options: ConnectRemoteHostOptions,
): Promise<ConnectedRemoteHost> {
  const ensured = await ensureHostd(options);
  const log = options.log ?? (() => {});
  const env = options.env ?? process.env;
  const current = await connectSshHost({
    ssh: options.ssh,
    port: portOfDescriptor(ensured.descriptor),
    token: ensured.descriptor.token,
    log,
    env,
    ...(options.remoteForward === undefined ? {} : { remoteForward: options.remoteForward }),
    ...(options.dialTimeoutMs === undefined ? {} : { dialTimeoutMs: options.dialTimeoutMs }),
  });
  const older: HostLink[] = [];
  for (const descriptor of ensured.descriptors) {
    if (descriptor.pid === ensured.descriptor.pid) continue;
    if (descriptor.hostdHash === ensured.descriptor.hostdHash) continue;
    try {
      const link = await connectSshHost({
        ssh: options.ssh,
        port: portOfDescriptor(descriptor),
        token: descriptor.token,
        log,
        env,
        ...(options.dialTimeoutMs === undefined ? {} : { dialTimeoutMs: options.dialTimeoutMs }),
      });
      older.push(link);
    } catch (error) {
      log(`could not reach older hostd ${descriptor.hostdHash}: ${describeError(error)}`);
    }
  }
  const router = new HostRouter({ current, older, log });
  await router.bindSessions();
  return { router, descriptor: ensured.descriptor, descriptors: ensured.descriptors };
}

function portOfDescriptor(descriptor: HostdDescriptor): number {
  const port = Number(new URL(descriptor.url).port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`hostd descriptor has no usable port: ${descriptor.url}`);
  }
  return port;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseRuntime(output: string): HostdRuntime {
  for (const line of output.split("\n")) {
    if (!line.startsWith(RUNTIME_MARKER)) continue;
    const value = line.slice(RUNTIME_MARKER.length).trim();
    if (value === "systemd" || value === "nohup" || value === "existing") return value;
  }
  throw new Error(
    `the hostd install on the host did not say how it started: ${redactTokens(output.trim())}`,
  );
}

/** Remove bearer tokens from captured output before it goes into an error message. */
function redactTokens(text: string): string {
  return text.replace(/"token":"[^"]*"/g, '"token":"[redacted]"');
}

function parseDescriptors(output: string): HostdDescriptor[] {
  const seen = new Set<string>();
  const descriptors: HostdDescriptor[] = [];
  for (const line of output.split("\n")) {
    if (!line.startsWith(HOSTD_MARKER)) continue;
    let value: unknown;
    try {
      value = JSON.parse(line.slice(HOSTD_MARKER.length)) as unknown;
    } catch {
      continue;
    }
    const descriptor = parseHostdDescriptor(value);
    if (descriptor === undefined) continue;
    const key = `${descriptor.pid}\u0000${descriptor.hostdHash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    descriptors.push(descriptor);
  }
  return descriptors;
}

interface SshResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runSsh(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin: Uint8Array,
  timeoutMs: number,
): Promise<SshResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      return next.length > MAX_CAPTURE ? next.slice(-MAX_CAPTURE) : next;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = append(stdout, Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = append(stderr, Buffer.from(chunk));
    });
    child.stdin.on("error", () => {
      // The remote command may exit before consuming the bundle; the exit status says why.
    });
    child.stdin.end(stdin);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`ssh did not finish within ${Math.round(timeoutMs / 1000)}s`));
      }, 2000);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      reject(new Error(`could not run ssh: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) {
        reject(new Error(`ssh did not finish within ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      if (signal !== null) {
        reject(new Error(`ssh was killed by ${signal}`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

/** Quote for a POSIX shell: single quotes, with an embedded single quote closed and reopened. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * One remote script: verify the bundle at its content-hash path, write it from stdin when it
 * differs, start hostd when no live one has that hash, and list live descriptors.
 */
function hostdInstallScript(hash: ContentHash): string {
  return `set -eu
umask 077
HASH='${hash}'
NODE=$(command -v node || true)
if [ -z "$NODE" ]; then
  echo 'node is not installed on this host' >&2
  exit 1
fi
DATA_ROOT="\${XDG_DATA_HOME:-$HOME/.local/share}"
STATE_ROOT="\${XDG_STATE_HOME:-$HOME/.local/state}"
DATA="$DATA_ROOT/stigmergy"
STATE="$STATE_ROOT/stigmergy"
CONF="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
BUNDLE="$DATA/hostd-$HASH.mjs"
DESC="$STATE/hostd-$HASH.json"
mkdir -p "$DATA" "$STATE"
need=1
if [ -f "$BUNDLE" ]; then
  if vers=$("$NODE" "$BUNDLE" --version 2>/dev/null); then
    expected="\\"hostdHash\\":\\"$HASH\\""
    case "$vers" in
      *"$expected"*) need=0 ;;
    esac
  fi
fi
if [ "$need" -eq 1 ]; then
  tmp="$BUNDLE.tmp.$$"
  cat > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$BUNDLE"
else
  cat > /dev/null
fi
running=0
if [ -f "$DESC" ]; then
  pid=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$DESC" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then running=1; fi
fi
if [ "$running" -eq 1 ]; then
  runtime=existing
else
  rm -f "$DESC"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    runtime=systemd
    mkdir -p "$CONF"
    cat > "$CONF/stigmergy-hostd@.service" <<EOF
[Unit]
Description=Stigmergy host daemon (%i)
After=default.target

[Service]
Type=simple
Environment="XDG_DATA_HOME=$DATA_ROOT"
Environment="XDG_STATE_HOME=$STATE_ROOT"
ExecStart="$NODE" "$DATA/hostd-%i.mjs" --hostd --hash %i
KillMode=process
Restart=no

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user start "stigmergy-hostd@$HASH"
  else
    runtime=nohup
    nohup "$NODE" "$BUNDLE" --hostd --hash "$HASH" >> "$STATE/hostd-$HASH.log" 2>&1 </dev/null &
  fi
  waited=0
  while [ ! -s "$DESC" ]; do
    if [ "$waited" -ge 100 ]; then
      echo "hostd $HASH did not write $DESC" >&2
      if [ -f "$STATE/hostd-$HASH.log" ]; then tail -n 20 "$STATE/hostd-$HASH.log" >&2; fi
      exit 1
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
fi
printf '${RUNTIME_MARKER}%s\\n' "$runtime"
for f in "$STATE"/hostd-*.json; do
  [ -f "$f" ] || continue
  p=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$f" 2>/dev/null || true)
  [ -n "$p" ] || continue
  if kill -0 "$p" 2>/dev/null; then
    printf '${HOSTD_MARKER}'
    cat "$f"
  fi
done`;
}
