/* Henosis service worker: caches the app shell, passes the websocket and the API through. */
const SHELL = "fold-shell-v2";
/* The app's base: "/" when served at the root, "/app/" on the hosted deployment (vite `base`). */
const BASE = new URL("./", self.location.href).pathname;
const SHELL_URLS = [BASE, `${BASE}manifest.webmanifest`, `${BASE}favicon.svg`, `${BASE}logo.svg`];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(SHELL_URLS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Live traffic goes straight through: the websocket upgrade and the JSON API are never cached.
  if (url.pathname.startsWith("/ws") || url.pathname.startsWith("/api/")) return;
  if (!url.pathname.startsWith(BASE)) return;
  if (req.mode === "navigate") {
    // Network first for the shell so a new build is picked up; fall back to the cached shell offline.
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches
            .open(SHELL)
            .then((c) => c.put(BASE, copy))
            .catch(() => undefined);
          return res;
        })
        .catch(() => caches.match(BASE).then((hit) => hit ?? Response.error())),
    );
    return;
  }
  // Hashed assets and icons: cache first, then network, and remember what we fetched.
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ??
        fetch(req).then((res) => {
          if (
            res.ok &&
            (url.pathname.startsWith(`${BASE}assets/`) || url.pathname.endsWith(".svg"))
          ) {
            const copy = res.clone();
            caches
              .open(SHELL)
              .then((c) => c.put(req, copy))
              .catch(() => undefined);
          }
          return res;
        }),
    ),
  );
});

/*
 * Push: a thing that waits on this person, sent by the server while the app is closed
 * (docs/30_notifications.md). The message is JSON the server encrypted for this browser:
 *   { type: "notice", title, body, tag, route, link, needsYou }   show it; a click opens `route`
 *   { type: "withdraw", tag, needsYou }                           the thing was answered: take it down
 * One notice per thing: `tag` makes a later one replace the one on screen.
 */
const FALLBACK = { title: "Something waits on you in Henosis.", route: "#/inbox" };

function messageOf(event) {
  try {
    const data = event.data ? event.data.json() : null;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function setBadge(needsYou) {
  try {
    if (typeof needsYou !== "number" || !self.navigator || !self.navigator.setAppBadge) return;
    if (needsYou > 0) self.navigator.setAppBadge(needsYou).catch(() => undefined);
    else self.navigator.clearAppBadge().catch(() => undefined);
  } catch {
    // no badge here
  }
}

/* Safari ends a subscription that is pushed to without showing anything, so there every push shows. */
async function mustShow() {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    return Boolean(sub && /(^|\.)push\.apple\.com$/.test(new URL(sub.endpoint).hostname));
  } catch {
    return false;
  }
}

/* The app is open and in front: its own toast says it, so the system notice is left out. */
async function appInFront() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.some((c) => c.focused && c.visibilityState === "visible");
}

async function onPush(data) {
  const msg = data ?? FALLBACK;
  setBadge(msg.needsYou);
  if (msg.type === "withdraw") {
    const shown = await self.registration.getNotifications({ tag: String(msg.tag ?? "") });
    for (const n of shown) n.close();
    return;
  }
  if (data && (await appInFront()) && !(await mustShow())) return;
  const title = typeof msg.title === "string" && msg.title ? msg.title : FALLBACK.title;
  await self.registration.showNotification(title, {
    body: typeof msg.body === "string" ? msg.body : "",
    ...(typeof msg.tag === "string" && msg.tag ? { tag: msg.tag } : {}),
    icon: `${BASE}logo.svg`,
    badge: `${BASE}favicon.svg`,
    data: { route: typeof msg.route === "string" ? msg.route : FALLBACK.route },
    ...(typeof msg.at === "number" ? { timestamp: msg.at } : {}),
  });
}

self.addEventListener("push", (event) => {
  event.waitUntil(onPush(messageOf(event)).catch(() => undefined));
});

/* A route is a hash route of this app and nothing else: "#/p/<project>/s/<session>". */
function routeOf(notification) {
  const route = notification.data?.route;
  return typeof route === "string" && route.startsWith("#/") ? route : FALLBACK.route;
}

async function openRoute(route) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const open = windows.find((c) => new URL(c.url).pathname.startsWith(BASE));
  if (open) {
    // The app is open somewhere: bring it forward and let its own router go to the place.
    open.postMessage({ type: "henosis:link", route });
    try {
      await open.focus();
    } catch {
      // a browser may refuse to focus; the page has the route all the same
    }
    return;
  }
  await self.clients.openWindow(`${BASE}${route}`);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openRoute(routeOf(event.notification)).catch(() => undefined));
});
