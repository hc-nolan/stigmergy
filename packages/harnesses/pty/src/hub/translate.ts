// The pty translator: the companion's frames into `terminal` events.
//
// Output arrives as base64, so the raw log holds the terminal's exact bytes. They are decoded here,
// and a character cut across two frames is completed from the next one: its first bytes wait in the
// state, and the checkpoint stays at the frame they came from until it is whole, so a translator
// rebuilt from that checkpoint reads them again rather than losing them.

import type {
  HarnessTranslator,
  RawChunk,
  SessionStatus,
  TranslatedBatch,
  TranslatedEvent,
} from "@stigmergy-dev/protocol";

export interface PtyState {
  status: SessionStatus;
  /** The output frame still being joined from parts, if one is: its first record and its bytes. */
  part?: { offset: number; ts: number; bytes: string } | undefined;
  /** The first bytes of a character the last frame cut, as base64, and where that frame started. */
  carry?: { offset: number; bytes: string } | undefined;
}

/** A stderr line longer than this is clipped in the event; the raw log has all of it. */
const MAX_ERR_CHARS = 2000;

const decoder = new TextDecoder("utf-8");

export function initialPtyState(): PtyState {
  return { status: "starting" };
}

export function translatePty(state: PtyState, chunk: RawChunk): TranslatedBatch<PtyState> {
  const record = chunk.record;
  const events: TranslatedEvent[] = [];
  const next: PtyState = { ...state };

  if ("exit" in record) {
    // A cut character at the very end will never be completed, so it is shown as it is.
    if (state.carry !== undefined) {
      const tail = decoder.decode(Buffer.from(state.carry.bytes, "base64"));
      events.push({ ts: record.ts, event: { type: "terminal", data: tail } });
      next.carry = undefined;
    }
    next.part = undefined;
    next.status = "exited";
    events.push({ ts: record.ts, event: { type: "status", status: "exited" } });
    const { code, signal } = record.exit;
    // A terminal's exit code is the command's answer, not a fault, so it is said plainly.
    if (signal !== null || (code !== null && code !== 0)) {
      events.push({
        ts: record.ts,
        event: {
          type: "notice",
          level: "info",
          message: signal !== null ? `ended by ${signal}` : `exited with code ${code}`,
        },
      });
    }
    return { state: next, events, safeOffset: chunk.next };
  }

  if (record.dir === "in") return { state: next, events, safeOffset: pinned(next, chunk.next) };

  if (record.dir === "err") {
    const text =
      record.data.length > MAX_ERR_CHARS ? record.data.slice(0, MAX_ERR_CHARS) : record.data;
    if (text.trim() !== "")
      events.push({ ts: record.ts, event: { type: "raw", stream: "stderr", text } });
    return { state: next, events, safeOffset: pinned(next, chunk.next) };
  }

  // An `out` frame, possibly in parts: the companion keeps each one inside a record, but a frame
  // that did arrive in parts is joined rather than read as two halves of JSON.
  const bytes = Buffer.from(record.data, record.encoding === "base64" ? "base64" : "utf8");
  const joined =
    state.part === undefined
      ? bytes
      : Buffer.concat([Buffer.from(state.part.bytes, "base64"), bytes]);
  const ts = state.part?.ts ?? record.ts;
  const start = state.part?.offset ?? chunk.offset;
  if (record.more === true) {
    next.part = { offset: start, ts, bytes: joined.toString("base64") };
    return { state: next, events, safeOffset: pinned(next, chunk.next) };
  }
  next.part = undefined;

  let frame: { t?: unknown; b?: unknown; cols?: unknown; rows?: unknown };
  try {
    frame = JSON.parse(joined.toString("utf8"));
  } catch {
    events.push({
      ts,
      event: {
        type: "notice",
        level: "warning",
        message: "the terminal sent a frame that is not JSON",
      },
    });
    return { state: next, events, safeOffset: pinned(next, chunk.next) };
  }

  if (frame.t === "size" && typeof frame.cols === "number" && typeof frame.rows === "number") {
    events.push({ ts, event: { type: "terminal-size", cols: frame.cols, rows: frame.rows } });
    // The first size is the terminal being up. A terminal has no turns, so it is idle from here
    // on, and a prompt goes straight to it rather than waiting in the queue.
    if (state.status === "starting") {
      next.status = "idle";
      events.push({ ts, event: { type: "status", status: "idle" } });
    }
  } else if (frame.t === "out" && typeof frame.b === "string") {
    const carried =
      state.carry === undefined ? Buffer.alloc(0) : Buffer.from(state.carry.bytes, "base64");
    const fresh = Buffer.from(frame.b, "base64");
    const all = Buffer.concat([carried, fresh]);
    const cut = incompleteTail(all);
    const text = decoder.decode(all.subarray(0, all.length - cut));
    if (text !== "") events.push({ ts, event: { type: "terminal", data: text } });
    // The checkpoint belongs to the earliest frame whose bytes are still held: an older frame only
    // while some of its bytes are in the new cut, otherwise this one.
    next.carry =
      cut === 0
        ? undefined
        : {
            offset: cut > fresh.length ? (state.carry?.offset ?? start) : start,
            bytes: all.subarray(all.length - cut).toString("base64"),
          };
  } else {
    events.push({
      ts,
      event: {
        type: "notice",
        level: "warning",
        message: "the terminal sent a frame this hub does not know",
      },
    });
  }
  return { state: next, events, safeOffset: pinned(next, chunk.next) };
}

/** Where translation may restart: before any bytes this state still holds, or past this chunk. */
function pinned(state: PtyState, next: number): number {
  const offsets = [state.part?.offset, state.carry?.offset].filter(
    (offset) => offset !== undefined,
  );
  return offsets.length === 0 ? next : Math.min(...offsets);
}

/**
 * How many bytes at the end of `bytes` start a UTF-8 character that the rest has not arrived for.
 * Bytes that cannot start a character at all are left to the decoder, which shows them as U+FFFD.
 */
export function incompleteTail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back] as number;
    if ((byte & 0b1100_0000) === 0b1000_0000) continue;
    const length = byte >= 0b1111_0000 ? 4 : byte >= 0b1110_0000 ? 3 : byte >= 0b1100_0000 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
}

export function ptyTranslator(): HarnessTranslator<PtyState> {
  return { initial: initialPtyState, translate: translatePty };
}
