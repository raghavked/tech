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

test("the open invitations, the people of the spend limits, the convene sheet's models and the trail's projects are asked of the server by page and by name", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const t = token();
  const ana = `ana-m${t}`;
  await signIn(page, "Ana", ana);
  const names = Array.from({ length: 64 }, (_, i) => {
    const nn = String(i + 1).padStart(2, "0");
    return i === 60 ? `Zofia ${nn}` : `Person ${nn}`;
  });
  const ws = await seedCompany(page, ana, `More ${t}`, names);
  const org = ws.id;
  const teamId = ws.teams[0]?.id as string;
  // Twelve more open invitations (the one the people joined with stays open), two for admins.
  for (let i = 0; i < 12; i++)
    expect(
      (
        await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
          data: { role: i < 2 ? "admin" : "member" },
        })
      ).status(),
    ).toBe(201);
  // Twenty-four more projects: more than the trail's filter offers without being asked.
  for (let i = 1; i <= 24; i++)
    expect(
      (
        await page.request.post(`/api/workspaces/${org}/projects?user=${ana}`, {
          data: { name: `Venture ${String(i).padStart(2, "0")}`, teamId },
        })
      ).status(),
    ).toBe(201);

  // Settings, Invitations: ten of the thirteen, and the members answer no longer carries them all.
  const members = page.waitForResponse(
    (r) => r.url().includes(`/api/workspaces/${org}/members`) && r.url().includes("limit=10"),
  );
  const firstInvites = page.waitForResponse(
    (r) => r.url().includes(`/api/workspaces/${org}/invites`) && r.url().includes("limit=10"),
  );
  await page.goto("/#/settings");
  const membersBody = (await (await members).json()) as { invites: unknown[]; invitesOpen: number };
  expect(membersBody.invitesOpen).toBe(13);
  expect(membersBody.invites.length).toBeLessThanOrEqual(10);
  const invitesBody = (await (await firstInvites).json()) as { invites: unknown[]; total: number };
  expect(invitesBody.invites).toHaveLength(10);
  expect(invitesBody.total).toBe(13);
  const invites = page.getByRole("list", { name: "Invitations" });
  await expect(invites.getByRole("listitem")).toHaveCount(10);
  const invitePager = page.getByRole("navigation", { name: "invitations" });
  await expect(invitePager).toContainText("1 to 10 of 13");
  // The filter is the server's: "admin" keeps the two made for admins.
  const askedInvites = page.waitForRequest(
    (r) => r.url().includes(`/api/workspaces/${org}/invites`) && r.url().includes("q=admin"),
  );
  await page.getByLabel("Filter invitations").fill("admin");
  await askedInvites;
  await expect(invites.getByRole("listitem")).toHaveCount(2);
  // Withdrawing one answers the page the admin is on: one is left under the same filter.
  await invites
    .getByRole("button", { name: /^Withdraw/ })
    .first()
    .click();
  await expect(invites.getByRole("listitem")).toHaveCount(1);
  await page.getByLabel("Filter invitations").fill("");
  await expect(invitePager).toContainText("1 to 10 of 12");
  // The pager is reached with the keyboard.
  await invitePager.getByRole("button", { name: "Next" }).focus();
  await page.keyboard.press("Enter");
  await expect(invitePager).toContainText("11 to 12 of 12");

  // Settings, Spend limits: ten people of the sixty-five, found by name on the server.
  const firstSpend = page.waitForResponse(
    (r) => r.url().includes(`/api/governance/${org}/spend`) && r.url().includes("limit=10"),
  );
  await page.getByRole("button", { name: "Spend limits" }).first().click();
  const spendBody = (await (await firstSpend).json()) as {
    spend: { people: { id: string; name: string }[]; peopleTotal: number };
  };
  expect(spendBody.spend.people).toHaveLength(10);
  expect(spendBody.spend.peopleTotal).toBe(65);
  const spend = page.locator(`#spend-${org}`);
  await expect(spend.getByRole("navigation", { name: "limits by person" })).toContainText(
    "1 to 10 of 65",
  );
  const firstName = spendBody.spend.people[0]?.name as string;
  const firstId = spendBody.spend.people[0]?.id as string;
  // A limit typed on the first page stays typed while another person is found by name.
  await spend.getByLabel(`${firstName}, tokens per month`).fill("300k");
  const askedSpend = page.waitForRequest(
    (r) => r.url().includes(`/api/governance/${org}/spend`) && r.url().includes("q=zofia"),
  );
  await spend.getByLabel("Filter limits by person").fill("zofia");
  await askedSpend;
  const zofia = spend.getByLabel("Zofia 61, tokens per month");
  await expect(zofia).toBeVisible();
  await expect(spend.getByLabel(`${firstName}, tokens per month`)).toHaveCount(0);
  await zofia.fill("500k");
  await zofia.press("Enter");
  await expect(page.getByText("Limits saved.")).toBeVisible();
  // Both were kept, and nobody else got a limit: the request named the two that changed.
  const kept = (await (
    await page.request.get(`/api/governance/${org}/spend?user=${ana}&limit=1`)
  ).json()) as { spend: { policy: { people: Record<string, { month: number | null }> } } };
  expect(kept.spend.policy.people).toEqual({
    [firstId]: { day: null, month: 300_000 },
    [userOf(60, org)]: { day: null, month: 500_000 },
  });
  // The page still shows the filtered row, with the limit as the server holds it.
  await expect(zofia).toHaveValue("500k");
  await spend.getByLabel("Filter limits by person").fill("");
  await expect(spend.getByLabel(`${firstName}, tokens per month`)).toHaveValue("300k");

  // The convene sheet: a workspace with more member models than a page lists a few and
  // finds the rest by name; the convener's own model is picked though it is not on that page.
  const groupName = `Circle ${t}`;
  await page.goto(`/#/c/${org}?new=1`);
  const sheet = page.getByRole("form", { name: "New group" });
  await sheet.getByLabel("Name").fill(groupName);
  await sheet.getByRole("button", { name: `Create #${groupName}` }).click();
  await expect(page).toHaveURL(new RegExp(`#/c/${org}/grp_`));
  await page.getByRole("button", { name: "Convene a council" }).click();
  const convene = page.getByRole("form", { name: "Convene a council" });
  await expect(convene).toBeVisible();
  const models = convene.getByRole("group", { name: "Member models" });
  await expect(models.getByRole("checkbox", { name: "Ana's agent" })).toBeChecked();
  await expect(models).toContainText("1 of 65");
  // A dozen and the one picked, not sixty-five.
  expect(await models.getByRole("checkbox").count()).toBeLessThanOrEqual(13);
  await expect(models.getByRole("checkbox", { name: "Zofia 61's agent" })).toHaveCount(0);
  const askedModels = page.waitForRequest(
    (r) => r.url().includes(`/api/chat/${org}/directory`) && r.url().includes("q=zofia"),
  );
  const find = convene.getByLabel("Find a member model by name");
  await find.focus();
  await page.keyboard.type("zofia");
  await askedModels;
  const hers = models.getByRole("checkbox", { name: "Zofia 61's agent" });
  await expect(hers).toBeVisible();
  await hers.check();
  // Other words list other models; hers stays, first and checked.
  await find.fill("person 07");
  await expect(models.getByRole("checkbox", { name: "Person 07's agent" })).toBeVisible();
  await expect(hers).toBeChecked();
  await find.fill("");
  await expect(hers).toBeChecked();
  await expect(models).toContainText("2 of 65");
  // She can chair, though the chair's list is not everyone either.
  const chair = convene.getByLabel("Chair", { exact: true });
  await chair.selectOption({ label: "Zofia 61's agent" });
  const task = `Weigh the rollout ${t}`;
  await convene.getByLabel("Task").fill(task);
  await convene.getByRole("button", { name: "Convene", exact: true }).click();
  await expect(page).toHaveURL(/\/council\/cnc_/, { timeout: 15_000 });
  await expect(page.getByRole("region", { name: "Council room" })).toContainText(
    "convened by Ana with 2 models",
  );

  // The audit trail: with more projects than the filter offers, one is found by name.
  const trail = page.waitForResponse(
    (r) => /\/api\/governance\/[^/]+\/audit\?/.test(r.url()) && r.url().includes(org),
  );
  await page.goto(`/#/audit/${org}`);
  const facets = (
    (await (await trail).json()) as {
      facets: { projects: unknown[]; projectsTotal: number };
    }
  ).facets;
  expect(facets.projectsTotal).toBe(25);
  expect(facets.projects).toHaveLength(20);
  const project = page.getByLabel("Project", { exact: true });
  if (!(await project.isVisible())) await page.getByRole("button", { name: /^Filters/ }).click();
  await expect(project).toBeVisible();
  await expect(project).toHaveJSProperty("tagName", "INPUT");
  const askedProjects = page.waitForRequest(
    (r) => r.url().includes(`/api/governance/${org}/audit/projects`) && r.url().includes("q=vent"),
  );
  await project.fill("vent");
  await askedProjects;
  await expect(page.getByText(/more match\. Type more of the name to narrow them\./)).toBeVisible();
  await project.fill("Venture 23");
  await expect(page.getByText("Only what happened in Venture 23.")).toBeVisible();
  const filtered = page.waitForRequest(
    (r) =>
      /\/api\/governance\/[^/]+\/audit\?/.test(r.url()) && /project=[^&]*venture-23/.test(r.url()),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await filtered;
  // Emptying the field is any project again.
  await project.fill("");
  const any = page.waitForRequest(
    (r) => /\/api\/governance\/[^/]+\/audit\?/.test(r.url()) && !r.url().includes("project="),
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await any;
});
