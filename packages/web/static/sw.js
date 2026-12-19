// The console's service worker: it caches nothing and owns only the notification itself.
//
// A web push lands here with no page open at all, and `showNotification` is the only way to raise a
// banner on iOS. Clicking one has to focus the console and open the session, which is what the
// worker does because the click event is delivered here.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title =
    typeof payload.title === "string" && payload.title.length > 0 ? payload.title : "Stigmergy";
  const body = typeof payload.body === "string" ? payload.body : "";
  const id = typeof payload.id === "string" ? payload.id : "";
  const options = { body, data: { id }, icon: "/apple-touch-icon.png" };
  if (typeof payload.tag === "string" && payload.tag.length > 0) {
    options.tag = payload.tag;
    options.renotify = true;
  }
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data ?? {};
  const id = typeof data.id === "string" ? data.id : "";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const consoleClient = windows.find(
        (held) => new URL(held.url).origin === self.location.origin,
      );
      if (consoleClient) {
        await consoleClient.focus();
        if (id.length > 0) consoleClient.postMessage({ type: "open-session", id });
        return;
      }
      const target =
        id.length > 0 ? new URL(`/#${encodeURIComponent(id)}`, self.location.origin).href : "/";
      await self.clients.openWindow(target);
    })(),
  );
});
