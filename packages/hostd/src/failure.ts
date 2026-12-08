// One operation's failure. hostd sends `{type: "error", error: {code, message}}` and the client
// throws this, so the code survives the socket and the hub can tell "not found" from "too large".

import type { HostdErrorCode } from "@stigmergy-dev/protocol";

export class HostdFailure extends Error {
  readonly code: HostdErrorCode;

  constructor(code: HostdErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function badParams(message: string): HostdFailure {
  return new HostdFailure("bad-params", message);
}

/** A failure for an error a Node call threw: `not-found` for ENOENT, `failed` for the rest. */
export function fromSystemError(error: unknown, what: string): HostdFailure {
  if (error instanceof HostdFailure) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return new HostdFailure(code === "ENOENT" ? "not-found" : "failed", `${what}: ${message}`);
}
