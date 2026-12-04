import { expect, type Page, test } from "@playwright/test";

/**
 * An idle tab, on a server of workspaces (the second pair of playwright.config.ts). The
 * inbox, the glance and the unread chat used to be asked for every ten seconds each. Now the
 * server says on the socket the tab holds when one of them changed for the person, and the
 * tab reads that list again; a tab with no socket asks one route for the three figures at a
 * slower pace.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-4);
const LISTS = /^\/api\/(notifications|glance|chat\/[^/]+\/unread)$/;

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

/** One socket of somebody else's, driven from the page: `steps` are sent after the first answer. */
async function asSomeone(page: Page, first: unknown, steps: unknown[], until: string) {
  await page.evaluate(
    ({ first, steps, until }) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`);
        const timer = setTimeout(() => reject(new Error(`no ${until} in time`)), 20000);
        let sent = false;
        ws.onopen = () => ws.send(JSON.stringify(first));
        ws.onmessage = (m) => {
          const text = String(m.data);
          const msg = JSON.parse(text) as { type: string; message?: string };
          if (msg.type === "error") reject(new Error(msg.message));
          if (!sent) {
            sent = true;
            for (const step of steps) ws.send(JSON.stringify(step));
          }
          if (!text.includes(until)) return;
          clearTimeout(timer);
          ws.close();
          resolve();
        };
        ws.onerror = () => reject(new Error("the socket failed"));
      }),
    { first, steps, until },
  );
}

test("an idle tab asks for none of the three lists, and still hears of a mention at once", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-${t}`;
  const bo = `bo-${t}`;
  await signIn(page, "Ana", ana);
  const made = (await (
    await page.request.post(`/api/workspaces?user=${ana}&name=Ana`, {
      data: { name: `Quiet ${t}` },
    })
  ).json()) as {
    workspace: { id: string; teams: { projects: { id: string }[] }[] };
  };
  const org = made.workspace.id;
  const projectId = made.workspace.teams[0]?.projects[0]?.id as string;
  const invite = (await (
    await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
      data: { role: "member" },
    })
  ).json()) as { token: string };
  expect(
    (await page.request.post(`/api/invites/${invite.token}/accept?user=${bo}&name=Bo`)).status(),
  ).toBe(200);

  const asked: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/"))
      asked.push(r.method() === "GET" ? u.pathname : `${r.method()} ${u.pathname}`);
  });

  // The page was signed in before the workspace existed: it reads the person's projects again.
  await page.reload();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();

  // A session page: the tab holds its socket.
  const sessionId = `${projectId}-quiet`;
  await asSomeone(
    page,
    { type: "project.subscribe", projectId, userId: ana, tail: 1 },
    [{ type: "session.create", sessionId, title: `Quiet work ${t}`, policy: {} }],
    "session.registered",
  );
  await page.goto(`/#/p/${projectId}/s/${sessionId}`);
  await expect(page.locator("main").getByText(`Quiet work ${t}`).first()).toBeVisible();
  // Each list is read when the page opens and when the socket first says the figures.
  await expect.poll(() => asked.filter((p) => LISTS.test(p)).length).toBeGreaterThanOrEqual(3);
  await page.waitForTimeout(2_500);

  // Idle for longer than the old poll: none of the three lists is asked for, nor the route
  // a tab without a socket uses.
  const idleFrom = asked.length;
  await page.waitForTimeout(12_500);
  const idle = asked.slice(idleFrom);
  expect(idle.filter((p) => LISTS.test(p))).toEqual([]);
  expect(idle.filter((p) => p === "/api/you")).toEqual([]);
  test.info().annotations.push({
    type: "idle tab, 12.5 s with a session open",
    description: `${idle.length} requests: ${JSON.stringify(idle)}`,
  });

  // Bo mentions Ana in a group. Her tab is told on its socket and reads her inbox again:
  // the notice is on screen well inside the ten seconds a poll would have taken.
  const mentionFrom = asked.length;
  const startedAt = Date.now();
  await asSomeone(
    page,
    { type: "chat.subscribe", orgId: org, userId: bo, name: "Bo" },
    [
      {
        type: "chat.create",
        name: `Rollout ${t}`,
        members: [{ kind: "human", userId: ana }],
      },
    ],
    "group.created",
  );
  const groups = (await (await page.request.get(`/api/chat/${org}/unread?user=${ana}`)).json()) as {
    groups: { groupId: string; name: string }[];
  };
  const groupId = groups.groups.find((g) => g.name === `Rollout ${t}`)?.groupId as string;
  await asSomeone(
    page,
    { type: "chat.subscribe", orgId: org, userId: bo, name: "Bo" },
    [{ type: "chat.say", groupId, text: `@${ana} can you look at the invoice run` }],
    "message.posted",
  );
  await expect(page.getByText(/mentioned you in/).first()).toBeVisible({ timeout: 6_000 });
  expect(Date.now() - startedAt).toBeLessThan(9_000);
  const after = asked.slice(mentionFrom);
  expect(after.filter((p) => p === "/api/notifications").length).toBeGreaterThanOrEqual(1);
  // The group is in her rail with its unread line, read once more because it changed.
  await expect(page.getByRole("navigation").getByText(`Rollout ${t}`).first()).toBeVisible();
  expect(after.filter((p) => LISTS.test(p)).length).toBeLessThanOrEqual(9);

  // A page with no socket (the inbox): the three figures are asked for on one route, at a
  // slower pace, and a list is read only when its figure moved.
  await page.goto("/#/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" }).first()).toBeVisible();
  await page.waitForTimeout(3_000);
  const quietFrom = asked.length;
  await page.waitForTimeout(32_000);
  const quiet = asked.slice(quietFrom);
  const you = quiet.filter((p) => p === "/api/you").length;
  expect(you).toBeGreaterThanOrEqual(1);
  expect(you).toBeLessThanOrEqual(3);
  expect(quiet.filter((p) => LISTS.test(p)).length).toBeLessThanOrEqual(3);
  test.info().annotations.push({
    type: "idle tab, 32 s with no socket",
    description: `${quiet.length} requests: ${JSON.stringify(quiet)}`,
  });
});
