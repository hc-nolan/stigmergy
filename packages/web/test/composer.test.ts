import { describe, expect, it } from "vitest";
import { composerActions } from "../src/lib/composer.ts";

// What the composer offers branches on whether a turn is in flight and on the harness's capability
// list, never on the harness's name (G9). The same rules the queue's send-now reads (ADR 0029).

describe("what the composer offers", () => {
  it("offers the interrupt only while a turn runs, and only where the harness can be steered", () => {
    expect(composerActions(true, ["steer", "abort"]).steer).toBe(true);
    // Nothing to interrupt: the idle send already starts a turn, so a second action would be noise.
    expect(composerActions(false, ["steer"]).steer).toBe(false);
    // A harness that cannot be steered still queues; it just cannot interrupt.
    expect(composerActions(true, ["abort"]).steer).toBe(false);
    expect(composerActions(true, []).steer).toBe(false);
  });

  it("says what the plain send will do before it is pressed", () => {
    expect(composerActions(true, ["steer"]).submitLabel).toBe("Queue");
    expect(composerActions(false, ["steer"]).submitLabel).toBe("Send");
  });

  it("says where a message typed mid-turn goes", () => {
    expect(composerActions(true, []).hint).toBe(
      "Message the agent — it waits for this turn to end",
    );
    expect(composerActions(false, []).hint).toBe("Message the agent");
  });
});
