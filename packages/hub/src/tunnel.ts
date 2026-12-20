// An ssh tunnel the hub owns, so a host is reached the plainest way there is: a loopback port on
// this machine forwarded to hostd's loopback port on that one. The same connection can carry a
// reverse forward that exposes a hub port on the host as a loopback port there.
//
// Every tunnel asks ssh which key exchanges it supports and restricts KexAlgorithms to the hybrid
// post-quantum ones, so a machine that has none is refused rather than silently left on a classical
// exchange whose traffic could be recorded and read later.

import { type ChildProcess, spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";

/** Key exchanges allowed on a tunnel, most preferred first. Every one is hybrid. */
export const HYBRID_KEX = [
  "mlkem768x25519-sha256",
  "mlkem768nistp256-sha256",
  "sntrup761x25519-sha512@openssh.com",
  "sntrup761x25519-sha512",
] as const;

export interface SshTunnelOptions {
  /** Anything `ssh` takes as a destination: a ~/.ssh/config alias, or user@host. */
  ssh: string;
  /** The port hostd listens on on the host; the tunnel forwards it to a loopback port here. */
  remotePort: number;
  /** A reverse forward exposing a local hub port at a loopback port on the host. */
  remoteForward?: { localPort: number; remotePort: number };
  log(line: string): void;
  /** How long a fresh tunnel gets to accept a connection (default 8s). */
  waitMs?: number;
  /** The environment for the ssh child. Default: this process's. */
  env?: NodeJS.ProcessEnv;
}

const READY_POLL_MS = 100;
/** The tail of ssh's stderr, kept for the error a failed start reports. */
const STDERR_LINES = 12;
/** How long `ssh -Q kex` may take to answer. */
const KEX_PROBE_TIMEOUT_MS = 5_000;

export class SshTunnel {
  readonly #options: SshTunnelOptions;
  #child: ChildProcess | undefined;
  #port: number | undefined;
  /** One attempt at a time: every request on a down host must share it. */
  #starting: Promise<number> | undefined;
  /** The hybrid key-exchange list ssh accepts, asked once per tunnel. */
  #kex: Promise<string> | undefined;
  /** Aborted by `stop()`: cancels a key-exchange probe or a start waiting for its port. */
  readonly #stopController = new AbortController();
  #startWaiting: AbortController | undefined;
  #stderr: string[] = [];
  #stopping = false;

  constructor(options: SshTunnelOptions) {
    this.#options = options;
  }

  /** The local port, when the tunnel is up. */
  get port(): number | undefined {
    return this.#port;
  }

  get running(): boolean {
    return (
      this.#port !== undefined &&
      this.#child !== undefined &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null
    );
  }

  /**
   * The local port, starting the tunnel if it is down. Concurrent callers share one attempt; a
   * failure is reported to all of them and the next call tries again.
   */
  async ensure(): Promise<number> {
    if (this.#stopping) throw this.#stoppedError();
    if (this.running && this.#port !== undefined) return this.#port;
    this.#starting ??= this.#start().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #start(): Promise<number> {
    if (this.#stopping) throw this.#stoppedError();
    let kexPromise = this.#kex;
    if (kexPromise === undefined) {
      kexPromise = supportedHybridKex(
        this.#options.env ?? process.env,
        this.#stopController.signal,
      );
      this.#kex = kexPromise;
      // A probe that failed (ssh missing, a transient error) is retried on the next start; one
      // that succeeded is a property of this ssh and stays cached.
      const probing = kexPromise;
      probing.catch(() => {
        if (this.#kex === probing) this.#kex = undefined;
      });
    }
    const kex = await kexPromise;
    if (this.#stopping) throw this.#stoppedError();
    const local = await freePort();
    if (this.#stopping) throw this.#stoppedError();

    const args = this.#arguments(local, kex);
    this.#stderr = [];
    const child = spawn("ssh", args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: this.#options.env ?? process.env,
    });
    this.#child = child;
    let partial = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (this.#child !== child) return;
      partial += chunk;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        this.#stderr.push(trimmed);
        if (this.#stderr.length > STDERR_LINES) this.#stderr.shift();
        this.#options.log(`ssh ${this.#options.ssh}: ${trimmed}`);
      }
    });

    let up = false;
    let failStart: (error: Error) => void = () => {};
    const earlyExit = new Promise<never>((_, reject) => {
      failStart = reject;
    });
    // Nothing above may outlive its usefulness: a rejected race must not surface as an unhandled
    // rejection once the tunnel is up.
    earlyExit.catch(() => undefined);
    child.once("error", (error) => {
      if (this.#child !== child) return;
      this.#child = undefined;
      this.#port = undefined;
      if (up) {
        this.#options.log(`ssh ${this.#options.ssh}: ${error.message}`);
        return;
      }
      failStart(
        new Error(
          this.#detail(`ssh tunnel to ${this.#options.ssh} could not start: ${error.message}`),
        ),
      );
    });
    child.once("exit", (code, signal) => {
      if (this.#child !== child) return;
      this.#port = undefined;
      this.#child = undefined;
      if (!up) {
        failStart(
          new Error(
            this.#detail(
              `ssh tunnel to ${this.#options.ssh} exited before it was up (${code ?? signal ?? "unknown"})`,
            ),
          ),
        );
        return;
      }
      if (this.#stopping) return;
      this.#options.log(
        `ssh ${this.#options.ssh}: tunnel closed (${code ?? signal ?? "unknown"})${
          this.#stderr.length > 0 ? `: ${this.#stderr.at(-1)}` : ""
        }`,
      );
    });

    const waiting = new AbortController();
    this.#startWaiting = waiting;
    try {
      await Promise.race([
        waitForPort(local, this.#options.waitMs ?? 8000, waiting.signal),
        earlyExit,
      ]);
    } catch (error) {
      waiting.abort();
      if (this.#child === child) {
        this.#child = undefined;
        this.#port = undefined;
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      throw error;
    } finally {
      if (this.#startWaiting === waiting) this.#startWaiting = undefined;
      waiting.abort();
    }
    if (this.#stopping || this.#child !== child) {
      child.kill("SIGTERM");
      throw this.#stoppedError();
    }
    up = true;
    this.#port = local;
    this.#options.log(
      `ssh ${this.#options.ssh}: 127.0.0.1:${local} → 127.0.0.1:${this.#options.remotePort}${
        this.#options.remoteForward === undefined
          ? ""
          : `, -R 127.0.0.1:${this.#options.remoteForward.remotePort} → 127.0.0.1:${this.#options.remoteForward.localPort}`
      }`,
    );
    return local;
  }

  #arguments(localPort: number, kex: string): string[] {
    const { ssh, remotePort, remoteForward } = this.#options;
    const args = [
      "-N",
      "-T",
      // Never wait for a password: the hub has no terminal to answer one.
      "-o",
      "BatchMode=yes",
      // Fail the start instead of leaving a tunnel that forwards nothing.
      "-o",
      "ExitOnForwardFailure=yes",
      // The hostd token travels inside this tunnel, so an unknown or changed host key must fail
      // the start rather than be trusted on first contact or accepted as a new host.
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ConnectTimeout=8",
      "-o",
      `KexAlgorithms=${kex}`,
      "-L",
      `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    ];
    if (remoteForward !== undefined) {
      args.push("-R", `127.0.0.1:${remoteForward.remotePort}:127.0.0.1:${remoteForward.localPort}`);
    }
    args.push(ssh);
    return args;
  }

  /** Drop the tunnel. A child that ignores SIGTERM is killed rather than left behind. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#stopController.abort();
    this.#startWaiting?.abort();
    const child = this.#child;
    this.#child = undefined;
    this.#port = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2000).unref();
        }),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await this.#starting?.catch(() => {});
  }

  #stoppedError(): Error {
    return new Error(`the ssh tunnel to ${this.#options.ssh} is stopped`);
  }

  /** Everything ssh said, for the error a caller shows the operator. */
  #detail(message: string): string {
    const tail = this.#stderr.at(-1);
    return tail ? `${message}: ${tail}` : message;
  }
}

/**
 * The hybrid key exchanges `ssh` offers, as the comma-separated list for `KexAlgorithms`. A list
 * with only hybrids in it leaves ssh no classical exchange to negotiate, so an old machine is
 * refused instead of quietly downgraded.
 */
function supportedHybridKex(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("ssh tunnel stopped"));
      return;
    }
    const child = spawn("ssh", ["-Q", "kex"], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => {};
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      outcome();
    };
    onAbort = (): void => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("ssh tunnel stopped")));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("ssh -Q kex did not answer within 5 s")));
    }, KEX_PROBE_TIMEOUT_MS);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 8 * 1024) stderr += chunk;
    });
    child.once("error", (error) => {
      finish(() => reject(new Error(`could not ask ssh for its key exchanges: ${error.message}`)));
    });
    child.once("close", (code) => {
      finish(() => {
        if (code !== 0) {
          const tail = stderr.trim().split("\n").at(-1) ?? "";
          reject(
            new Error(
              `ssh -Q kex exited with ${code ?? "a signal"}${tail === "" ? "" : `: ${tail}`}`,
            ),
          );
          return;
        }
        const offered = new Set(
          stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        );
        const hybrids = HYBRID_KEX.filter((name) => offered.has(name));
        if (hybrids.length === 0) {
          reject(
            new Error(
              `ssh offers no hybrid post-quantum key exchange (needs one of ${HYBRID_KEX.join(", ")}); refusing to fall back to a classical exchange`,
            ),
          );
          return;
        }
        resolve(hybrids.join(","));
      });
    });
  });
}

/** A loopback port nobody is using, for ssh to forward in through. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("no free loopback port"));
      });
    });
  });
}

/** Resolve once something accepts on the port, or throw when the deadline passes or it is aborted. */
function waitForPort(port: number, waitMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + waitMs;
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = (): void => finish(new Error("tunnel start stopped"));
    if (signal.aborted) {
      reject(new Error("tunnel start stopped"));
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    const attempt = (): void => {
      if (done) return;
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        finish();
      });
      socket.once("error", () => {
        socket.destroy();
        if (done) return;
        if (Date.now() >= deadline) {
          finish(new Error(`nothing listening on 127.0.0.1:${port} after ${waitMs}ms`));
          return;
        }
        timer = setTimeout(attempt, READY_POLL_MS);
        timer.unref();
      });
    };
    attempt();
  });
}
