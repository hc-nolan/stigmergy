import type { SessionEvent, SessionStatus } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import {
  NOTIFY_RATE_MS,
  Notifier,
  type NotifyInput,
  type NotifyPayload,
  notificationFor,
} from "../src/index.ts";

function input(patch: Partial<NotifyInput> & { event?: SessionEvent } = {}): NotifyInput {
  const event: SessionEvent = patch.event ?? { type: "status", status: "idle" };
  return {
    id: "box:abc",
    title: "my-project",
    terminal: false,
    event,
    previous: "running",
    watchingAnywhere: false,
    ...patch,
  };
}

const status = (value: SessionStatus): SessionEvent => ({ type: "status", status: value });

describe("what a notification says", () => {
  it("announces a finished turn with how long it ran", () => {
    const finished = notificationFor(input({ turnMs: 160_000 }));
    expect(finished).toMatchObject({ title: "my-project", body: "finished · 2m40s" });
    expect(finished?.tag).toBe("session:box:abc");
    expect(notificationFor(input())?.body).toBe("finished");
    expect(notificationFor(input({ turnMs: 320 }))?.body).toBe("finished");
  });

  it("needs a running turn before an idle one is a finish", () => {
    expect(notificationFor(input({ previous: "idle" }))).toBeNull();
    expect(notificationFor(input({ previous: "starting" }))).toBeNull();
    expect(notificationFor(input({ event: status("running") }))).toBeNull();
    expect(notificationFor(input({ event: status("starting"), previous: "running" }))).toBeNull();
  });

  it("announces a waiting card without putting its words in the payload", () => {
    const permission = notificationFor(
      input({
        event: { type: "permission", id: "p1", kind: "confirm", title: "Run a secret command?" },
      }),
    );
    expect(permission?.body).toBe("waiting for you");
    expect(JSON.stringify(permission)).not.toContain("secret command");
    const question = notificationFor(
      input({
        event: {
          type: "question",
          id: "q1",
          questions: [{ question: "which?", options: [{ label: "a" }, { label: "b" }] }],
        },
      }),
    );
    expect(question?.body).toBe("has a question for you");
    const many = notificationFor(
      input({
        event: {
          type: "question",
          id: "q2",
          questions: [
            { question: "one?", options: [] },
            { question: "two?", options: [] },
          ],
        },
      }),
    );
    expect(many?.body).toBe("has 2 questions for you");
  });

  it("announces a dead session and an idle close", () => {
    expect(notificationFor(input({ event: status("error") }))?.body).toBe("failed");
    expect(notificationFor(input({ event: status("exited"), previous: "idle" }))?.body).toBe(
      "exited",
    );
    expect(notificationFor(input({ idleClosed: true }))?.body).toBe("closed after inactivity");
  });

  it("does not announce turns or cards for a terminal, only its death and close", () => {
    expect(notificationFor(input({ terminal: true }))).toBeNull();
    expect(
      notificationFor(
        input({
          terminal: true,
          event: { type: "permission", id: "p", kind: "confirm", title: "run?" },
        }),
      ),
    ).toBeNull();
    expect(
      notificationFor(input({ terminal: true, event: status("exited"), previous: "idle" }))?.body,
    ).toBe("exited");
  });

  it("treats replayed events as history", () => {
    expect(notificationFor(input({ replaying: true }))).toBeNull();
    expect(notificationFor(input({ replaying: true, idleClosed: true }))).toBeNull();
  });

  it("clips the session name and ignores an event with no session", () => {
    const long = notificationFor(input({ title: "x".repeat(400) }));
    expect(long?.title.length).toBeLessThanOrEqual(60);
    expect(long?.title.endsWith("…")).toBe(true);
    expect(notificationFor(input({ id: "" }))).toBeNull();
  });
});

function recorder(): {
  pages: NotifyPayload[];
  pushes: NotifyPayload[];
  notifier: Notifier;
  at: (now: number) => void;
} {
  let now = 1_000_000;
  const pages: NotifyPayload[] = [];
  const pushes: NotifyPayload[] = [];
  const notifier = new Notifier({
    page: (payload) => pages.push(payload),
    push: (payload) => pushes.push(payload),
    now: () => now,
  });
  return { pages, pushes, notifier, at: (value: number) => (now = value) };
}

describe("how often the operator is interrupted", () => {
  it("sends one notification per session per window on both channels", () => {
    const { pages, pushes, notifier, at } = recorder();
    expect(notifier.notify(input())).toBeDefined();
    expect(pages.length).toBe(1);
    expect(pushes.length).toBe(1);
    expect(notifier.notify(input())).toBeUndefined();
    expect(pages.length).toBe(1);
    at(1_000_000 + NOTIFY_RATE_MS + 1);
    expect(notifier.notify(input())).toBeDefined();
    expect(pages.length).toBe(2);
  });

  it("keeps a separate window per session", () => {
    const { pages, notifier } = recorder();
    notifier.notify(input());
    notifier.notify(input({ id: "box:other", title: "another session" }));
    expect(pages.length).toBe(2);
  });

  it("delivers to the page only when some page is looking at the session", () => {
    const { pages, pushes, notifier } = recorder();
    expect(notifier.notify(input({ watchingAnywhere: true }))).toBeDefined();
    expect(pages.length).toBe(1);
    expect(pushes.length).toBe(0);
  });

  it("never lets an earlier turn notice drown a waiting card", () => {
    const { pages, pushes, notifier } = recorder();
    expect(notifier.notify(input())).toBeDefined();
    const card = input({
      event: { type: "permission", id: "p1", kind: "confirm", title: "Allow?" },
    });
    expect(notifier.notify(card)).toBeDefined();
    expect(pages.map((payload) => payload.body)).toEqual(["finished", "waiting for you"]);
    expect(pushes.map((payload) => payload.body)).toEqual(["finished", "waiting for you"]);
  });

  it("rate limits cards among themselves while keeping their own window", () => {
    const { pages, notifier, at } = recorder();
    const first = input({
      event: { type: "permission", id: "p1", kind: "confirm", title: "Allow?" },
    });
    expect(notifier.notify(first)).toBeDefined();
    expect(
      notifier.notify(
        input({ event: { type: "permission", id: "p2", kind: "confirm", title: "Again?" } }),
      ),
    ).toBeUndefined();
    expect(
      notifier.notify(input({ event: { type: "question", id: "q1", questions: [] } })),
    ).toBeUndefined();
    at(1_000_000 + NOTIFY_RATE_MS + 1);
    expect(notifier.notify(first)).toBeDefined();
    expect(pages.map((payload) => payload.body)).toEqual(["waiting for you", "waiting for you"]);
  });

  it("does not spend the rate-limit window on a decision that says nothing", () => {
    const { pages, notifier } = recorder();
    expect(notifier.notify(input({ replaying: true }))).toBeUndefined();
    expect(notifier.notify(input())).toBeDefined();
    expect(pages.length).toBe(1);
  });

  it("keeps the other channel working when one throws", () => {
    const pushes: NotifyPayload[] = [];
    const lines: string[] = [];
    const notifier = new Notifier({
      page: () => {
        throw new Error("no sockets");
      },
      push: (payload) => pushes.push(payload),
      log: (line) => lines.push(line),
    });
    expect(notifier.notify(input())).toBeDefined();
    expect(pushes.length).toBe(1);
    expect(lines.length).toBe(1);
  });
});
