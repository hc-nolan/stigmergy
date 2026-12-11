// Frames out of raw records.
//
// pi's module, copied rather than imported: harnesses share nothing but `@stigmergy-dev/protocol` and
// the capability list (G8), and this rule — a frame longer than a record arrives in parts — is the
// raw log's, which both harnesses speak. When a third harness needs it, that is the moment it moves
// into the protocol (G10).
//
// A harness's raw log holds records, not frames: a frame longer than `MAX_RECORD_BYTES` arrives as
// parts sharing `dir` and `more: true`, and each part's `data` stands alone (ADR 0009). This module
// joins them back into whole frames and decodes the bytes once, so the translator only ever sees a
// complete line. Nothing here is durable: at most one frame per direction is pending, and completed
// frames that a pending one comes before wait in `held`.
//
// That holding is what makes the persisted offset honest. A record can be the middle of a line, so
// the last record read is not a place translation can restart from: emitting a later frame while an
// earlier one is unfinished would give the log a hole that a resume from the last safe offset
// translates twice. So nothing is emitted past an unfinished frame, the offset only advances over a
// contiguous prefix of the log, and a crash re-reads exactly what was not emitted.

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
  /** Frames that completed after an unfinished one, waiting for the log to catch up to them. */
  readonly held: readonly Frame[];
}

export const EMPTY_FRAMES: FramesState = { pending: {}, held: [] };

const decoder = new TextDecoder("utf-8");

/**
 * Add one record, and get the frames it completed and unblocked. An `exit` record is not a frame
 * and returns none; the caller reads it off the record itself.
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
  const start = previous?.offset ?? offset;

  if (record.more === true) {
    return {
      state: {
        pending: { ...state.pending, [record.dir]: { dir: record.dir, ts, offset: start, parts } },
        held: state.held,
      },
      frames: [],
    };
  }

  const pending = { ...state.pending };
  delete pending[record.dir];
  const joined = parts.length === 1 ? (parts[0] as Uint8Array) : concatenate(parts);
  const frame: Frame = { dir: record.dir, ts, offset: start, text: decoder.decode(joined) };
  const waiting = [...state.held, frame].sort((left, right) => left.offset - right.offset);
  const blocked = smallestPending(pending);
  const ready =
    blocked === undefined ? waiting : waiting.filter((candidate) => candidate.offset < blocked);
  return {
    state: {
      pending,
      held: waiting.filter((candidate) => !ready.includes(candidate)),
    },
    frames: ready,
  };
}

/**
 * Give up the frame in progress and release what was waiting behind it. The agent ended, so its
 * half-written line is not a frame and never will be; the complete frames after it still are.
 */
export function flushFrames(state: FramesState): { state: FramesState; frames: Frame[] } {
  return { state: EMPTY_FRAMES, frames: [...state.held].sort((a, b) => a.offset - b.offset) };
}

/** The lowest offset nothing has been emitted past, or `undefined` when the log is caught up. */
export function waitingOffset(state: FramesState): number | undefined {
  const offsets = [
    ...Object.values(state.pending).map((pending) => pending.offset),
    ...state.held.map((frame) => frame.offset),
  ];
  return offsets.length === 0 ? undefined : Math.min(...offsets);
}

function smallestPending(
  pending: Readonly<Partial<Record<Frame["dir"], Pending>>>,
): number | undefined {
  const offsets = Object.values(pending).map((entry) => entry.offset);
  return offsets.length === 0 ? undefined : Math.min(...offsets);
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
