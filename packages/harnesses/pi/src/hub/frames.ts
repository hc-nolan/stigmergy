// Frames out of raw records.
//
// A harness's raw log holds records, not frames: a frame longer than `MAX_RECORD_BYTES` arrives as
// parts sharing `dir` and `more: true`, and each part's `data` stands alone (ADR 0009). This module
// joins them back into whole frames and decodes the bytes once, so the translator only ever sees a
// complete line. Nothing here is durable: at most one frame per direction is pending, and a resumed
// read starts on a record boundary, so a frame half-read at a restart is re-read whole.

import type { RawRecord } from "@stigmergy-dev/protocol";

export interface Frame {
  dir: "in" | "out" | "err";
  /** The record's `ts`: when the relay saw it, not when it was translated. */
  ts: number;
  /**
   * The raw offset of the record that opened this frame. For a frame in several parts, that is the
   * first part: the boundary a resume may start from.
   */
  offset: number;
  text: string;
}

interface Pending {
  dir: Frame["dir"];
  ts: number;
  offset: number;
  parts: Uint8Array[];
}

export interface FramesState {
  /** The frame in progress for each direction, while its parts keep arriving. */
  readonly pending: Readonly<Partial<Record<Frame["dir"], Pending>>>;
}

export const EMPTY_FRAMES: FramesState = { pending: {} };

const decoder = new TextDecoder("utf-8");

/**
 * Add one record, and get the frames it completed. An `exit` record is not a frame and returns
 * none; the caller reads it off the record itself.
 */
export function pushRecord(
  state: FramesState,
  record: RawRecord,
  offset: number,
): { state: FramesState; frames: Frame[] } {
  if (!("dir" in record)) return { state, frames: [] };

  const bytes =
    record.encoding === "base64"
      ? new Uint8Array(Buffer.from(record.data, "base64"))
      : new Uint8Array(Buffer.from(record.data, "utf8"));

  const previous = state.pending[record.dir];
  const parts = previous === undefined ? [bytes] : [...previous.parts, bytes];
  const ts = previous?.ts ?? record.ts;

  if (record.more === true) {
    return {
      state: {
        pending: {
          ...state.pending,
          [record.dir]: { dir: record.dir, ts, offset: previous?.offset ?? offset, parts },
        },
      },
      frames: [],
    };
  }

  const pending = { ...state.pending };
  delete pending[record.dir];
  const joined = parts.length === 1 ? (parts[0] as Uint8Array) : concatenate(parts);
  return {
    state: { pending },
    frames: [
      { dir: record.dir, ts, offset: previous?.offset ?? offset, text: decoder.decode(joined) },
    ],
  };
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
