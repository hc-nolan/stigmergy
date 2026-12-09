// A command's frame on its way to the agent: one JSON line, split the way hostd accepts it.
//
// `relay.input` takes at most `MAX_RECORD_BYTES` of `data` per call, and a longer frame goes as
// parts marked `more` (ADR 0009). A prompt carrying images is the case that reaches it: base64 in
// the JSON puts a photograph well past the limit. A frame that fits is one plain-text part, which
// is the shape a raw log's `in` record has always had.

import { MAX_RECORD_BYTES } from "@stigmergy-dev/protocol";

/** One `relay.input` call: a whole frame, or one part of one. */
export interface InputPart {
  data: string;
  encoding?: "base64";
  /** More parts of the same frame follow this one. */
  more?: true;
}

/** Base64 is four characters per three bytes, so this many bytes fill one part exactly. */
const PART_BYTES = Math.floor(MAX_RECORD_BYTES / 4) * 3;

/**
 * The parts one frame goes as, in order. Text that fits stays text; a longer frame goes as base64
 * parts, cut on whole bytes so the agent gets back exactly the JSON that was sent — base64 is the
 * one encoding that can be cut without splitting a character.
 */
export function inputParts(frame: string): InputPart[] {
  const bytes = Buffer.from(frame, "utf8");
  if (bytes.length <= MAX_RECORD_BYTES) return [{ data: frame }];
  const parts: InputPart[] = [];
  for (let start = 0; start < bytes.length; start += PART_BYTES) {
    const end = Math.min(start + PART_BYTES, bytes.length);
    parts.push({
      data: bytes.subarray(start, end).toString("base64"),
      encoding: "base64",
      ...(end < bytes.length ? { more: true as const } : {}),
    });
  }
  return parts;
}
