import type { SessionInfo } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { hint, showsUnread } from "../src/lib/sessions.ts";

// What the list says about a session (ADR 0029). The states are exclusive in the order they matter:
// a turn in flight is louder than a card, which is louder than an answer nobody has read.

type Row = Pick<SessionInfo, "busy" | "waiting" | "unread" | "status">;

const quiet = (over: Partial<Row> = {}): Row => ({ busy: false, status: "idle", ...over });

describe("a session's one line", () => {
  it("says the loudest thing first", () => {
    expect(hint(quiet({ busy: true, waiting: true, unread: true }))).toBe("working");
    expect(hint(quiet({ waiting: true, unread: true }))).toBe("waiting on you");
    expect(hint(quiet({ unread: true }))).toBe("unread");
    expect(hint(quiet({ status: "exited" }))).toBe("exited");
  });

  it("marks an answer nobody has opened, and only that", () => {
    expect(showsUnread(quiet({ unread: true }))).toBe(true);
    expect(showsUnread(quiet())).toBe(false);
    expect(showsUnread(quiet({ status: "running", busy: true }))).toBe(false);
  });
});
