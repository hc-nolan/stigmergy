// The service worker's notification path, evaluated outside a browser: a push payload shows a
// banner, and a click on that banner opens the session it names.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

interface FakeClient {
  url: string;
  focus: () => Promise<void>;
  postMessage: (message: unknown) => void;
}

interface Shown {
  title: string;
  options: { body?: string; tag?: string; data?: { id?: string }; icon?: string };
}

function worker(windows: FakeClient[]) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Shown[] = [];
  const focused: string[] = [];
  const posted: unknown[] = [];
  const opened: string[] = [];
  const clients = windows.map((client) => ({
    url: client.url,
    focus: async () => {
      focused.push(client.url);
    },
    postMessage: (message: unknown) => {
      posted.push(message);
    },
  }));
  const self = {
    location: { origin: "https://hub.example" },
    skipWaiting: () => {},
    clients: {
      claim: () => {},
      matchAll: async () => clients,
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
    registration: {
      showNotification: async (title: string, options: Shown["options"]) => {
        shown.push({ title, options });
      },
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    },
  };
  const source = readFileSync(join(import.meta.dirname, "..", "static", "sw.js"), "utf8");
  runInNewContext(source, { self, URL, encodeURIComponent, console });
  return { listeners, shown, focused, posted, opened };
}

async function dispatchPush(
  listeners: Map<string, (event: unknown) => void>,
  payload: unknown | undefined,
): Promise<void> {
  const waiting: Promise<void>[] = [];
  listeners.get("push")?.({
    data:
      payload === undefined
        ? null
        : {
            json: () => payload,
          },
    waitUntil: (promise: Promise<void>) => waiting.push(promise),
  });
  await Promise.all(waiting);
}

async function clickNotification(
  listeners: Map<string, (event: unknown) => void>,
  id: string,
): Promise<void> {
  const waiting: Promise<void>[] = [];
  listeners.get("notificationclick")?.({
    notification: { data: { id }, close: () => {} },
    waitUntil: (promise: Promise<void>) => waiting.push(promise),
  });
  await Promise.all(waiting);
}

describe("the console's service worker", () => {
  it("shows a pushed notification with the session it names", async () => {
    const { listeners, shown } = worker([]);
    await dispatchPush(listeners, {
      id: "box:abc",
      title: "my-project",
      body: "waiting for you",
      tag: "session:box:abc",
    });
    expect(shown).toEqual([
      {
        title: "my-project",
        options: {
          body: "waiting for you",
          tag: "session:box:abc",
          renotify: true,
          data: { id: "box:abc" },
          icon: "/apple-touch-icon.png",
        },
      },
    ]);
  });

  it("still shows a banner when a push has no readable payload", async () => {
    const { listeners, shown } = worker([]);
    await dispatchPush(listeners, undefined);
    expect(shown[0]).toMatchObject({ title: "Stigmergy", options: { body: "" } });
  });

  it("focuses an open console and asks it to open the session", async () => {
    const { listeners, focused, posted, opened } = worker([
      { url: "https://hub.example/", focus: async () => {}, postMessage: () => {} },
    ]);
    await clickNotification(listeners, "box:abc");
    expect(focused).toEqual(["https://hub.example/"]);
    expect(posted).toEqual([{ type: "open-session", id: "box:abc" }]);
    expect(opened).toEqual([]);
  });

  it("opens the console at the session when no page is open", async () => {
    const { listeners, focused, posted, opened } = worker([]);
    await clickNotification(listeners, "box:abc");
    expect(focused).toEqual([]);
    expect(posted).toEqual([]);
    expect(opened).toEqual(["https://hub.example/#box%3Aabc"]);
  });
});
