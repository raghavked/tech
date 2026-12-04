import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

/**
 * A company's structure in the browser, on the server of workspaces (the second pair of
 * playwright.config.ts): an admin places people in teams and names a lead, the lead manages
 * that team, and someone outside it reads; limits per team with the plain statement that none
 * is set; a legal hold that stops a delete; a second admin; a leaver's private session taken
 * over. Each flow makes its own workspace.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string, path = "/") {
  await page.goto(path);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
}

/** Ana makes a workspace in the page; the id is made from its name. */
async function makeWorkspace(page: Page, ana: string, name: string) {
  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(name);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
}

/** A person joins by an open invitation link, as the page would do it for them. */
async function join(
  request: APIRequestContext,
  org: string,
  admin: string,
  id: string,
  name: string,
) {
  const made = await request.post(`/api/workspaces/${org}/invites?user=${admin}`, { data: {} });
  const { token: link } = (await made.json()) as { token: string };
  const res = await request.post(
    `/api/invites/${link}/accept?user=${id}&name=${encodeURIComponent(name)}`,
    { data: {} },
  );
  expect(res.status()).toBe(200);
}

/** A team with one project, made as the page's forms would; answers both ids. */
async function teamWithProject(
  request: APIRequestContext,
  org: string,
  admin: string,
  team: string,
  project: string,
) {
  await request.post(`/api/workspaces/${org}/teams?user=${admin}`, { data: { name: team } });
  const ws = (await (await request.get(`/api/workspaces/${org}?user=${admin}`)).json()) as {
    workspace: { teams: { id: string; name: string }[] };
  };
  const teamId = ws.workspace.teams.find((t) => t.name === team)?.id as string;
  const made = await request.post(`/api/workspaces/${org}/projects?user=${admin}`, {
    data: { name: project, teamId },
  });
  const after = (await made.json()) as {
    workspace: { teams: { id: string; projects: { id: string; name: string }[] }[] };
  };
  const projectId = after.workspace.teams
    .find((t) => t.id === teamId)
    ?.projects.find((p) => p.name === project)?.id as string;
  return { teamId, projectId };
}

test("an admin places people in teams, a lead manages their own, and someone outside the team reads", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `ana-o${t}`;
  const bo = `bo-o${t}`;
  const cy = `cy-o${t}`;
  const dee = `dee-o${t}`;
  const org = `org-${t}`;
  await makeWorkspace(page, ana, `Org ${t}`);
  await join(page.request, org, ana, bo, "Bo");
  await join(page.request, org, ana, cy, "Cy");
  await join(page.request, org, ana, dee, "Dee");
  // A company's worth of people for the list to page: thirty-one in all.
  for (let i = 1; i <= 27; i++)
    await join(
      page.request,
      org,
      ana,
      `p${String(i).padStart(2, "0")}-o${t}`,
      `Person ${String(i).padStart(2, "0")}`,
    );
  const { projectId: api } = await teamWithProject(page.request, org, ana, "Payments", "API");

  await page.goto("/#/settings");
  const card = page.locator(`#teams-${org}`);
  await expect(card.getByRole("heading", { name: "Teams and leads" })).toBeVisible();
  const teams = card.getByRole("list", { name: "Teams" });
  await expect(teams.getByRole("listitem").filter({ hasText: "Payments" })).toContainText(
    "Open to the whole workspace",
  );
  // The people are paged: twenty-five at a time, and the line says where the page stands.
  const people = card.getByRole("list", { name: "Who is in which team" });
  await expect(card.getByText("1 to 25 of 31")).toBeVisible();
  await expect(people.getByRole("listitem")).toHaveCount(25);
  await expect(card.getByRole("button", { name: "Previous" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await card.getByRole("button", { name: "Next" }).click();
  await expect(card.getByText("26 to 31 of 31")).toBeVisible();
  await expect(people.getByRole("listitem")).toHaveCount(6);
  await expect(card.getByRole("button", { name: "Next" })).toHaveAttribute("aria-disabled", "true");

  // Found by name, Bo is placed in Payments, then made its lead.
  await card.getByLabel("Find a person").fill("Bo");
  await expect(people.getByRole("listitem")).toHaveCount(1);
  await expect(card.getByText("1 to 1 of 1")).toBeVisible();
  await card.getByLabel("Add Bo to a team").selectOption({ label: "Payments" });
  await expect(page.getByText("Bo is in Payments.")).toBeVisible();
  const role = card.getByLabel("Bo's role in Payments");
  await expect(role).toHaveValue("member");
  await role.selectOption("lead");
  await expect(page.getByText("Bo leads Payments.")).toBeVisible();
  await expect(role).toHaveValue("lead");
  await expect(teams.getByRole("listitem").filter({ hasText: "Payments" })).toContainText(
    "1 person · Led by Bo",
  );
  // The team's filter shows its people; "In no team" the rest.
  await card.getByLabel("Find a person").fill("");
  await card.getByLabel("Team", { exact: true }).selectOption({ label: "Payments" });
  await expect(people.getByRole("listitem")).toHaveCount(1);
  await expect(people).toContainText("Bo");
  await card.getByLabel("Team", { exact: true }).selectOption({ label: "In no team" });
  await expect(card.getByText("1 to 25 of 30")).toBeVisible();

  // Bo leads Payments: he places Cy in it, and has no hand in the team that is not his.
  const boContext = await browser.newContext();
  const boPage = await boContext.newPage();
  await signIn(boPage, "Bo", bo);
  await boPage.goto("/#/settings");
  const boCard = boPage.locator(`#teams-${org}`);
  await boCard.getByLabel("Find a person").fill("Cy");
  const add = boCard.getByLabel("Add Cy to a team");
  await expect(add.getByRole("option")).toHaveText(["Add to a team", "Payments"]);
  await add.selectOption({ label: "Payments" });
  await expect(boPage.getByText("Cy is in Payments.")).toBeVisible();
  await expect(boCard.getByLabel("Cy's role in Payments")).toHaveValue("member");
  // What he may not do the server refuses too, whatever a page sends.
  const self = await boPage.request.put(`/api/workspaces/${org}/members/${bo}?user=${bo}`, {
    data: { role: "admin" },
  });
  expect(self.status()).toBe(403);

  // Cy, in the team, starts a session in its project.
  const cyContext = await browser.newContext();
  const cyPage = await cyContext.newPage();
  await signIn(cyPage, "Cy", cy);
  const session = `pay-${t}`;
  await cyPage.goto(`/#/p/${api}/s/${session}`);
  const box = cyPage.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(`Check the ledger ${t}`);
  await box.press("Enter");
  await expect(cyPage.getByLabel("Conversation")).toContainText(`Check the ledger ${t}`);

  // Dee is in the workspace and not in Payments: she reads Cy's session, and a session of her
  // own there is refused in words that say who can change it.
  const deeContext = await browser.newContext();
  const deePage = await deeContext.newPage();
  await signIn(deePage, "Dee", dee);
  await deePage.goto(`/#/p/${api}/s/${session}`);
  await expect(deePage.getByLabel("Conversation")).toContainText(`Check the ledger ${t}`, {
    timeout: 15_000,
  });
  await deePage.goto(`/#/p/${api}/s/dee-${t}`);
  await expect(
    deePage
      .getByText(
        "You read API: it is the Payments team's. A lead of Payments or an admin of the workspace can add you to the team; then you can start sessions here.",
      )
      .first(),
  ).toBeVisible({ timeout: 15_000 });
  // The project's own page does not offer her a session to start there, even by the link
  // that opens the form: it says who can add her.
  await deePage.goto(`/#/p/${api}?new=1`);
  await expect(deePage.locator("[data-reads-only]")).toHaveText(
    "You read this project: it is the Payments team's. A lead of Payments or an admin of the workspace can add you to the team; then you can start sessions here.",
  );
  await expect(deePage.getByLabel("Title", { exact: true })).toHaveCount(0);
  // She still works somewhere, so the sidebar's New session leads to a project she works in.
  await expect(deePage.locator(".sidebar a.new, nav a.new").first()).toHaveAttribute(
    "href",
    new RegExp(`#/p/${org}-main\\?new=1$`),
  );
  // In the team nobody was placed in, she works as before.
  await deePage.goto(`/#/p/${org}-main/s/dee-main-${t}`);
  const deeBox = deePage.getByLabel("Directive", { exact: true });
  await expect(deeBox).toBeVisible();
  await deeBox.fill(`Write notes ${t}`);
  await deeBox.press("Enter");
  await expect(deePage.getByLabel("Conversation")).toContainText(`Write notes ${t}`);
  // A person outside the workspace is told nothing of its teams.
  const outside = await deePage.request.get(`/api/workspaces/${org}/people?user=zed-o${t}`);
  expect(outside.status()).toBe(404);
  await boContext.close();
  await cyContext.close();
  await deeContext.close();
});

test("a team's limit stops its sessions, no limit is said plainly, and a legal hold stops a delete", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const t = token();
  const ana = `ana-l${t}`;
  const bo = `bo-l${t}`;
  const org = `lim-${t}`;
  await makeWorkspace(page, ana, `Lim ${t}`);
  await join(page.request, org, ana, bo, "Bo");
  const { teamId, projectId: api } = await teamWithProject(
    page.request,
    org,
    ana,
    "Payments",
    "API",
  );
  await page.request.put(`/api/workspaces/${org}/teams/${teamId}/members/${bo}?user=${ana}`, {
    data: { role: "member" },
  });

  await page.goto("/#/settings");
  const limits = page.locator(`#scoped-${org}`);
  await expect(limits.getByRole("heading", { name: "Limits by team and project" })).toBeVisible();
  // Nothing limits anything yet, and the card says so and offers a place to start.
  const callout = limits.getByRole("status").filter({ hasText: "No spend limit is set" });
  await expect(callout).toContainText(
    "No model call is refused for spend until an admin sets a limit.",
  );
  await expect(callout).toContainText("A place to start: 5M tokens a month for the workspace.");
  await callout.getByRole("button", { name: "Set this limit" }).click();
  await expect(page.getByText("The workspace's limit is 5M tokens a month.")).toBeVisible();
  await expect(callout).toHaveCount(0);

  // A limit that is not a number of tokens is refused on its field.
  const day = limits.getByLabel("Limit for Payments per day, in tokens");
  await day.fill("lots");
  await limits.getByRole("button", { name: "Save limits" }).click();
  await expect(limits.getByRole("alert")).toHaveText(
    "A limit is a number of tokens, like 2M or 150k. Leave it empty for no limit.",
  );
  await expect(day).toHaveAttribute("aria-invalid", "true");
  await expect(day).toBeFocused();
  await day.fill("1");
  await limits.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByText("Limits saved.")).toBeVisible();
  // A key the server does not know is refused by name, never dropped.
  const unknown = await page.request.put(`/api/governance/${org}/spend?user=${ana}`, {
    data: { departments: { payments: { day: 5 } } },
  });
  expect(unknown.status()).toBe(400);
  expect(((await unknown.json()) as { error: string }).error).toBe(
    '"departments" is not a spend limit. A request can set workspace, person, people, providers, teams and projects in tokens, the same under money in dollars, and tokensToo.',
  );

  // Bo works in the team's project until the team's limit stops the agent.
  const boContext = await browser.newContext();
  const boPage = await boContext.newPage();
  await signIn(boPage, "Bo", bo);
  const session = `pay-${t}`;
  await boPage.goto(`/#/p/${api}/s/${session}`);
  const box = boPage.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(`Build a widget ${t}`);
  await box.press("Enter");
  const talk = boPage.getByLabel("Conversation");
  // The turn's first model call runs; its next is stopped by the team's limit.
  await expect(talk).toContainText(
    "The Payments team has reached today's limit of 1 tokens. An admin can raise it in Settings, Workspace.",
    { timeout: 45_000 },
  );

  // The admin reads the team against its limit. The demo model has no price, and the card says so.
  await page.reload();
  await expect(limits.getByText(/of 1 today · At the limit/)).toBeVisible();
  await expect(
    limits.getByText("No price is known for the models used this month, so no cost is shown."),
  ).toBeVisible();

  // A legal hold: a reason is asked for, on its field.
  const hold = page.locator(`#hold-${org}`);
  await expect(hold.getByText("No hold is placed.")).toBeVisible();
  await hold.getByLabel("Hold", { exact: true }).selectOption({ label: "API" });
  await hold.getByRole("button", { name: "Place hold" }).click();
  await expect(hold.getByRole("alert")).toHaveText("Say why the hold is placed, in a few words.");
  await expect(hold.getByLabel("Reason")).toBeFocused();
  await hold.getByLabel("Reason").fill(`Matter ${t}`);
  await hold.getByRole("button", { name: "Place hold" }).click();
  await expect(page.getByText("The hold is placed.", { exact: true })).toBeVisible();
  const held = hold.getByRole("list", { name: "Legal hold" });
  await expect(held).toContainText("On the project API");
  await expect(held).toContainText(new RegExp(`Placed by Ana on .*: Matter ${t}`));
  await expect(hold.getByText("1 session is kept by a hold.")).toBeVisible();
  // Under the hold an admin's own delete is refused, in words that say what to do.
  const del = await page.request.post(
    `/api/governance/${org}/sessions/${session}/delete?user=${ana}`,
    { data: { confirm: session } },
  );
  expect(del.status()).toBe(409);
  expect(((await del.json()) as { error: string }).error).toBe(
    "This session is under a legal hold on its project. Nothing under a hold is deleted; an admin lifts the hold first, in Settings, Workspace.",
  );
  // A member is told a hold exists, and not who placed it or why.
  await boPage.goto("/#/settings");
  const boHold = boPage.locator(`#hold-${org}`);
  await expect(boHold).toContainText(
    "A legal hold is placed here. Sessions under it are not deleted.",
  );
  await expect(boHold).not.toContainText(`Matter ${t}`);
  await expect(boHold.getByRole("button", { name: "Place hold" })).toHaveCount(0);

  // Lifting asks first: focus on the safe answer, Escape takes it; then it is lifted.
  await held.getByRole("button", { name: "Lift the hold on the project API" }).click();
  const ask = hold.getByRole("alertdialog", { name: "Lift hold" });
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await held.getByRole("button", { name: "Lift the hold on the project API" }).click();
  await hold
    .getByRole("alertdialog", { name: "Lift hold" })
    .getByRole("button", { name: "Lift hold" })
    .click();
  await expect(page.getByText("The hold is lifted.", { exact: true })).toBeVisible();
  await expect(hold.getByText("No hold is placed.")).toBeVisible();
  // Placing and lifting are rows of the trail.
  await page.goto(`/#/audit/${org}`);
  await expect(page.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();
  const rows = page.locator(".audit-rows > li");
  await expect(
    rows.filter({ hasText: `Legal hold placed on the project API: Matter ${t}` }),
  ).toHaveCount(1);
  await expect(rows.filter({ hasText: "Legal hold lifted from the project API" })).toHaveCount(1);
  await boContext.close();
});

test("a workspace of three with one admin names a second, and an admin takes over a leaver's private session", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `ana-c${t}`;
  const bo = `bo-c${t}`;
  const cy = `cy-c${t}`;
  const org = `con-${t}`;
  await makeWorkspace(page, ana, `Con ${t}`);
  // One person, one admin: nothing to ask yet.
  await page.goto("/#/settings");
  await expect(
    page.locator(`#teams-${org}`).getByRole("heading", { name: "Teams and leads" }),
  ).toBeVisible();
  await expect(page.locator(`#continuity-${org}`)).toHaveCount(0);
  await join(page.request, org, ana, bo, "Bo");
  await join(page.request, org, ana, cy, "Cy");

  // Cy keeps a private session and works in it.
  const session = `salary-${t}`;
  const cyContext = await browser.newContext();
  const cyPage = await cyContext.newPage();
  await signIn(cyPage, "Cy", cy);
  const made = await cyPage.request.put(
    `/api/projects/${org}-main/sessions/${session}/privacy?user=${cy}`,
    { data: { private: true } },
  );
  expect(made.status()).toBe(200);
  await cyPage.goto(`/#/p/${org}-main/s/${session}`);
  const box = cyPage.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(`Salary bands ${t}`);
  await box.press("Enter");
  await expect(cyPage.getByLabel("Conversation")).toContainText(`Salary bands ${t}`);

  // Three people and one admin: Settings asks for a second.
  await page.reload();
  const card = page.locator(`#continuity-${org}`);
  await expect(card.getByRole("heading", { name: "This workspace has one admin" })).toBeVisible();
  await expect(card).toContainText(
    "If that person leaves or loses access, nobody here can manage keys, people or limits.",
  );
  await card.getByLabel("Second admin").selectOption({ label: "Bo" });
  await card.getByRole("button", { name: "Make admin" }).click();
  await expect(page.getByText("Bo is an admin now.")).toBeVisible();
  // Two admins and nobody's orphaned work: the card has nothing left to say.
  await expect(card).toHaveCount(0);

  // The admin cannot open Cy's private session while she is here.
  const before = await page.request.get(
    `/api/projects/${org}-main/sessions/${session}/privacy?user=${ana}`,
  );
  expect(before.status()).toBe(404);
  // Cy is removed. Her private session is now nobody's to read, and Settings says so.
  const removed = await page.request.delete(`/api/workspaces/${org}/members/${cy}?user=${ana}`);
  expect(removed.status()).toBe(200);
  await page.reload();
  await expect(
    card.getByRole("heading", { name: "Private sessions of people who left" }),
  ).toBeVisible();
  const orphans = card.getByRole("list", { name: "Private sessions of people who left" });
  await expect(orphans.getByRole("listitem")).toHaveCount(1);
  await expect(orphans).toContainText("A private session of Cy in Main");
  // Never its title or its text.
  await expect(orphans).not.toContainText(`Salary bands ${t}`);
  // Taking it over asks first; Escape takes the question away.
  const take = orphans.getByRole("button", { name: "Take over the private session of Cy in Main" });
  await take.click();
  const ask = orphans.getByRole("alertdialog", { name: "Take over" });
  await expect(ask).toContainText("It becomes yours to read, share or open.");
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await take.click();
  await orphans
    .getByRole("alertdialog", { name: "Take over" })
    .getByRole("button", { name: "Take over" })
    .click();
  await expect(page.getByText("The session is yours now.").first()).toBeVisible();
  // It is hers to open now, and what Cy wrote is there.
  await card.getByRole("link", { name: "Open it" }).click();
  await expect(page).toHaveURL(new RegExp(`#/p/${org}-main/s/${session}`));
  await expect(page.getByLabel("Conversation")).toContainText(`Salary bands ${t}`, {
    timeout: 15_000,
  });
  // The other admin is told, and the trail has the row.
  const inbox = (await (await page.request.get(`/api/notifications?user=${bo}`)).json()) as {
    notifications?: { title: string }[];
  };
  expect(JSON.stringify(inbox)).toContain("Ana took over a private session of Cy.");
  await page.goto(`/#/audit/${org}`);
  await expect(
    page.locator(".audit-rows > li").filter({
      hasText: "Ana took over a private session of Cy, who is no longer in the workspace",
    }),
  ).toHaveCount(1);
  await cyContext.close();
});
