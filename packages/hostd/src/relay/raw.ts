// Bytes into raw records: one part per `dir` at most MAX_RECORD_BYTES long, UTF-8 when the bytes
// are valid UTF-8 and base64 when they are not. ADR 0009 fixes the shapes; this is the code that
// produces them, shared by the relay (which writes the log) and the fake host (which must behave
// identically in a test).

import { MAX_RECORD_BYTES } from "@stigmergy-dev/protocol";

export interface Part {
  data: string;
  encoding?: "base64";
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Parts of at most `max` bytes of `data` each, in order; empty input is one empty part. Text is
 * cut only between characters, so each part decodes on its own; base64 is cut on whole input
 * bytes, so each part is base64 on its own.
 */
export function toParts(bytes: Uint8Array, max: number = MAX_RECORD_BYTES): Part[] {
  const text = decodeUtf8(bytes);
  if (text !== undefined) {
    if (bytes.length <= max) return [{ data: text }];
    const parts: Part[] = [];
    let start = 0;
    while (start < bytes.length) {
      let end = Math.min(start + max, bytes.length);
      // Back off continuation bytes (10xxxxxx) so a character is never split.
      while (end < bytes.length && end > start && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
      parts.push({ data: utf8.decode(bytes.subarray(start, end)) });
      start = end;
    }
    return parts;
  }
  const step = Math.floor(max / 4) * 3;
  const parts: Part[] = [];
  for (let start = 0; start < bytes.length; start += step) {
    parts.push({
      data: Buffer.from(bytes.subarray(start, start + step)).toString("base64"),
      encoding: "base64",
    });
  }
  return parts;
}

/** The bytes of one part's `data`. */
export function partBytes(data: string, encoding: "base64" | undefined): Buffer {
  return encoding === "base64" ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
}

/** Bytes of `data` as MAX_RECORD_BYTES counts them. */
export function dataBytes(data: string, encoding: "base64" | undefined): number {
  return encoding === "base64" ? data.length : Buffer.byteLength(data, "utf8");
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isBase64(data: string): boolean {
  return BASE64.test(data);
}

/**
 * Splits a byte stream into lines. Each line is handed over without its `\n`; whatever is left
 * when the stream ends is a last line of its own.
 */
export class LineSplitter {
  #pending: Buffer[] = [];
  readonly #onLine: (line: Buffer) => void;

  constructor(onLine: (line: Buffer) => void) {
    this.#onLine = onLine;
  }

  push(chunk: Buffer): void {
    let start = 0;
    for (let index = chunk.indexOf(0x0a); index >= 0; index = chunk.indexOf(0x0a, start)) {
      this.#pending.push(chunk.subarray(start, index));
      this.#onLine(Buffer.concat(this.#pending));
      this.#pending = [];
      start = index + 1;
    }
    if (start < chunk.length) this.#pending.push(chunk.subarray(start));
  }

  end(): void {
    if (this.#pending.length === 0) return;
    const rest = Buffer.concat(this.#pending);
    this.#pending = [];
    this.#onLine(rest);
  }
}
