import { createServer, type Server } from "node:http";
import { expect, type Page, test } from "@playwright/test";
// The built server's own web push code: what a browser does with a message, done here by the test.
import {
  decryptPush,
  makeSubscriptionKeys,
  verifyVapid,
} from "../../../packages/server/dist/webpush.js";

/**
 * Notices while the app is closed, in the browser (docs/30_notifications.md).
 *
 * Playwright's Chromium has no push service behind it, so no real push is delivered here.
 * What is real: the Settings flow (the browser is asked only after the button), the
 * subscription the server stores and removes, and the server's request to a push service.
 * The push service is a stand-in this file runs on 127.0.0.1; the browser's subscription is
 * replaced by one whose keys the test made, so the test can open what the server encrypted,
 * as the browser would. The message is then handed to the app's real service worker.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173);
const API_PORT = Number(process.env.HENOSIS_SMOKE_API_PORT ?? 7730);
/** Where the first server may send web push (playwright.config.ts). */
const PUSH_PORT = API_PORT + 7;
const API = `http://127.0.0.1:${API_PORT}`;

test.describe.configure({ timeout: 90_000, mode: "serial" });

const token = () => Date.now().toString(36).slice(-5);

/** Every request the stand-in push service was sent, and what it answers the next ones with. */
const received: { path: string; headers: Record<string, string | undefined>; body: Buffer }[] = [];
let answer = 201;
let service: Server;

test.beforeAll(async () => {
  service = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        headers: req.headers as Record<string, string | undefined>,
        body: Buffer.concat(chunks),
      });
      res.writeHead(answer).end();
    });
  });
  await new Promise<void>((resolve) => service.listen(PUSH_PORT, "127.0.0.1", resolve));
});
test.afterAll(async () => {
  await new Promise((resolve) => service.close(resolve));
});

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

/**
 * Before any page script: count how often the browser is asked for permission, and put a
 * subscription whose keys the test holds in place of the one a push service would issue.
 */
async function standInBrowser(
  page: Page,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
) {
  await page.addInitScript((s) => {
    const w = window as unknown as { __asked: number };
    w.__asked = 0;
    const ask = Notification.requestPermission.bind(Notification);
    Notification.requestPermission = (...args: []) => {
      w.__asked += 1;
      return ask(...args);
    };
    const KEY = "stand-in.push.key";
    const make = (key: number[]) => ({
      endpoint: s.endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(key).buffer },
      toJSON: () => ({ endpoint: s.endpoint, expirationTime: null, keys: s.keys }),
      unsubscribe: async () => {
        localStorage.removeItem(KEY);
        return true;
      },
    });
    PushManager.prototype.subscribe = async (options?: PushSubscriptionOptionsInit) => {
      const key = Array.from(new Uint8Array(options?.applicationServerKey as ArrayBuffer));
      localStorage.setItem(KEY, JSON.stringify(key));
      return make(key) as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async () => {
      const kept = localStorage.getItem(KEY);
      return kept ? (make(JSON.parse(kept) as number[]) as unknown as PushSubscription) : null;
    };
  }, sub);
}

const asked = (page: Page) =>
  page.evaluate(() => (window as unknown as { __asked: number }).__asked);
const card = (page: Page) => page.locator(".push-card");
const thisDevice = (page: Page) => card(page).locator("[data-push-state]");
const devicesOf = async (page: Page, user: string) =>
  (
    (await (await page.request.get(`${API}/api/push?user=${user}`)).json()) as {
      push: { publicKey: string };
      devices: { id: string; label: string; lastReachedAt: number | null }[];
    }
  ).devices;

test("a person turns notices on for this device, the server sends what waits on them encrypted for it, and turning it off stops that", async ({
  page,
  context,
}) => {
  const t = token();
  const user = `pia-${t}`;
  const browser = makeSubscriptionKeys();
  const path = `/push/${t}`;
  const open = (i: number) =>
    JSON.parse(
      decryptPush(received[i]?.body ?? Buffer.alloc(0), {
        privateKey: browser.privateKey,
        auth: browser.keys.auth,
      }).toString("utf8"),
    ) as Record<string, unknown>;
  const mine = () => received.map((r, i) => ({ r, i })).filter(({ r }) => r.path === path);

  await context.grantPermissions(["notifications"]);
  await standInBrowser(page, {
    endpoint: `http://127.0.0.1:${PUSH_PORT}${path}`,
    keys: browser.keys,
  });
  await signIn(page, "Pia", user);

  // Nothing asks the browser on load: not the first page, not Settings.
  await page.goto("/#/settings");
  await expect(card(page).getByRole("heading", { name: "When the app is closed" })).toBeVisible();
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "off");
  await expect(thisDevice(page)).toContainText(
    "Off. Nothing reaches this device while the app is closed.",
  );
  await expect(card(page)).toContainText("No device is subscribed.");
  expect(await asked(page)).toBe(0);
  expect(await devicesOf(page, user)).toEqual([]);

  // The button asks, subscribes and hands the server the subscription.
  const turnOn = card(page).getByRole("button", { name: "Turn on notifications on this device" });
  await turnOn.focus();
  await page.keyboard.press("Enter");
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "on");
  expect(await asked(page)).toBe(1);
  await expect(thisDevice(page)).toContainText(
    "On. Notices reach this device while the app is closed.",
  );
  const row = card(page).locator("[data-device]");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("this device");
  await expect(row).toContainText("Not reached yet");
  const stored = await devicesOf(page, user);
  expect(stored).toHaveLength(1);
  expect(stored[0]?.lastReachedAt).toBeNull();
  // The server gave the page its public key, and nothing else of the pair.
  const view = (await (await page.request.get(`${API}/api/push?user=${user}`)).json()) as {
    push: { on: boolean; publicKey: string };
  };
  expect(view.push.on).toBe(true);
  expect(JSON.stringify(view)).not.toContain("privateKey");

  // A test notice: the stand-in gets a request it cannot read, signed as this server.
  await card(page).getByRole("button", { name: "Send a test notice" }).click();
  await expect.poll(() => mine().length).toBe(1);
  const first = mine()[0];
  expect(first?.r.headers["content-encoding"]).toBe("aes128gcm");
  expect(first?.r.headers.ttl).toBe("86400");
  expect(verifyVapid(first?.r.headers.authorization ?? "")).toMatchObject({
    aud: `http://127.0.0.1:${PUSH_PORT}`,
    publicKey: view.push.publicKey,
  });
  expect(first?.r.body.toString("utf8")).not.toContain("Henosis");
  expect(open(first?.i ?? -1)).toMatchObject({
    type: "notice",
    title: "Henosis can reach this device.",
    route: "#/settings",
  });
  await expect(row).toContainText("Last reached just now");

  // Something waits on her: the agent wants to run a command and she can vote on it.
  const session = `e2e-push-${t}`;
  await page.goto(`/#/p/e2e-push/s/${session}`);
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(`Build a counter ${t}`);
  await box.press("Enter");
  await expect.poll(() => mine().length, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  const approval = mine()
    .map(({ i }) => open(i))
    .find((m) => m.kind === "approval");
  expect(approval).toMatchObject({
    type: "notice",
    kind: "approval",
    route: `#/p/e2e-push/s/${session}`,
    link: `henosis://p/e2e-push/s/${session}`,
  });
  expect(String(approval?.title)).toMatch(/^Pia's agent wants to /);
  expect(String(approval?.tag)).toMatch(/^approval:/);

  // Routine progress is not a thing that waits on her: the turn's other events sent nothing.
  expect(
    mine()
      .map(({ i }) => open(i))
      .every((m) => m.kind === "approval" || m.tag === "henosis:test" || m.type === "withdraw"),
  ).toBe(true);

  // She approves in the app: the notice is withdrawn from the device.
  await page
    .getByRole("button", { name: /^Approve/ })
    .first()
    .click();
  await expect
    .poll(
      () =>
        mine()
          .map(({ i }) => open(i))
          .some((m) => m.type === "withdraw" && m.tag === approval?.tag),
      {
        timeout: 20_000,
      },
    )
    .toBe(true);

  // Turn off on this device: the server forgets it and sends it nothing more.
  await page.goto("/#/settings");
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "on");
  await card(page).getByRole("button", { name: "Turn off on this device" }).click();
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "off");
  await expect(card(page)).toContainText("No device is subscribed.");
  expect(await devicesOf(page, user)).toEqual([]);
  const before = mine().length;
  await page.goto(`/#/p/e2e-push/s/${session}-2`);
  await page.getByLabel("Directive", { exact: true }).fill(`Build a counter again ${t}`);
  await page.getByLabel("Directive", { exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: /^Approve/ }).first()).toBeVisible({
    timeout: 20_000,
  });
  await page.waitForTimeout(600);
  expect(mine().length).toBe(before);
});

test("the app's service worker shows what arrives while the app is closed, one notice per thing, and takes it down when it is withdrawn", async ({
  page,
  context,
}) => {
  const t = token();
  await context.grantPermissions(["notifications"]);
  await signIn(page, "Sol", `sol-${t}`);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  const origin = new URL(page.url()).origin;
  // The browser's own door for handing a worker a push message, as its push service would.
  const cdp = await context.newCDPSession(page);
  const registrations: { registrationId: string; scopeURL: string }[] = [];
  cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => registrations.push(...e.registrations));
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => registrations.some((r) => r.scopeURL.startsWith(origin))).toBe(true);
  const registrationId =
    registrations.find((r) => r.scopeURL.startsWith(origin))?.registrationId ?? "";
  const deliver = (message: Record<string, unknown>) =>
    cdp.send("ServiceWorker.deliverPushMessage", {
      origin,
      registrationId,
      data: JSON.stringify(message),
    });
  const shown = () =>
    page.evaluate(async () =>
      (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({
        title: n.title,
        body: n.body,
        tag: n.tag,
        route: (n.data as { route?: string } | null)?.route,
      })),
    );
  const tag = `approval:ap-${t}`;
  const notice = {
    v: 1,
    type: "notice",
    kind: "approval",
    tag,
    title: "Bo's agent wants to run pnpm test.",
    body: "Invoice PDF",
    route: `#/p/e2e-push/s/s-${t}`,
    link: `henosis://p/e2e-push/s/s-${t}`,
    needsYou: 1,
  };

  // The app is open and in front: its own toast says it, and no system notice is added.
  await deliver(notice);
  await page.waitForTimeout(400);
  expect(await shown()).toEqual([]);

  // The app is closed: the notice shows. The same thing told again replaces it, never stacks.
  await page.goto("about:blank");
  await deliver(notice);
  await deliver({ ...notice, title: "Bo's agent wants to run pnpm build." });
  await page.waitForTimeout(400);
  await page.goto("/");
  await expect.poll(shown).toEqual([
    {
      title: "Bo's agent wants to run pnpm build.",
      body: "Invoice PDF",
      tag,
      route: `#/p/e2e-push/s/s-${t}`,
    },
  ]);

  // It was answered elsewhere: the withdrawal takes the notice down.
  await page.goto("about:blank");
  await deliver({ v: 1, type: "withdraw", tag, needsYou: 0 });
  await page.waitForTimeout(400);
  await page.goto("/");
  await expect.poll(shown).toEqual([]);
});

test("a subscription the push service says is gone comes off the list by itself", async ({
  page,
  context,
}) => {
  const t = token();
  const user = `gil-${t}`;
  const browser = makeSubscriptionKeys();
  await context.grantPermissions(["notifications"]);
  await standInBrowser(page, {
    endpoint: `http://127.0.0.1:${PUSH_PORT}/push/gone-${t}`,
    keys: browser.keys,
  });
  await signIn(page, "Gil", user);
  await page.goto("/#/settings");
  await card(page).getByRole("button", { name: "Turn on notifications on this device" }).click();
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "on");
  expect(await devicesOf(page, user)).toHaveLength(1);
  // The push service answers 410: the browser dropped the subscription.
  answer = 410;
  try {
    await card(page).getByRole("button", { name: "Send a test notice" }).click();
    await expect.poll(async () => (await devicesOf(page, user)).length).toBe(0);
  } finally {
    answer = 201;
  }
  // The page says what is true once it has read the list again: this device is off.
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "off");
  await expect(card(page)).toContainText("No device is subscribed.");
});

test("signing out on a device ends that device's notices: the server forgets it and the browser its subscription", async ({
  page,
  context,
}) => {
  const t = token();
  const user = `sol-${t}`;
  const browser = makeSubscriptionKeys();
  await context.grantPermissions(["notifications"]);
  await standInBrowser(page, {
    endpoint: `http://127.0.0.1:${PUSH_PORT}/push/out-${t}`,
    keys: browser.keys,
  });
  await signIn(page, "Sol", user);
  await page.goto("/#/settings");
  await card(page).getByRole("button", { name: "Turn on notifications on this device" }).click();
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "on");
  expect(await devicesOf(page, user)).toHaveLength(1);
  const subscribed = () => page.evaluate(() => localStorage.getItem("stand-in.push.key") !== null);
  expect(await subscribed()).toBe(true);

  // Sign out from the account menu, with the keyboard.
  const account = page
    .getByRole("navigation", { name: "Sidebar" })
    .getByRole("button", { name: /\bSol\b/ });
  await account.focus();
  await account.press("Enter");
  await page
    .getByRole("group", { name: "Account" })
    .getByRole("button", { name: "Sign out" })
    .click();
  await expect.poll(async () => (await devicesOf(page, user)).length).toBe(0);
  await expect.poll(subscribed).toBe(false);

  // Signed in again, this device is off until the person turns it on.
  await signIn(page, "Sol", user);
  await page.goto("/#/settings");
  await expect(thisDevice(page)).toHaveAttribute("data-push-state", "off");
});

test("quiet hours are set in the person's own time zone and kept; mail says plainly that this server sends none", async ({
  page,
}) => {
  const t = token();
  const user = `quin-${t}`;
  await signIn(page, "Quin", user);
  await page.goto("/#/settings");
  const quiet = card(page).getByRole("checkbox", { name: "Quiet hours" });
  await expect(quiet).not.toBeChecked();
  await expect(card(page)).toContainText("Off. Notices are sent as they happen.");
  await quiet.focus();
  await page.keyboard.press("Space");
  await expect(quiet).toBeChecked();
  const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  await expect(card(page)).toContainText(
    `Notices are held from 22:00 to 07:00 (${zone}) and sent as one summary at the end.`,
  );
  await card(page).getByLabel("Quiet hours start").fill("21:30");
  await expect(card(page)).toContainText(`Notices are held from 21:30 to 07:00 (${zone})`);
  // Kept by the server, for this person: a reload shows it again.
  await page.reload();
  await expect(card(page).getByRole("checkbox", { name: "Quiet hours" })).toBeChecked();
  await expect(card(page).getByLabel("Quiet hours start")).toHaveValue("21:30");
  const kept = (await (await page.request.get(`${API}/api/push?user=${user}`)).json()) as {
    quiet: unknown;
  };
  expect(kept.quiet).toEqual({ on: true, start: "21:30", end: "07:00", tz: zone });
  // The flows' server has no mailer: the switch is off and says why.
  const mail = card(page).getByRole("checkbox", { name: "Email me what waits on me" });
  await expect(mail).toBeDisabled();
  await expect(card(page)).toContainText("This server sends no email.");
});

test.describe("on a server of workspaces", () => {
  test.use({ baseURL: `http://127.0.0.1:${WEB_PORT + 1}` });

  test("an address that is not a browser push service's is refused when the device is saved, and nothing is dialled", async ({
    page,
    context,
  }) => {
    const t = token();
    const user = `wes-${t}`;
    const path = `/push/refused-${t}`;
    await context.grantPermissions(["notifications"]);
    await standInBrowser(page, {
      endpoint: `http://127.0.0.1:${PUSH_PORT}${path}`,
      keys: makeSubscriptionKeys().keys,
    });
    await page.goto("/");
    await page.getByLabel("Your name").fill("Wes");
    await page.getByLabel("User id").fill(user);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Workspace name").fill(`Pushco ${t}`);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
    await page.goto("/#/settings");
    await card(page).getByRole("button", { name: "Turn on notifications on this device" }).click();
    await expect(card(page).getByRole("alert")).toHaveText("A push address is an https address.");
    await expect(thisDevice(page)).toHaveAttribute("data-push-state", "off");
    await expect(card(page)).toContainText("No device is subscribed.");
    // The browser's half was taken back too: nothing is left half on.
    expect(
      await page.evaluate(async () =>
        (await navigator.serviceWorker.ready).pushManager.getSubscription(),
      ),
    ).toBeNull();
    await page.waitForTimeout(300);
    expect(received.some((r) => r.path === path)).toBe(false);
  });
});
