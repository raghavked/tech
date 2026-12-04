/**
 * The service worker's push half (public/sw.js), run here in a stand-in worker scope: what it
 * shows for a message, what it shows for nothing readable, what a withdrawal takes down, and
 * where a click lands (the session with the approval, the plan, the mention). The browser
 * flow (test/push.spec.ts) hands the real worker a real push event; a click on a system
 * notice cannot be made there, so the click is proved here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

interface Shown {
  title: string;
  body?: string;
  tag?: string;
  data?: { route?: string };
  icon?: string;
}
interface FakeWindow {
  url: string;
  focused: boolean;
  visibilityState: "visible" | "hidden";
  posted: unknown[];
  focusedCalls: number;
}

function boot(
  opts: {
    base?: string;
    windows?: Partial<FakeWindow>[];
    endpoint?: string;
    onScreen?: string[];
  } = {},
) {
  const base = opts.base ?? "/";
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const closed: string[] = [];
  const badges: number[] = [];
  const windows: FakeWindow[] = (opts.windows ?? []).map((w) => ({
    url: `https://app.example.com${base}`,
    focused: false,
    visibilityState: "hidden",
    posted: [],
    focusedCalls: 0,
    ...w,
  }));
  const self = {
    location: { href: `https://app.example.com${base}sw.js`, origin: "https://app.example.com" },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => undefined,
    navigator: {
      setAppBadge: async (n: number) => void badges.push(n),
      clearAppBadge: async () => void badges.push(0),
    },
    clients: {
      claim: () => undefined,
      matchAll: async () =>
        windows.map((w) => ({
          url: w.url,
          focused: w.focused,
          visibilityState: w.visibilityState,
          postMessage: (m: unknown) => void w.posted.push(m),
          focus: async () => {
            w.focusedCalls += 1;
          },
        })),
      openWindow: async (url: string) => void opened.push(url),
    },
    registration: {
      showNotification: async (title: string, o: Omit<Shown, "title">) =>
        void shown.push({ title, ...o }),
      getNotifications: async ({ tag }: { tag: string }) =>
        (opts.onScreen ?? [])
          .filter((t) => t === tag)
          .map((t) => ({ tag: t, close: () => void closed.push(t) })),
      pushManager: {
        getSubscription: async () => (opts.endpoint ? { endpoint: opts.endpoint } : null),
      },
    },
  };
  new Function("self", "caches", "fetch", SOURCE)(self, {}, () => undefined);
  const fire = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
  };
  const push = (message: unknown) =>
    fire("push", {
      data:
        message === undefined
          ? null
          : {
              json: () => {
                if (typeof message === "string") throw new Error("not JSON");
                return message;
              },
            },
    });
  const click = (route: unknown) => {
    let closedIt = false;
    return fire("notificationclick", {
      notification: {
        data: { route },
        close: () => {
          closedIt = true;
        },
      },
    }).then(() => closedIt);
  };
  return { listeners, shown, opened, closed, badges, windows, push, click };
}

const approval = {
  v: 1,
  type: "notice",
  kind: "approval",
  tag: "approval:a1",
  title: "Bo's agent wants to run pnpm test.",
  body: "Invoice PDF",
  route: "#/p/billing/s/s1",
  link: "henosis://p/billing/s/s1",
  needsYou: 2,
  at: 1_767_614_400_000,
};

describe("the service worker and a push", () => {
  it("shows the notice under the thing's tag, with the route a click opens", async () => {
    const w = boot();
    expect([...w.listeners.keys()]).toEqual(
      expect.arrayContaining(["push", "notificationclick", "fetch", "install", "activate"]),
    );
    await w.push(approval);
    expect(w.shown).toEqual([
      {
        title: "Bo's agent wants to run pnpm test.",
        body: "Invoice PDF",
        tag: "approval:a1",
        icon: "/logo.svg",
        badge: "/favicon.svg",
        data: { route: "#/p/billing/s/s1" },
        timestamp: 1_767_614_400_000,
      },
    ]);
    // The badge shows the needs-you figure the message carried.
    expect(w.badges).toEqual([2]);
  });

  it("still shows something when the message cannot be read, and never fails the event", async () => {
    for (const message of [undefined, "not json", null]) {
      const w = boot();
      await w.push(message);
      expect(w.shown).toEqual([
        expect.objectContaining({
          title: "Something waits on you in Henosis.",
          data: { route: "#/inbox" },
        }),
      ]);
    }
  });

  it("leaves the system notice out while the app is open and in front, except where a browser demands one", async () => {
    const front = { focused: true, visibilityState: "visible" as const };
    const inFront = boot({ windows: [front] });
    await inFront.push(approval);
    expect(inFront.shown).toEqual([]);
    // Open but behind another window, or hidden: it shows.
    const behind = boot({ windows: [{ focused: false, visibilityState: "visible" }] });
    await behind.push(approval);
    expect(behind.shown).toHaveLength(1);
    // Safari ends a subscription that is pushed to without showing anything.
    const safari = boot({ windows: [front], endpoint: "https://web.push.apple.com/QGabc" });
    await safari.push(approval);
    expect(safari.shown).toHaveLength(1);
    const chrome = boot({ windows: [front], endpoint: "https://fcm.googleapis.com/fcm/send/x" });
    await chrome.push(approval);
    expect(chrome.shown).toEqual([]);
  });

  it("takes a notice down when the thing was answered elsewhere, and shows nothing for that", async () => {
    const w = boot({ onScreen: ["approval:a1", "plan:p1"] });
    await w.push({ v: 1, type: "withdraw", tag: "approval:a1", needsYou: 0 });
    expect(w.closed).toEqual(["approval:a1"]);
    expect(w.shown).toEqual([]);
    expect(w.badges).toEqual([0]);
  });
});

describe("a click on a notice", () => {
  it("opens the app at the thing when the app is closed: the session, the plan, the mention", async () => {
    for (const route of [
      "#/p/billing/s/s1",
      "#/c/acme/g1",
      "#/inbox",
      "#/settings?workspace=acme",
    ]) {
      const w = boot();
      expect(await w.click(route)).toBe(true);
      expect(w.opened).toEqual([`/${route}`]);
    }
    // Under the hosted deployment's base the app is at /app/.
    const hosted = boot({ base: "/app/" });
    await hosted.click("#/p/billing/s/s1");
    expect(hosted.opened).toEqual(["/app/#/p/billing/s/s1"]);
  });

  it("brings an open app forward and lets its router go there, instead of opening a second one", async () => {
    const w = boot({ windows: [{ url: "https://app.example.com/#/p/other/s/s9" }] });
    await w.click("#/p/billing/s/s1");
    expect(w.opened).toEqual([]);
    expect(w.windows[0]?.posted).toEqual([{ type: "henosis:link", route: "#/p/billing/s/s1" }]);
    expect(w.windows[0]?.focusedCalls).toBe(1);
  });

  it("goes to the inbox for a route that is not one of the app's", async () => {
    for (const route of [
      "https://evil.example/x",
      "javascript:alert(1)",
      "//evil.example",
      "",
      null,
      7,
    ]) {
      const w = boot();
      await w.click(route);
      expect(w.opened, String(route)).toEqual(["/#/inbox"]);
    }
  });
});
