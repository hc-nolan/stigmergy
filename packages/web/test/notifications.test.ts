import type { SessionId } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubClient } from "../src/lib/hub.svelte.ts";
import NotifyBell from "../src/lib/NotifyBell.svelte";
import {
  listenForSessionOpen,
  notifyPreference,
  sessionFromHash,
  sessionFromWorkerMessage,
  setNotifyPreference,
} from "../src/lib/notifications.ts";

const SESSION = "box:11111111-1111-4111-8111-111111111111" as SessionId;

afterEach(() => {
  cleanup();
  setNotifyPreference(false);
  vi.restoreAllMocks();
});

describe("opening the session a notification names", () => {
  it("reads the session out of the URL a closed-page notification opened", () => {
    expect(sessionFromHash(`#${encodeURIComponent(SESSION)}`)).toBe(SESSION);
    expect(sessionFromHash("#not a session")).toBeUndefined();
    expect(sessionFromHash("")).toBeUndefined();
  });

  it("reads the session out of the service worker's message, and ignores anything else", () => {
    expect(sessionFromWorkerMessage({ type: "open-session", id: SESSION })).toBe(SESSION);
    expect(sessionFromWorkerMessage({ type: "open-session", id: "nope" })).toBeUndefined();
    expect(sessionFromWorkerMessage({ type: "other", id: SESSION })).toBeUndefined();
    expect(sessionFromWorkerMessage(undefined)).toBeUndefined();
  });

  it("asks the client to open the session when the worker message arrives", () => {
    const open = vi.fn<(sessionId: SessionId) => Promise<void>>(async () => {});
    const hub = { open } as unknown as HubClient;
    const target = new EventTarget();
    const stop = listenForSessionOpen(hub, target);
    target.dispatchEvent(
      new MessageEvent("message", { data: { type: "open-session", id: SESSION } }),
    );
    expect(open).toHaveBeenCalledWith(SESSION);
    stop();
    target.dispatchEvent(
      new MessageEvent("message", { data: { type: "open-session", id: SESSION } }),
    );
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("the notification bell", () => {
  it("says push could not be registered instead of showing itself as on", async () => {
    const pushInfo = vi.fn(async () => undefined);
    const hub = { pushInfo } as unknown as HubClient;
    const serviceWorker = {
      register: vi.fn(async () => ({ active: true })),
      ready: Promise.resolve(null),
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorker,
      configurable: true,
    });
    const notification = {
      permission: "default",
      requestPermission: async () => "granted",
    };
    Object.defineProperty(window, "Notification", { value: notification, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });

    render(NotifyBell, { props: { hub } });
    const button = screen.getByTestId("notify");
    await fireEvent.click(button);

    expect(await screen.findByTestId("notify-problem")).not.toBeNull();
    expect(button.getAttribute("data-on")).toBe("false");
    expect(notifyPreference()).toBe(false);
    await waitFor(() => expect(pushInfo).toHaveBeenCalled());
  });
});
