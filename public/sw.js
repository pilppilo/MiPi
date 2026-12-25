/*
 * MiPi's service worker (COD-244): it exists so the app can be installed, and shows Web Push notifications (MIPI-134).
 * It has no `fetch` handler on purpose. Every request, the page itself included, goes to the network, so after the
 * Cloudflare Access session expires a reload reaches Access's sign-in instead of a cached shell whose WebSocket then
 * fails silently. It caches nothing, so it never holds `/api/*` answers or anything private.
 *
 * A push carries only a redacted notification (a title like "Reminder from Garden", a fixed line, the conversation to
 * open): never a message's words. A click focuses an open MiPi tab and tells it which conversation to open, or opens
 * MiPi at that conversation.
 */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/** The notification a push carries, checked: a payload that isn't one still shows MiPi's own fallback. */
function notificationOf(event) {
  const fallback = { title: "New activity in MiPi", body: "Open MiPi to see it.", tag: "activity" };
  let data;
  try {
    data = event.data === null ? undefined : event.data.json();
  } catch {
    data = undefined;
  }
  if (data === null || typeof data !== "object") return fallback;
  const text = (value, limit) => (typeof value === "string" ? value.slice(0, limit) : undefined);
  const conversationId =
    Number.isSafeInteger(data.conversationId) && data.conversationId > 0
      ? data.conversationId
      : undefined;
  return {
    title: text(data.title, 120) ?? fallback.title,
    body: text(data.body, 240) ?? fallback.body,
    tag: text(data.tag, 64) ?? fallback.tag,
    conversationId,
  };
}

self.addEventListener("push", (event) => {
  const notification = notificationOf(event);
  event.waitUntil(
    self.registration.showNotification(notification.title, {
      body: notification.body,
      tag: notification.tag,
      // A newer one with the same tag alerts again rather than replacing it silently.
      renotify: true,
      icon: "/icons/mipi-dip-192.png",
      // Android draws the badge as a plain silhouette, so it is white on transparent.
      badge: "/icons/mipi-dip-badge-96.png",
      data: { conversationId: notification.conversationId },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const conversationId = event.notification.data?.conversationId;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open !== undefined) {
        await open.focus();
        if (conversationId !== undefined) open.postMessage({ type: "mipi.open", conversationId });
        return;
      }
      await self.clients.openWindow(
        conversationId === undefined ? "/" : `/?conversation=${conversationId}`,
      );
    })(),
  );
});
