import { describe, expect, expectTypeOf, it } from "vitest";
import {
  chunkBytes,
  HOSTD_OPS,
  type HostdOp,
  type HostdParams,
  type HostdRequest,
  type HostdStreamItem,
  isHostdOp,
  isRawExit,
  MAX_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  MAX_RECORD_BYTES,
  type RawChunk,
  type RawRecord,
} from "../src/index.ts";

describe("hostd operations", () => {
  it("are exactly the fixed set, each listed once", () => {
    expect(new Set(HOSTD_OPS).size).toBe(HOSTD_OPS.length);
    expectTypeOf<(typeof HOSTD_OPS)[number]>().toEqualTypeOf<HostdOp>();
    expect(isHostdOp("relay.read")).toBe(true);
    expect(isHostdOp("relay.history")).toBe(false);
  });

  it("type each request's params by its op", () => {
    const read: HostdRequest = {
      type: "request",
      id: 1,
      op: "relay.read",
      params: { sessionId: "desk:0b9e7c1a-3f2d-4c5e-8a7b-1c2d3e4f5a6b", after: 0, follow: true },
    };
    expect(read.op).toBe("relay.read");
    // @ts-expect-error relay.read resumes from a byte offset, not a seq
    const bad: HostdParams<"relay.read"> = { sessionId: "desk:x", seq: 3 };
    expect(bad).toBeDefined();
  });

  it("stream only from the operations that follow or produce output", () => {
    expectTypeOf<HostdStreamItem<"relay.read">>().toEqualTypeOf<RawChunk>();
    expectTypeOf<HostdStreamItem<"relay.list">>().toBeNever();
    expectTypeOf<HostdStreamItem<"inventory">>().toBeNever();
  });

  it("make the relay's id the hub-minted session id", () => {
    expectTypeOf<HostdParams<"relay.spawn">["sessionId"]>().toEqualTypeOf<`${string}:${string}`>();
  });
});

describe("raw log records", () => {
  it("cover both directions and the exit", () => {
    const records: RawRecord[] = [
      { ts: 1, dir: "in", data: '{"type":"prompt","text":"hi"}' },
      { ts: 2, dir: "out", data: '{"type":"agent_start"}' },
      { ts: 3, dir: "err", data: "warning" },
      { ts: 4, exit: { code: 0, signal: null } },
    ];
    expect(records.map(isRawExit)).toEqual([false, false, false, true]);
  });

  it("join an oversized frame's parts", () => {
    const parts: RawRecord[] = [
      { ts: 1, dir: "out", data: '{"a":', more: true },
      { ts: 1, dir: "out", data: "1}" },
    ];
    const joined = parts.map((part) => ("data" in part ? part.data : "")).join("");
    expect(JSON.parse(joined)).toEqual({ a: 1 });
  });
});

describe("chunking", () => {
  it("leaves room for base64 and the envelope inside one frame", () => {
    const base64Length = Math.ceil(MAX_CHUNK_BYTES / 3) * 4;
    expect(base64Length).toBeLessThan(MAX_FRAME_BYTES - 64 * 1024);
  });

  it("splits in order and reassembles to the same bytes", () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, i) => i);
    const chunks = chunkBytes(bytes, 4);
    expect(chunks.map((chunk) => chunk.length)).toEqual([4, 4, 2]);
    expect(Uint8Array.from(chunks.flatMap((chunk) => [...chunk]))).toEqual(bytes);
  });

  it("never exceeds the cap", () => {
    const chunks = chunkBytes(new Uint8Array(MAX_CHUNK_BYTES * 2 + 1));
    expect(chunks).toHaveLength(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(MAX_CHUNK_BYTES);
  });

  it("sends an empty payload as one empty chunk, and refuses a bad size", () => {
    expect(chunkBytes(new Uint8Array(0))).toHaveLength(1);
    expect(() => chunkBytes(new Uint8Array(1), 0)).toThrow(RangeError);
  });
});

describe("review follow-ups", () => {
  it("copies chunks, so reusing the source buffer cannot corrupt a send in flight", () => {
    const source = Uint8Array.from([1, 2, 3, 4]);
    const chunks = chunkBytes(source, 2);
    source.fill(0);
    expect(chunks.map((chunk) => [...chunk])).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it("refuses a non-integer chunk size", () => {
    expect(() => chunkBytes(new Uint8Array(4), 1.5)).toThrow(RangeError);
  });

  it("keeps a worst-case escaped record inside one message", () => {
    // Every byte a control character: JSON writes each as six (`\u0000`).
    const data = "\u0000".repeat(MAX_RECORD_BYTES);
    const chunk: RawChunk = { offset: 0, next: 1, record: { ts: Date.now(), dir: "out", data } };
    const message = JSON.stringify({ type: "stream", id: 1, item: chunk });
    expect(new TextEncoder().encode(message).length).toBeLessThan(MAX_FRAME_BYTES);
  });

  it("sends a frame larger than one record to the agent as parts", () => {
    const parts: HostdParams<"relay.input">[] = [
      { sessionId: "desk:0b9e7c1a-3f2d-4c5e-8a7b-1c2d3e4f5a6b", frame: '{"a":', more: true },
      { sessionId: "desk:0b9e7c1a-3f2d-4c5e-8a7b-1c2d3e4f5a6b", frame: "1}" },
    ];
    expect(JSON.parse(parts.map((part) => part.frame).join(""))).toEqual({ a: 1 });
  });
});

describe("chunkBytes with a view-returning subclass", () => {
  // Node's Buffer is a Uint8Array whose `slice` returns a view, not a copy.
  class ViewSlice extends Uint8Array {
    override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
      return this.subarray(start, end);
    }
  }

  it("still copies", () => {
    const source = new ViewSlice([1, 2, 3, 4]);
    const chunks = chunkBytes(source, 2);
    source.fill(0);
    expect(chunks.map((chunk) => [...chunk])).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(chunkBytes(new ViewSlice(0))[0]).not.toBeInstanceOf(ViewSlice);
  });
});

describe("base64 parts", () => {
  it("join as decoded bytes, not as base64 text", () => {
    const bytes = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x01]);
    const parts = chunkBytes(bytes, 2).map((chunk) => btoa(String.fromCharCode(...chunk)));
    const joined = Uint8Array.from(
      parts.flatMap((part) => [...atob(part)].map((char) => char.charCodeAt(0))),
    );
    expect(joined).toEqual(bytes);
    // Concatenating the base64 text instead breaks at the first padded part.
    expect(() => atob(parts.join(""))).toThrow();
  });
});
