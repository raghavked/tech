import { expect, type Page, test } from "@playwright/test";

/**
 * The web app at the size of a real company, on a server of workspaces (the second pair of
 * playwright.config.ts). Each flow seeds what it needs through the API, as the app itself
 * would, and then reads the page the way a person does:
 *
 *   - the rail of a workspace with more projects than a screen: one request for all of it,
 *     the person's own session first, the rest behind a count with a filter;
 *   - a project with more sessions than a page: the newest page, and an "older" control that
 *     adds below what is on screen without moving it;
 *   - Settings for a workspace of dozens: sections that fold, an index, a filter and pages
 *     over the people, and the heavier cards closed until asked for;
 *   - a server that answers 503: one plain line with when the app tries again, and the page
 *     fills by itself once the server answers.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 60_000 });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

interface Seeded {
  org: string;
  teams: { id: string; name: string; projects: { id: string; name: string }[] }[];
}

/** A workspace made through the API by `admin`, with `teams` teams of `perTeam` projects each. */
async function seedWorkspace(
  page: Page,
  admin: string,
  company: string,
  teams: number,
  perTeam: number,
): Promise<Seeded> {
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(`${path}?user=${admin}&name=Ana`, { data });
    expect(res.status(), `${path}: ${await res.text()}`).toBeLessThan(300);
    return (await res.json()) as { workspace: WorkspaceBody };
  };
  const made = await post("/api/workspaces", { name: company });
  const org = made.workspace.id;
  let last = made.workspace;
  for (let t = 0; t < teams; t++) {
    const withTeam = await post(`/api/workspaces/${org}/teams`, { name: `Crew ${t + 1}` });
    const teamId = withTeam.workspace.teams.find((x) => x.name === `Crew ${t + 1}`)?.id;
    for (let p = 0; p < perTeam; p++) {
      last = (
        await post(`/api/workspaces/${org}/projects`, {
          name: `Crew ${t + 1} project ${String(p + 1).padStart(2, "0")}`,
          teamId,
        })
      ).workspace;
    }
  }
  // The page was signed in before the workspace existed: it reads the person's projects again.
  await page.reload();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
  return { org, teams: last.teams };
}

interface WorkspaceBody {
  id: string;
  teams: Seeded["teams"];
}

/** Sessions made over the project's own socket, as "New session" makes one. */
async function seedSessions(page: Page, projectId: string, userId: string, titles: string[]) {
  await page.evaluate(
    ({ projectId, userId, titles }) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`);
        const timer = setTimeout(
          () => reject(new Error("the sessions were not made in time")),
          20000,
        );
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "project.subscribe", projectId, userId, tail: 1 }));
          titles.forEach((title, i) => {
            ws.send(
              JSON.stringify({
                type: "session.create",
                sessionId: `${projectId}-s${String(i + 1).padStart(2, "0")}`,
                title,
                policy: {},
              }),
            );
          });
          // The server answers in order: the brief comes back once every session exists.
          ws.send(JSON.stringify({ type: "fleet.brief" }));
        };
        ws.onmessage = (m) => {
          const msg = JSON.parse(String(m.data)) as { type: string; message?: string };
          if (msg.type === "error") reject(new Error(msg.message));
          if (msg.type !== "fleet.brief") return;
          clearTimeout(timer);
          ws.close();
          resolve();
        };
        ws.onerror = () => reject(new Error("the project socket failed"));
      }),
    { projectId, userId, titles },
  );
}

test("a company's rail is one request: the person's own session first, every other project behind a count with a filter", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-r${t}`;
  await signIn(page, "Ana", ana);
  // 3 teams of 9 projects beside the first team's one: 28 projects, more than a screen of them.
  const { org, teams } = await seedWorkspace(page, ana, `Rail ${t}`, 3, 9);
  const mine = teams.find((x) => x.name === "Crew 3")?.projects[4];
  if (!mine) throw new Error("the workspace was not seeded");
  expect(teams.reduce((n, x) => n + x.projects.length, 0)).toBe(28);

  // Every request the page makes from here on is noted.
  const asked: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname.startsWith("/api/")) asked.push(url.pathname);
  });
  // Ana opens a session in one project of the twenty-eight.
  const session = `mine-${t}`;
  await page.goto(`/#/p/${mine.id}/s/${session}`);
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
  const rail = page.getByRole("navigation", { name: "Sidebar" });
  await expect(rail.locator(".agent", { hasText: session })).toBeVisible({ timeout: 15_000 });

  // The card came from the rail's one route.
  expect(asked.filter((p) => p === "/api/rail").length).toBeGreaterThanOrEqual(1);
  // Home.
  const fromHome = asked.length;
  await page.goto("/#/");
  await expect(page.getByText("Signed in as Ana")).toBeVisible();
  // Her own session's project is drawn, under its team's name; the other 27 are a count.
  const block = rail.locator(".project-block", { hasText: mine.name });
  await expect(block.locator(".agent", { hasText: session })).toBeVisible();
  await expect(rail.locator(".rail-team", { hasText: "Crew 3" })).toBeVisible();
  const fold = rail.getByRole("button", { name: /27 more projects/ });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(rail.locator(".project-block")).toHaveCount(1);
  await expect(rail.getByRole("link", { name: "Crew 1 project 03" })).toHaveCount(0);
  // The home page says the same two figures as the rail, and where the rest are.
  await expect(page.locator(".home-counts")).toHaveText(
    "0 sessions working, nothing waiting on you. 1 open across 28 projects.",
  );

  // An idle tab: a few seconds in, the rail was read at most a couple of times, and no project
  // was asked for its sessions (before, each of the 28 was, every 8 seconds).
  await page.waitForTimeout(4_000);
  const idle = asked.slice(fromHome);
  expect(idle.filter((p) => p === "/api/rail").length).toBeLessThanOrEqual(2);
  expect(idle.filter((p) => /^\/api\/projects\/[^/]+\/sessions/.test(p))).toEqual([]);

  // The fold opens to a page of names by team, with a filter; a project is two keys away.
  await fold.focus();
  await page.keyboard.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(rail.getByRole("link", { name: "Crew 1 project 03" })).toBeVisible();
  const filter = rail.getByLabel("Filter projects");
  await filter.fill("crew 2 project 07");
  const rows = rail.locator(".rail-fold-row");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Crew 2 project 07");
  await filter.fill("no such project");
  await expect(rail.getByText("No project matches.")).toBeVisible();
  await filter.fill("project 07");
  await expect(rows).toHaveCount(3);
  await rows.first().getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`#/p/${org}-crew-1-project-07$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Crew 1 project 07");
  // The project on screen is drawn on the rail in full; hers stays where it was.
  await expect(rail.locator(".project-block")).toHaveCount(2);
  await expect(rail.getByRole("button", { name: /26 more projects/ })).toBeVisible();
});

test("a project with more sessions than a page shows the newest, and older ones arrive below without moving what is on screen", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-p${t}`;
  await signIn(page, "Ana", ana);
  const { org } = await seedWorkspace(page, ana, `Paged ${t}`, 0, 0);
  const project = `${org}-main`;
  const titles = Array.from(
    { length: 37 },
    (_, i) => `Task ${String(i + 1).padStart(2, "0")} ${t}`,
  );
  await seedSessions(page, project, ana, titles);

  // What the server answers a page with: the newest 30 of 37, and where the older ones begin.
  const head = (await (
    await page.request.get(`/api/projects/${project}/sessions?limit=30&user=${ana}`)
  ).json()) as { rows: { title: string }[]; total: number; prev: number | null };
  expect(head.total).toBe(37);
  expect(head.rows).toHaveLength(30);
  expect(head.prev).not.toBeNull();

  await page.goto(`/#/p/${project}`);
  const board = page.getByRole("region", { name: "Agents" });
  const row = (n: number) => board.getByText(`Task ${String(n).padStart(2, "0")} ${t}`);
  await expect(row(37)).toBeVisible();
  // The lede counts with the server's figures; the board draws a page.
  await expect(page.locator(".lede-line")).toContainText("0 live of 37 sessions.");
  await expect(board.locator(".agentrow")).toHaveCount(30);
  await expect(row(8)).toBeVisible();
  await expect(row(7)).toHaveCount(0);
  await expect(board.getByText("Showing 30 of 37 sessions")).toBeVisible();

  // "Older" adds the page before, below: the row that was on screen has not moved.
  const older = board.getByRole("button", { name: "Show the last 7" });
  await row(8).scrollIntoViewIfNeeded();
  const before = await row(8).boundingBox();
  await older.focus();
  await page.keyboard.press("Enter");
  await expect(row(1)).toBeVisible();
  await expect(board.locator(".agentrow")).toHaveCount(37);
  const after = await row(8).boundingBox();
  expect(Math.abs((after?.y ?? 0) - (before?.y ?? -100))).toBeLessThan(2);
  // Nothing is left to fetch, so the control is gone.
  await expect(board.getByRole("button", { name: /^Show/ })).toHaveCount(0);
});

test("Settings for a workspace of dozens: an index, sections that fold, a filter and pages over the people", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `ana-s${t}`;
  await signIn(page, "Ana", ana);
  const { org } = await seedWorkspace(page, ana, `Folded ${t}`, 1, 12);
  // Twenty-seven colleagues join through one open invitation link.
  const invite = (await (
    await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
      data: { role: "member" },
    })
  ).json()) as { token: string };
  const context = await browser.newContext();
  for (let i = 1; i <= 27; i++) {
    const who = `p${String(i).padStart(2, "0")}-${t}`;
    // Eight are called Rosa and one Mireille, so a filter has something to tell apart.
    const nn = String(i).padStart(2, "0");
    const name = i <= 8 ? `Rosa ${nn}` : i === 23 ? `Mireille ${nn}` : `Person ${nn}`;
    const res = await context.request.post(
      `http://127.0.0.1:${WEB_PORT}/api/invites/${invite.token}/accept?user=${who}&name=${encodeURIComponent(name)}`,
    );
    expect(res.status(), await res.text()).toBe(200);
  }
  await context.close();

  await page.goto("/#/settings");
  const index = page.getByRole("navigation", { name: "Sections" });
  await expect(index.getByRole("button", { name: "Workspace" })).toBeVisible();
  await expect(index.getByRole("button", { name: "Keyboard" })).toBeVisible();
  // A section that has nothing to show for her is not in the index.
  await expect(index.getByRole("button", { name: "Account" })).toHaveCount(0);

  // People: a page of ten of the twenty-eight, with a filter by name.
  const people = page.getByRole("list", { name: "People" });
  await expect(people.getByRole("listitem")).toHaveCount(10);
  const pager = page.getByRole("navigation", { name: "people" });
  await expect(pager).toContainText("1 to 10 of 28");
  await pager.getByRole("button", { name: "Next" }).click();
  await expect(pager).toContainText("11 to 20 of 28");
  await expect(people.getByRole("listitem")).toHaveCount(10);
  const filter = page.getByLabel("Filter people");
  await filter.fill("rosa");
  // The eight Rosas, on one page.
  await expect(people.getByRole("listitem")).toHaveCount(8);
  await expect(pager).toContainText("1 to 8 of 8");
  await filter.fill("mireille");
  await expect(people.getByRole("listitem")).toHaveCount(1);
  await expect(people).toContainText("Mireille 23");
  // The row's own controls still work on a filtered list: she becomes an admin.
  await people.getByLabel("Role of Mireille 23").selectOption("admin");
  await expect(people.getByLabel("Role of Mireille 23")).toHaveValue("admin");
  await filter.fill("nobody by that name");
  await expect(page.getByText("No people match.")).toBeVisible();
  await filter.fill("");
  await expect(pager).toContainText("1 to 10 of 28");

  // Projects: thirteen, a page of ten, filtered by the team's name too.
  const projects = page.getByRole("list", { name: "Projects" });
  await expect(projects.locator("li.rowitem")).toHaveCount(10);
  await page.getByLabel("Filter projects").last().fill("general");
  await expect(projects.locator("li.rowitem")).toHaveCount(1);
  await expect(projects).toContainText("Main");

  // In a workspace this large the heavier cards wait, closed, and open on request.
  const spend = page.getByRole("button", { name: /^Spend limits/ });
  await expect(spend).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("heading", { name: "Spend limits" })).toHaveCount(0);
  await spend.focus();
  await page.keyboard.press("Enter");
  await expect(spend).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("heading", { name: "Spend limits" })).toBeVisible();

  // The index brings a section on screen from anywhere, by keyboard too; a section folds to
  // its name and opens again.
  await index.getByRole("button", { name: "Keyboard" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Keyboard" })).toBeInViewport();
  const single = page.getByLabel("Single-key shortcuts");
  await expect(single).toBeVisible();
  await page.getByRole("button", { name: "Close Keyboard" }).click();
  await expect(single).toBeHidden();
  const reopened = page.getByRole("heading", { name: "Keyboard" }).getByRole("button");
  await expect(reopened).toHaveAttribute("aria-expanded", "false");
  await reopened.click();
  await expect(page.getByRole("button", { name: "Close Keyboard" })).toBeVisible();
  await expect(single).toBeVisible();
  // The whole page is a few screens, not fifty-eight.
  const height = await page
    .locator(".scroll")
    .first()
    .evaluate((el) => el.scrollHeight);
  expect(height).toBeLessThan(16_000);
});

test("a server that says it is busy gets one plain line and a retry, never a raw error or an empty page", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-b${t}`;
  await signIn(page, "Ana", ana);
  const { org } = await seedWorkspace(page, ana, `Busy ${t}`, 0, 0);
  const project = `${org}-main`;
  await page.goto(`/#/p/${project}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Main");

  // The server starts answering every request the way it does while it loads.
  let busy: { body: Record<string, unknown>; after: string } | null = {
    body: { ok: false, loading: true, error: "The server is starting. Try again in a moment." },
    after: "1",
  };
  let refused = 0;
  await page.route("**/api/**", async (route) => {
    if (!busy) return route.continue().catch(() => undefined);
    refused += 1;
    await route.fulfill({
      status: 503,
      headers: { "retry-after": busy.after, "content-type": "application/json" },
      body: JSON.stringify(busy.body),
    });
  });
  await page.reload();
  const line = page.locator(".busy-line");
  await expect(line).toHaveText(
    /^The server is starting up\. Trying again (in \d+ seconds?|now)\.$/,
  );
  await expect(line).toHaveAttribute("role", "status");
  // The page is the app with its rail, waiting: no status code, no error, nothing blank.
  await expect(page.getByRole("navigation", { name: "Sidebar" })).toBeVisible();
  await expect(page.getByText(/503|Service Unavailable/)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  // It asks again by itself, more than once, at the pace the server named.
  const first = refused;
  await expect.poll(() => refused, { timeout: 8_000 }).toBeGreaterThan(first + 2);

  // The database goes away instead: the same line says which it is.
  busy = {
    body: { ok: false, database: "away", error: "The database is not answering." },
    after: "1",
  };
  await expect(line).toHaveText(/^The server cannot reach its database right now\. Trying again/, {
    timeout: 8_000,
  });

  // The server answers again: the line goes and the page fills, with no reload and no click.
  busy = null;
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Main", { timeout: 15_000 });
  await expect(line).toBeHidden({ timeout: 10_000 });
  await expect(page.getByRole("region", { name: "Agents" })).toBeVisible();
  await expect(page.getByText(/503|Service Unavailable/)).toHaveCount(0);
});
