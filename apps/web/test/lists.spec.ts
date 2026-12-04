import { expect, type Page, type Request, test } from "@playwright/test";

/**
 * Lists the server pages and filters, on a server of workspaces (the second pair of
 * playwright.config.ts). The people of a workspace, the people a group can be made of and the
 * person filter of the audit trail are asked of the server by name, a page at a time; a
 * team's page is one request whatever the number of its projects.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 90_000 });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

interface WorkspaceBody {
  id: string;
  teams: { id: string; name: string; projects: { id: string; name: string }[] }[];
}

/** A workspace made by `admin` with `people` colleagues who joined by one invitation link. */
async function seedCompany(page: Page, admin: string, company: string, people: string[]) {
  const made = (await (
    await page.request.post(`/api/workspaces?user=${admin}&name=Ana`, { data: { name: company } })
  ).json()) as { workspace: WorkspaceBody };
  const org = made.workspace.id;
  const invite = (await (
    await page.request.post(`/api/workspaces/${org}/invites?user=${admin}`, {
      data: { role: "member" },
    })
  ).json()) as { token: string };
  for (const [i, name] of people.entries()) {
    const res = await page.request.post(
      `/api/invites/${invite.token}/accept?user=${userOf(i, org)}&name=${encodeURIComponent(name)}`,
    );
    expect(res.status(), await res.text()).toBe(200);
  }
  await page.reload();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
  return made.workspace;
}

const userOf = (i: number, org: string) => `p${String(i + 1).padStart(2, "0")}-${org}`.slice(0, 40);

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

test("the people of a workspace are asked of the server by page and by name: in Settings, in a new group, and in the trail's filter", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-l${t}`;
  await signIn(page, "Ana", ana);
  // Sixty-four colleagues: more than one page of the directory holds.
  const names = Array.from({ length: 64 }, (_, i) => {
    const nn = String(i + 1).padStart(2, "0");
    return i < 8 ? `Rosa ${nn}` : i === 60 ? `Zofia ${nn}` : `Person ${nn}`;
  });
  const ws = await seedCompany(page, ana, `Lists ${t}`, names);
  const org = ws.id;

  // Settings, People: the page asks for ten, and the server sends ten of the sixty-five.
  const firstPage = page.waitForResponse(
    (r) => r.url().includes(`/api/workspaces/${org}/members`) && r.url().includes("limit=10"),
  );
  await page.goto("/#/settings");
  const sent = (await (await firstPage).json()) as { members: unknown[]; total: number };
  expect(sent.members).toHaveLength(10);
  expect(sent.total).toBe(65);
  const people = page.getByRole("list", { name: "People" });
  await expect(people.getByRole("listitem")).toHaveCount(10);
  await expect(page.getByRole("navigation", { name: "people" })).toContainText("1 to 10 of 65");
  // What is typed is asked of the server, not searched in the ten rows in hand.
  const asked = page.waitForRequest(
    (r) => r.url().includes(`/api/workspaces/${org}/members`) && r.url().includes("q=zofia"),
  );
  await page.getByLabel("Filter people").fill("zofia");
  await asked;
  await expect(people.getByRole("listitem")).toHaveCount(1);
  await expect(people).toContainText("Zofia 61");
  // A change on a filtered page answers that page: she is an admin, and still the one row.
  await people.getByLabel("Role of Zofia 61").selectOption("admin");
  await expect(people.getByLabel("Role of Zofia 61")).toHaveValue("admin");
  await expect(people.getByRole("listitem")).toHaveCount(1);

  // A new group: the picker lists a page, and a name typed is found on the server though
  // the person is past the first page of the directory.
  await page.goto(`/#/c/${org}?new=1`);
  const sheet = page.getByRole("dialog");
  const search = sheet.getByLabel("Add a person or an agent");
  await expect(search).toBeVisible();
  const peopleList = sheet.getByRole("group", { name: "People" });
  await expect(peopleList.getByRole("checkbox")).not.toHaveCount(0);
  await expect(peopleList.getByRole("checkbox", { name: "Zofia 61" })).toHaveCount(0);
  const found = page.waitForRequest(
    (r) => r.url().includes(`/api/chat/${org}/directory`) && r.url().includes("q=zofia"),
  );
  await search.fill("zofia");
  await found;
  await expect(peopleList.getByRole("checkbox", { name: "Zofia 61" })).toBeVisible();
  await peopleList.getByText("Zofia 61").click();
  await expect(peopleList.getByRole("checkbox", { name: "Zofia 61" })).toBeChecked();
  // Other words list other people; with the field empty again the pick is still there,
  // first and checked, though she is not on the first page of the directory.
  await search.fill("rosa");
  await expect(peopleList.getByRole("checkbox", { name: "Rosa 03" })).toBeVisible();
  await search.fill("");
  await expect(peopleList.getByRole("checkbox", { name: "Zofia 61" })).toBeChecked();
  await page.keyboard.press("Escape");

  // The audit trail: the person filter is a name typed, not a list of everyone.
  await page.goto(`/#/audit/${org}`);
  await expect(page.getByRole("heading", { name: /Audit/ }).first()).toBeVisible();
  const person = page.getByLabel("Asked by");
  if (!(await person.isVisible())) await page.getByRole("button", { name: /^Filters/ }).click();
  await expect(person).toBeVisible();
  await expect(person).toHaveJSProperty("tagName", "INPUT");
  await person.fill("ros");
  await expect(page.getByText(/^Choose one of the names offered\./)).toBeVisible();
  await person.fill("Rosa 03");
  await expect(page.getByText("Only what Rosa 03 asked for.")).toBeVisible();
  const filtered = page.waitForRequest(
    (r) => r.url().includes(`/api/governance/${org}/audit`) && /person=p03-/.test(r.url()),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await filtered;
  // Emptying the field is "anyone" again.
  await person.fill("");
  const anyone = page.waitForRequest(
    (r) => r.url().includes(`/api/governance/${org}/audit`) && !r.url().includes("person="),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await anyone;
});

test("a team's page is one request for all of its projects", async ({ page }) => {
  const t = token();
  const ana = `ana-b${t}`;
  await signIn(page, "Ana", ana);
  const ws = await seedCompany(page, ana, `Board ${t}`, []);
  const org = ws.id;
  // A team of six projects, two sessions in each.
  const post = async (path: string, data: unknown) =>
    (await (await page.request.post(`${path}?user=${ana}`, { data })).json()) as {
      workspace: WorkspaceBody;
    };
  const withTeam = await post(`/api/workspaces/${org}/teams`, { name: "Crew" });
  const teamId = withTeam.workspace.teams.find((x) => x.name === "Crew")?.id as string;
  let last = withTeam.workspace;
  for (let p = 1; p <= 6; p++)
    last = (await post(`/api/workspaces/${org}/projects`, { name: `Crew project ${p}`, teamId }))
      .workspace;
  await page.reload();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
  const projects = last.teams.find((x) => x.id === teamId)?.projects ?? [];
  expect(projects).toHaveLength(6);
  for (const p of projects)
    await seedSessions(page, p.id, ana, [`${p.name} alpha`, `${p.name} beta`]);

  const requests: string[] = [];
  const note = (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) requests.push(u.pathname);
  };
  page.on("request", note);
  const board = page.waitForResponse((r) => r.url().includes(`/api/teams/${teamId}/board`));
  await page.goto(`/#/m/${teamId}`);
  const answer = (await (await board).json()) as {
    projects: { projectId: string; sessions: { title: string }[] }[];
  };
  expect(answer.projects).toHaveLength(6);
  expect(answer.projects.every((p) => p.sessions.length === 2)).toBe(true);
  // The page shows the team's twelve agents from that one answer.
  await expect(page.getByText("Crew project 3 alpha").first()).toBeVisible();
  await expect(page.getByText("Crew project 6 beta").first()).toBeVisible();
  await page.waitForTimeout(1500);
  page.off("request", note);
  // No list of sessions and no state was asked for project by project.
  const perProject = requests.filter((p) => /^\/api\/projects\/[^/]+(\/sessions)?$/.test(p));
  expect(perProject).toEqual([]);
  expect(requests.filter((p) => p === `/api/teams/${teamId}/board`).length).toBeGreaterThanOrEqual(
    1,
  );
});
