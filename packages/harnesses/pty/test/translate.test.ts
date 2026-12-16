import type { RawChunk, RawRecord, SessionEvent } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { incompleteTail, initialPtyState, type PtyState, translatePty } from "../src/index.ts";

/** Records laid out the way a raw log would hold them, each with its offsets. */
function log(records: RawRecord[]): RawChunk[] {
  let offset = 0;
  return records.map((record) => {
    const size = JSON.stringify(record).length + 1;
    const chunk = { offset, next: offset + size, record };
    offset += size;
    return chunk;
  });
}

const out = (bytes: Uint8Array | string, ts = 1): RawRecord => ({
  ts,
  dir: "out",
  data: JSON.stringify({ t: "out", b: Buffer.from(bytes).toString("base64") }),
});
const size = (cols: number, rows: number): RawRecord => ({
  ts: 1,
  dir: "out",
  data: JSON.stringify({ t: "size", cols, rows }),
});

/** Every event and the last checkpoint, translating `chunks` from `state`. */
function run(chunks: RawChunk[], state: PtyState = initialPtyState()) {
  const events: SessionEvent[] = [];
  const checkpoints: number[] = [];
  let current = state;
  for (const chunk of chunks) {
    const batch = translatePty(current, chunk);
    current = batch.state;
    events.push(...batch.events.map((held) => held.event));
    checkpoints.push(batch.safeOffset);
  }
  return { events, checkpoints, state: current };
}

const text = (events: SessionEvent[]) =>
  events.flatMap((event) => (event.type === "terminal" ? [event.data] : [])).join("");

describe("the pty translator", () => {
  it("reads the first size as the terminal being up, and idle from then on", () => {
    const { events } = run(log([size(100, 40), size(80, 24)]));
    expect(events).toEqual([
      { type: "terminal-size", cols: 100, rows: 40 },
      { type: "status", status: "idle" },
      { type: "terminal-size", cols: 80, rows: 24 },
    ]);
  });

  it("turns base64 output into the text it was", () => {
    const { events } = run(log([out("\u001b[1mbold\u001b[0m\r\n")]));
    expect(events).toEqual([{ type: "terminal", data: "\u001b[1mbold\u001b[0m\r\n" }]);
  });

  it("completes a character cut across two frames, and holds the checkpoint until it is whole", () => {
    const bytes = Buffer.from("a€b"); // € is three bytes
    const chunks = log([out(bytes.subarray(0, 2)), out(bytes.subarray(2))]);
    const { events, checkpoints } = run(chunks);

    expect(text(events)).toBe("a€b");
    expect(events.filter((event) => event.type === "terminal")).toHaveLength(2);
    // After the first frame the cut bytes are only in memory, so a restart must read that frame again.
    expect(checkpoints).toEqual([chunks[0]?.offset, chunks[1]?.next]);
  });

  it("moves the checkpoint on once the bytes it waited for are used up", () => {
    // Each frame finishes the character before it and cuts the next, as a long run of CJK text
    // does. The checkpoint must follow along rather than stay at the first cut.
    const bytes = Buffer.from("一二三");
    const chunks = log([
      out(bytes.subarray(0, 2)),
      out(bytes.subarray(2, 5)),
      out(bytes.subarray(5, 8)),
      out(bytes.subarray(8)),
    ]);
    const { events, checkpoints } = run(chunks);
    expect(text(events)).toBe("一二三");
    expect(checkpoints).toEqual([
      chunks[0]?.offset,
      chunks[1]?.offset,
      chunks[2]?.offset,
      chunks[3]?.next,
    ]);
  });

  it("gives the same events when rebuilt from its checkpoint", () => {
    const bytes = Buffer.from("x€y€z");
    const chunks = log([
      size(80, 24),
      out(bytes.subarray(0, 2)),
      out(bytes.subarray(2, 5)),
      out(bytes.subarray(5)),
    ]);
    const whole = run(chunks);

    // Stop after the second chunk and restart from its checkpoint, as an adopting driver does: it
    // drops the events past the checkpoint and translates those frames again.
    const first = run(chunks.slice(0, 2));
    const checkpoint = first.checkpoints.at(-1) as number;
    const kept = run(chunks.filter((chunk) => chunk.next <= checkpoint)).events;
    const again = run(
      chunks.filter((chunk) => chunk.offset >= checkpoint),
      {
        status: "idle",
      },
    ).events;
    expect(text([...kept, ...again])).toBe(text(whole.events));
  });

  it("shows bytes that are not UTF-8 as U+FFFD, and leaves the log with them", () => {
    const { events } = run(log([out(new Uint8Array([0x61, 0xff, 0x62]))]));
    expect(text(events)).toBe("a�b");
  });

  it("emits nothing for input, which is a stub in the log", () => {
    const stub: RawRecord = { ts: 1, dir: "in", data: "", unlogged: true, bytes: 12 };
    expect(run(log([stub])).events).toEqual([]);
  });

  it("shows what the companion said on stderr", () => {
    const err: RawRecord = { ts: 1, dir: "err", data: "could not resize the terminal" };
    expect(run(log([err])).events).toEqual([
      { type: "raw", stream: "stderr", text: "could not resize the terminal" },
    ]);
  });

  it("ends with the exit, says a non-zero code plainly, and shows a cut character as it is", () => {
    const exit: RawRecord = { ts: 2, exit: { code: 3, signal: null } };
    const { events } = run(log([out(Buffer.from("€").subarray(0, 1)), exit]));
    expect(events).toEqual([
      { type: "terminal", data: "�" },
      { type: "status", status: "exited" },
      { type: "notice", level: "info", message: "exited with code 3" },
    ]);
  });

  it("joins an output frame that arrived in parts", () => {
    const whole = JSON.stringify({ t: "out", b: Buffer.from("hello").toString("base64") });
    const chunks = log([
      { ts: 1, dir: "out", data: whole.slice(0, 10), more: true },
      { ts: 1, dir: "out", data: whole.slice(10) },
    ]);
    const { events, checkpoints } = run(chunks);
    expect(events).toEqual([{ type: "terminal", data: "hello" }]);
    expect(checkpoints[0]).toBe(chunks[0]?.offset);
  });
});

describe("incompleteTail", () => {
  it("counts only the bytes of a character that has not finished", () => {
    const euro = Buffer.from("€");
    expect(incompleteTail(Buffer.from("ab"))).toBe(0);
    expect(incompleteTail(euro)).toBe(0);
    expect(incompleteTail(euro.subarray(0, 1))).toBe(1);
    expect(incompleteTail(euro.subarray(0, 2))).toBe(2);
    expect(incompleteTail(Buffer.from("🙂").subarray(0, 3))).toBe(3);
    // A stray continuation byte is not the start of anything: the decoder shows it as U+FFFD.
    expect(incompleteTail(new Uint8Array([0x61, 0x80]))).toBe(0);
  });
});
