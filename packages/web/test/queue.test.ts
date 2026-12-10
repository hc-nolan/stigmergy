import type { QueuedMessage } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { imageLabel, queueActions, queueLabel } from "../src/lib/queue.ts";

// The queue's controls branch on capabilities and never on a harness's name (G9, ADR 0029). These
// are the rules the component reads, held here so a harness nobody has written yet is covered.

describe("what the queue offers", () => {
  it("offers send-now only where the harness can be steered", () => {
    expect(queueActions(["steer", "abort"]).steer).toBe(true);
    expect(queueActions(["abort", "permissions"]).steer).toBe(false);
    // A harness with no capabilities at all — a pty — still queues; it just cannot interrupt.
    expect(queueActions([]).steer).toBe(false);
  });

  it("says how much is waiting in words", () => {
    expect(queueLabel(0)).toBe("");
    expect(queueLabel(1)).toBe("1 message waiting");
    expect(queueLabel(3)).toBe("3 messages waiting");
  });

  it("counts the images rather than showing them: the data is the hub's", () => {
    const plain: QueuedMessage = { id: "q1", text: "no picture" };
    const one: QueuedMessage = { id: "q2", text: "one picture", images: 1 };
    const many: QueuedMessage = { id: "q3", text: "two pictures", images: 2 };
    expect(imageLabel(plain)).toBeUndefined();
    expect(imageLabel(one)).toBe("1 image");
    expect(imageLabel(many)).toBe("2 images");
  });
});
