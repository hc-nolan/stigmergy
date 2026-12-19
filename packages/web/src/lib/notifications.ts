// The page's half of device notifications: permission, the service worker and the push
// subscription. What to say and whether the operator should be interrupted is the hub's decision;
// this side raises the banner on this device.

import { isSessionId, type SessionId } from "@stigmergy-dev/protocol";
import type { HubClient } from "./hub.svelte.ts";

export interface NotifyPayload {
  id: string;
  title: string;
  body: string;
  tag: string;
}

export interface PushDeviceInfo {
  label: string;
  addedAt: number;
}

export interface PushInfo {
  enabled: boolean;
  publicKey?: string;
  devices: PushDeviceInfo[];
}

const NOTIFY_KEY = "stigmergy.notify";

/** Whether this page can raise a notification at all. A bell that cannot work is not offered. */
export function notificationsSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.Notification !== "undefined" &&
    "serviceWorker" in navigator &&
    window.isSecureContext !== false
  );
}

/** Whether this device asked to be told, not whether the console can tell it. */
export function notifyPreference(): boolean {
  try {
    return window.localStorage.getItem(NOTIFY_KEY) === "true";
  } catch {
    return false;
  }
}

export function setNotifyPreference(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(NOTIFY_KEY, "true");
    else window.localStorage.removeItem(NOTIFY_KEY);
  } catch {
    // Private browsing can refuse storage; the toggle still works for this page's lifetime.
  }
}

/** Whether notifications are on and allowed on this device right now. */
export function notificationsOn(): boolean {
  return notificationsSupported() && window.Notification.permission === "granted";
}

/**
 * The registration to raise notifications from, registering the worker on first use. `ready`
 * rather than `register` because `register` resolves once the script is installed, and
 * `showNotification` on a registration with no active worker is a silent no-op.
 */
export async function notificationWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!notificationsSupported()) return null;
  try {
    const registration = await navigator.serviceWorker.register("/sw.js");
    if (registration.active) return registration;
    const ready = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), 3000);
      }),
    ]);
    return ready ?? registration;
  } catch {
    // A worker that will not register costs the notifications, not the console.
    return null;
  }
}

export async function showNotification(payload: NotifyPayload): Promise<void> {
  const registration = await notificationWorker();
  const options: NotificationOptions = {
    body: payload.body,
    // One tag per session: a card and the turn it belongs to replace each other.
    tag: payload.tag,
    data: { id: payload.id },
  };
  try {
    if (registration !== null) await registration.showNotification(payload.title, options);
    else new window.Notification(payload.title, options);
  } catch {
    // A refused notification must not break the event that caused it.
  }
}

/**
 * Show what the hub decided, unless this page itself is looking at that session now: a tab can
 * come to the front after the hub sent the frame, and it is already showing the card.
 */
export async function notifyFrom(hub: HubClient, payload: NotifyPayload): Promise<void> {
  if (!notifyPreference() || !notificationsOn()) return;
  const mine = hub.opened === (payload.id as SessionId);
  if (mine && document.visibilityState === "visible" && document.hasFocus()) return;
  await showNotification(payload);
}

function applicationServerKey(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function keyBytes(current: BufferSource | null | undefined): Uint8Array | undefined {
  if (current === null || current === undefined) return undefined;
  if (current instanceof ArrayBuffer) return new Uint8Array(current);
  if (ArrayBuffer.isView(current)) {
    return new Uint8Array(current.buffer, current.byteOffset, current.byteLength);
  }
  return undefined;
}

function sameKey(current: BufferSource | null | undefined, wanted: Uint8Array): boolean {
  const bytes = keyBytes(current);
  if (bytes === undefined || bytes.length !== wanted.length) return false;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== wanted[index]) return false;
  }
  return true;
}

/** What this browser calls itself in the hub's device list. */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iphone";
  if (/iPad/.test(ua)) return "ipad";
  if (/Android/.test(ua)) return "android";
  if (/Macintosh/.test(ua)) return "desktop";
  return "browser";
}

/**
 * Register this browser for push, so a session that needs the operator reaches it with no page
 * open. In-page notifications still work when the browser has no push service.
 */
export async function enablePush(hub: HubClient): Promise<void> {
  const info = await hub.pushInfo();
  if (info === undefined || !info.enabled || typeof info.publicKey !== "string") {
    throw new Error("the hub has no push subscription store");
  }
  if (info.publicKey.length === 0) throw new Error("the hub offered no push key");
  const registration = await notificationWorker();
  if (registration === null) throw new Error("this browser will not register a service worker");
  if (registration.pushManager === undefined) {
    throw new Error("this browser has no push service");
  }
  try {
    const wanted = applicationServerKey(info.publicKey);
    let existing = await registration.pushManager.getSubscription();
    // A subscription made with a key pair the hub has since lost is refused forever; replace it.
    if (existing !== null && !sameKey(existing.options?.applicationServerKey, wanted)) {
      await existing.unsubscribe().catch(() => {});
      existing = null;
    }
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: wanted as BufferSource,
      }));
    await hub.registerPush(subscription.toJSON(), deviceLabel());
  } catch (error) {
    throw new Error(
      `push is unavailable here: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The session id a notification opened, when the page was loaded from that URL. */
export function sessionFromHash(hash: string): SessionId | undefined {
  const raw = hash.replace(/^#/, "");
  if (raw === "") return undefined;
  try {
    const id = decodeURIComponent(raw);
    return isSessionId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The session id a message from the service worker asks the page to open. */
export function sessionFromWorkerMessage(data: unknown): SessionId | undefined {
  const message = data as { type?: unknown; id?: unknown } | undefined;
  if (message?.type !== "open-session" || typeof message.id !== "string") return undefined;
  return isSessionId(message.id) ? message.id : undefined;
}

/** Listen for the service worker's click message and open the session it names. */
export function listenForSessionOpen(hub: HubClient, target: EventTarget): () => void {
  const listener = (event: Event): void => {
    const id = sessionFromWorkerMessage((event as MessageEvent).data);
    if (id !== undefined) void hub.open(id);
  };
  target.addEventListener("message", listener);
  return () => target.removeEventListener("message", listener);
}

export async function disablePush(hub: HubClient): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription().catch(() => null);
  if (subscription === null || subscription === undefined) return;
  const endpoint = subscription.endpoint;
  await subscription.unsubscribe().catch(() => {});
  await hub.unregisterPush(endpoint).catch(() => {});
}
