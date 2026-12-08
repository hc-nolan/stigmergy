// hostd's operations other than `relay.*`: fs, exec, inventory and companion install. There is no
// scoping and no sandbox (ADR 0021): a parameter is checked for shape and nothing else, because the
// host already runs whatever an agent asks it to.

import { execFile, spawn } from "node:child_process";
import { watch } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  type ContentHash,
  contentHash,
  type ExecExit,
  type ExecOutput,
  type FsChange,
  type FsEntry,
  type HostdParams,
  type HostdResult,
  type Inventory,
  isContentHash,
  MAX_CHUNK_BYTES,
  type Probe,
} from "@stigmergy-dev/protocol";
import { badParams, fromSystemError, HostdFailure } from "../failure.ts";
import { isBase64, toParts } from "../relay/raw.ts";

export interface OpContext {
  signal: AbortSignal;
  stream(item: unknown): void;
  protocolVersion: number;
}

// Params ------------------------------------------------------------------------------------

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badParams("params must be an object");
  }
  return value as Record<string, unknown>;
}

export function string(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) throw badParams(`${key} must be a string`);
  return value;
}

export function optional<T>(
  params: Record<string, unknown>,
  key: string,
  check: (value: unknown) => value is T,
  what: string,
): T | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (!check(value)) throw badParams(`${key} must be ${what}`);
  return value;
}

export const isOffset = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
export const isString = (value: unknown): value is string => typeof value === "string";
export const isArgv = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
export const isEnv = (value: unknown): value is Record<string, string> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((item) => typeof item === "string");

// fs ----------------------------------------------------------------------------------------

/**
 * The roots hostd advertises, and the one check a path gets: it must be absolute, and it is
 * resolved through symlinks so the answer names the file that is actually read. There is no
 * scoping, deliberately: a host with `exec` is a shell, so a prefix check protects nothing (ADR
 * 0021). `roots` is advisory, for recipes and the UI.
 */
export class Roots {
  readonly list: string[];

  constructor(roots: string[]) {
    this.list = roots.map((root) => resolve(root));
  }

  async check(path: unknown): Promise<string> {
    if (typeof path !== "string" || !isAbsolute(path)) throw badParams("path must be absolute");
    try {
      return await realpath(resolve(path));
    } catch (error) {
      throw fromSystemError(error, path);
    }
  }
}

export async function fsRead(roots: Roots, raw: unknown): Promise<HostdResult<"fs.read">> {
  const params = record(raw);
  const path = await roots.check(params.path);
  const offset = optional(params, "offset", isOffset, "a byte offset") ?? 0;
  const asked = optional(params, "length", isOffset, "a byte count") ?? MAX_CHUNK_BYTES;
  const length = Math.min(asked, MAX_CHUNK_BYTES);
  const info = await stat(path);
  if (!info.isFile()) throw badParams(`${path} is not a file`);
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, info.size - offset)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    return {
      data: buffer.subarray(0, bytesRead).toString("base64"),
      encoding: "base64",
      size: info.size,
      eof: offset + bytesRead >= info.size,
    };
  } finally {
    await file.close();
  }
}

export async function fsList(roots: Roots, raw: unknown): Promise<FsEntry[]> {
  const path = await roots.check(record(raw).path);
  const names = await readdir(path).catch((error: unknown) => {
    throw fromSystemError(error, path);
  });
  const entries: FsEntry[] = [];
  for (const name of names.sort()) {
    try {
      const info = await lstat(join(path, name));
      entries.push({
        name,
        kind: info.isFile()
          ? "file"
          : info.isDirectory()
            ? "dir"
            : info.isSymbolicLink()
              ? "symlink"
              : "other",
        size: info.size,
        mtime: Math.floor(info.mtimeMs),
      });
    } catch {
      // removed while listing
    }
  }
  return entries;
}

export async function fsWatch(roots: Roots, raw: unknown, ctx: OpContext): Promise<null> {
  const params = record(raw);
  const path = await roots.check(params.path);
  const recursive = optional(params, "recursive", isBoolean, "a boolean") ?? false;
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(path, { recursive, signal: ctx.signal }, (kind, name) => {
      const change: FsChange = { path: name ? join(path, name.toString()) : path, kind };
      ctx.stream(change);
    });
    watcher.on("close", resolve);
    watcher.on("error", (error) => {
      if ((error as Error).name === "AbortError") resolve();
      else reject(fromSystemError(error, path));
    });
  });
  return null;
}

// exec --------------------------------------------------------------------------------------

/** How much of a run's output hostd streams before it calls the run done and kills it. */
export const MAX_EXEC_OUTPUT_BYTES = 4 * 1024 * 1024;

/** A run nobody asked a deadline for: long enough for a clone or a build's first minute. */
export const DEFAULT_EXEC_TIMEOUT_MS = 120_000;

export async function runExec(
  raw: unknown,
  ctx: OpContext,
  base: { env: Record<string, string>; cwd: string; timeoutMs?: number },
): Promise<ExecExit> {
  const params = record(raw);
  const argv = optional(params, "argv", isArgv, "a list of strings");
  if (!argv || argv.length === 0) throw badParams("argv must name a command");
  const cwd = optional(params, "cwd", isString, "a path") ?? base.cwd;
  const env = optional(params, "env", isEnv, "a map of strings") ?? {};
  const stdin = optional(params, "stdin", isString, "a string");
  const stdinEncoding = optional(
    params,
    "stdinEncoding",
    (value): value is "base64" => value === "base64",
    '"base64"',
  );
  const timeoutMs =
    optional(params, "timeoutMs", isOffset, "a number of ms") ??
    base.timeoutMs ??
    DEFAULT_EXEC_TIMEOUT_MS;
  if (stdin !== undefined && stdinEncoding === "base64" && !isBase64(stdin)) {
    throw badParams("stdin is not base64");
  }

  const [file, ...args] = argv as [string, ...string[]];
  // Its own group, so a shell that started something does not outlive the run and hold its pipes
  // open: killing only `sh` leaves `yes` writing into a pipe nobody will ever close.
  const child = spawn(file, args, {
    cwd,
    env: { ...base.env, ...env },
    stdio: "pipe",
    detached: true,
  });
  const killGroup = (): void => {
    try {
      process.kill(-(child.pid ?? 0), "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (error) {
    throw fromSystemError(error, `exec ${file}`);
  }
  child.stdin.on("error", () => {});
  child.stdin.end(
    stdin === undefined
      ? undefined
      : Buffer.from(stdin, stdinEncoding === "base64" ? "base64" : "utf8"),
  );
  let streamed = 0;
  let truncated = false;
  const forward = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
    if (truncated) return;
    const room = MAX_EXEC_OUTPUT_BYTES - streamed;
    const part = chunk.length > room ? chunk.subarray(0, Math.max(0, room)) : chunk;
    for (const pieces of toParts(part)) {
      const item: ExecOutput = {
        stream,
        data: pieces.data,
        ...(pieces.encoding ? { encoding: pieces.encoding } : {}),
      };
      ctx.stream(item);
    }
    streamed += part.length;
    // Over the cap: the run is no longer ours to finish, and saying so beats pretending.
    if (streamed >= MAX_EXEC_OUTPUT_BYTES) {
      truncated = true;
      killGroup();
    }
  };
  child.stdout.on("data", forward("stdout"));
  child.stderr.on("data", forward("stderr"));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, timeoutMs);
  const onAbort = (): void => {
    killGroup();
  };
  // A cancel can arrive while the child was still starting: the signal is aborted already then,
  // and a listener added now would never fire.
  if (ctx.signal.aborted) onAbort();
  else ctx.signal.addEventListener("abort", onAbort, { once: true });
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
  });
  clearTimeout(timer);
  ctx.signal.removeEventListener("abort", onAbort);
  return {
    code,
    signal,
    ...(timedOut ? { timedOut: true } : {}),
    ...(!timedOut && truncated ? { truncated: true as const } : {}),
  };
}

// inventory ---------------------------------------------------------------------------------

const PROBE_TIMEOUT_MS = 10_000;

/** The first line of a probe's stdout, or null if it can't run, fails or says nothing. */
function runProbe(probe: Probe, env: Record<string, string>): Promise<string | null> {
  const [file, ...args] = probe;
  if (file === undefined) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: PROBE_TIMEOUT_MS }, (error, stdout) => {
      const line = String(stdout).split("\n")[0]?.trim() ?? "";
      resolve(error || line.length === 0 ? null : line);
    });
  });
}

async function runProbes(
  probes: unknown,
  env: Record<string, string>,
  key: string,
): Promise<Record<string, string | null>> {
  if (probes === undefined) return {};
  if (typeof probes !== "object" || probes === null || Array.isArray(probes)) {
    throw badParams(`${key} must map names to probes`);
  }
  const entries = Object.entries(probes);
  for (const [name, probe] of entries) {
    if (!isArgv(probe) || probe.length === 0) throw badParams(`${key}.${name} must be an argv`);
  }
  const versions = await Promise.all(entries.map(([, probe]) => runProbe(probe as Probe, env)));
  return Object.fromEntries(entries.map(([name], index) => [name, versions[index] ?? null]));
}

export async function inventory(
  raw: unknown,
  ctx: OpContext,
  host: { env: Record<string, string>; roots: Roots; hostdHash: ContentHash },
): Promise<Inventory> {
  const params = record(raw) as HostdParams<"inventory">;
  const [harnesses, tools] = await Promise.all([
    runProbes(params.harnesses, host.env, "harnesses"),
    runProbes(params.tools, host.env, "tools"),
  ]);
  return {
    os: process.platform,
    arch: process.arch,
    hostdHash: host.hostdHash,
    protocolVersion: ctx.protocolVersion,
    harnesses,
    // hostd's own node, whatever the hub probed.
    tools: { ...tools, node: process.version },
    roots: host.roots.list,
  };
}

// companion.install -------------------------------------------------------------------------

const COMPANION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Bundles being received, by name and hash. */
export class Companions {
  readonly #dir: string;
  readonly #uploads = new Map<string, { next: number; chunks: Buffer[] }>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /**
   * Where a companion lives. Its name and hash become a file name, so both are checked here,
   * for every caller: neither can carry a `/` or `..` out of the companions directory.
   */
  path(name: unknown, hash: unknown): string {
    if (typeof name !== "string" || !COMPANION_NAME.test(name)) {
      throw badParams("companion name must be a plain file name");
    }
    if (!isContentHash(hash)) throw badParams("companion hash must be a content hash");
    return join(this.#dir, `${name}-${hash}.mjs`);
  }

  async install(raw: unknown): Promise<HostdResult<"companion.install">> {
    const params = record(raw);
    const name = string(params, "name");
    const hash = params.hash as ContentHash;
    const path = this.path(name, hash);
    const index = optional(params, "index", isOffset, "a chunk index");
    if (index === undefined) throw badParams("index must be a chunk index");
    const last = optional(params, "last", isBoolean, "a boolean");
    if (last === undefined) throw badParams("last must be a boolean");
    if (params.encoding !== "base64") throw badParams('encoding must be "base64"');
    const chunk = params.chunk;
    if (typeof chunk !== "string" || !isBase64(chunk)) throw badParams("chunk must be base64");
    const bytes = Buffer.from(chunk, "base64");
    if (bytes.length > MAX_CHUNK_BYTES) {
      throw new HostdFailure(
        "too-large",
        `a chunk is at most MAX_CHUNK_BYTES (${MAX_CHUNK_BYTES})`,
      );
    }

    const key = `${name}\0${hash}`;
    if (index === 0) this.#uploads.set(key, { next: 0, chunks: [] });
    const upload = this.#uploads.get(key);
    if (!upload || upload.next !== index) {
      this.#uploads.delete(key);
      throw badParams(`chunk ${index} out of order: start again from 0`);
    }
    upload.chunks.push(bytes);
    upload.next += 1;
    if (!last) return { stored: false };

    this.#uploads.delete(key);
    const bundle = Buffer.concat(upload.chunks);
    const actual = await contentHash(bundle);
    if (actual !== hash) {
      throw new HostdFailure("hash-mismatch", `the bundle hashes to ${actual}, not ${hash}`);
    }
    await mkdir(this.#dir, { recursive: true });
    // Written aside and renamed, so a half-written bundle never has the final name.
    await writeFile(`${path}.partial`, bundle);
    await rename(`${path}.partial`, path);
    return { stored: true };
  }
}
