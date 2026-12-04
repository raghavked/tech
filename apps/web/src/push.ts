/**
 * Notices while the app is closed (docs/30_notifications.md): this browser subscribes to its
 * own push service and hands the server the subscription; the service worker (public/sw.js)
 * shows what arrives and opens the right page on a click.
 *
 * The browser is asked for permission in one place only, `turnOn`, which runs when a person
 * presses "Turn on notifications on this device" in Settings. Nothing here runs on load but
 * `connectPush`, which asks for nothing: it routes a click on a notice to its page and keeps
 * the server told of what this device mutes.
 */
import { getJson, sendJson } from "./api.js";
import { copy } from "./copy.js";
import { getIdentity } from "./identity.js";
import { mutedKinds, notifyPausedUntil, onNotifyChange } from "./prefs.js";
import { dispatchLink, isDesktop } from "./shell.js";

export interface QuietHours {
  on: boolean;
  start: string;
  end: string;
  tz: string;
}

export interface PushDevice {
  id: string;
  platform: "web" | "ios" | "android" | "desktop";
  label: string;
  addedAt: number;
  lastReachedAt: number | null;
  reachable: boolean;
  refused: boolean;
  muted: string[];
  pausedUntil: number | null;
}

/** `GET /api/push`: what Settings, Notifications shows. */
export interface PushView {
  push: { on: boolean; publicKey: string | null };
  email: { available: boolean; address: string | null; on: boolean };
  quiet: QuietHours;
  devices: PushDevice[];
}

/** Where this browser stands: what the "this device" row says and offers. */
export type DeviceState =
  /** No service worker, no push manager or no notifications: the desktop shell, an old browser. */
  | "unsupported"
  /** The server has no push key. */
  | "server-off"
  /** The person blocked notifications for this site in the browser. */
  | "blocked"
  | "off"
  | "on";

const DEVICE_KEY = "henosis.push.device";

/** The device id the server gave this browser, with the person it was given for. */
function remembered(): { user: string; id: string } | null {
  try {
    const v = JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "null") as unknown;
    if (v && typeof v === "object") {
      const { user, id } = v as { user?: unknown; id?: unknown };
      if (typeof user === "string" && typeof id === "string") return { user, id };
    }
  } catch {
    // private mode, or not JSON
  }
  return null;
}

function remember(device: { user: string; id: string } | null): void {
  try {
    if (device) localStorage.setItem(DEVICE_KEY, JSON.stringify(device));
    else localStorage.removeItem(DEVICE_KEY);
  } catch {
    // the choice lasts for this page
  }
}

/** This browser's device id on the server for the person signed in, or null. */
export function thisDeviceId(): string | null {
  const kept = remembered();
  return kept && kept.user === getIdentity()?.userId ? kept.id : null;
}

export function pushSupported(): boolean {
  try {
    // The desktop shell shows its own native notifications; its webview is not subscribed.
    if (isDesktop()) return false;
    return (
      typeof navigator !== "undefined" &&
      "serviceWorker" in navigator &&
      typeof window !== "undefined" &&
      "PushManager" in window &&
      typeof Notification !== "undefined"
    );
  } catch {
    return false;
  }
}

/** A VAPID public key as `pushManager.subscribe` takes it: the bytes behind the base64url text. */
export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** "Chrome on macOS": what a device is called on the list, from its user agent. */
export function deviceLabel(ua: string): string {
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "A browser";
  const system = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /Windows/.test(ua)
            ? "Windows"
            : /CrOS/.test(ua)
              ? "ChromeOS"
              : /Linux/.test(ua)
                ? "Linux"
                : "";
  return system ? `${browser} on ${system}` : browser;
}

/** The time zone this device is in, for quiet hours. */
export function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The pause as the server keeps it: a time, or null. "Until you say" is a time far away. */
function pauseForServer(): number | null {
  const until = notifyPausedUntil();
  if (until === null) return null;
  return Number.isFinite(until) ? until : Date.UTC(2999, 0, 1);
}

async function registration(): Promise<ServiceWorkerRegistration> {
  // main.tsx registers the worker on load; a page asked before that registers it itself.
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
  return navigator.serviceWorker.ready;
}

async function browserSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return (await reg?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

export function fetchPush(): Promise<PushView> {
  return getJson<PushView>("/api/push");
}

/** Where this browser stands against what the server holds. Asks the browser for nothing. */
export async function deviceState(view: PushView): Promise<DeviceState> {
  if (!pushSupported()) return "unsupported";
  if (!view.push.on || !view.push.publicKey) return "server-off";
  if (Notification.permission === "denied") return "blocked";
  const id = thisDeviceId();
  if (!id || !view.devices.some((d) => d.id === id)) return "off";
  return (await browserSubscription()) ? "on" : "off";
}

/**
 * "Turn on notifications on this device": ask the browser's leave (this is the only place
 * that does), subscribe to its push service with the server's public key, and hand the
 * server the subscription. Throws a sentence a person can act on.
 */
export async function turnOn(view: PushView): Promise<PushView> {
  const me = getIdentity()?.userId;
  if (!me || !pushSupported() || !view.push.publicKey) throw new Error(copy.push.unsupported);
  const leave = await Notification.requestPermission();
  if (leave !== "granted")
    throw new Error(leave === "denied" ? copy.push.blocked : copy.push.notAllowed);
  const reg = await registration();
  const key = keyBytes(view.push.publicKey);
  let sub = await reg.pushManager.getSubscription();
  const sameKey = (s: PushSubscription) => {
    const had = s.options.applicationServerKey;
    if (!had) return false;
    const bytes = new Uint8Array(had);
    return bytes.length === key.length && bytes.every((b, i) => b === key[i]);
  };
  // A subscription made for another server key (the server's pair changed) is of no use.
  if (sub && !sameKey(sub)) {
    await sub.unsubscribe().catch(() => undefined);
    sub = null;
  }
  try {
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  } catch {
    throw new Error(copy.push.subscribeFailed);
  }
  const json = sub.toJSON();
  try {
    const saved = await sendJson<{ device: { id: string } }>("POST", "/api/push/subscribe", {
      platform: "web",
      endpoint: sub.endpoint,
      keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
      label: deviceLabel(navigator.userAgent),
      muted: mutedKinds(),
      pausedUntil: pauseForServer(),
    });
    remember({ user: me, id: saved.device.id });
  } catch (err) {
    // The server would not keep it: the browser's half is taken back, so nothing is left half on.
    await sub.unsubscribe().catch(() => undefined);
    throw err;
  }
  return fetchPush();
}

/** "Turn off on this device": the server forgets the device and the browser its subscription. */
export async function turnOff(): Promise<PushView> {
  const id = thisDeviceId();
  const sub = await browserSubscription();
  await sub?.unsubscribe().catch(() => undefined);
  remember(null);
  if (id) {
    try {
      return await sendJson<PushView>("DELETE", `/api/push/devices/${encodeURIComponent(id)}`);
    } catch {
      // Already off the server's list: the list is read again below.
    }
  }
  return fetchPush();
}

/**
 * Signing out on this device ends its notices. Call it before the identity is forgotten: the
 * request to the server goes out as the person who is still signed in. The browser's own
 * subscription is ended too, so the push service has nothing left to deliver to.
 *
 * With `tellServer: false` the caller hands the returned device id to a sign-out route that
 * ends the device itself (built-in accounts).
 */
export function endPushOnSignOut(opts: { tellServer?: boolean } = {}): string | null {
  const id = thisDeviceId();
  remember(null);
  if (id && opts.tellServer !== false)
    sendJson("DELETE", `/api/push/devices/${encodeURIComponent(id)}`).catch(() => undefined);
  if (id)
    void browserSubscription()
      .then((sub) => sub?.unsubscribe())
      .catch(() => undefined);
  return id;
}

/** Take another device off the list. */
export function removeDevice(id: string): Promise<PushView> {
  return sendJson<PushView>("DELETE", `/api/push/devices/${encodeURIComponent(id)}`);
}

export async function sendTest(id: string): Promise<void> {
  await sendJson("POST", `/api/push/devices/${encodeURIComponent(id)}/test`, {});
}

export function savePushPrefs(prefs: { quiet?: QuietHours; email?: boolean }): Promise<PushView> {
  return sendJson<PushView>("PUT", "/api/push/prefs", prefs);
}

let syncTimer: ReturnType<typeof setTimeout> | null = null;

/** Tell the server what this device mutes and whether it is paused, a moment after a change. */
function syncSoon(): void {
  const id = thisDeviceId();
  if (!id) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    sendJson("PUT", `/api/push/devices/${encodeURIComponent(id)}`, {
      muted: mutedKinds(),
      pausedUntil: pauseForServer(),
    }).catch(() => undefined);
  }, 400);
}

/**
 * Called once on load. It asks the browser for nothing: a click on a notice is routed to its
 * page (the worker posts the route to an open window), and the choices on the Settings page
 * follow this device to the server.
 */
export function connectPush(): void {
  try {
    if ("serviceWorker" in navigator)
      navigator.serviceWorker.addEventListener("message", (event) => {
        const data = event.data as { type?: unknown; route?: unknown } | null;
        if (data?.type === "henosis:link" && typeof data.route === "string")
          dispatchLink(data.route);
      });
  } catch {
    // no worker here
  }
  onNotifyChange(syncSoon);
}
