import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";

/**
 * The desk and private sessions in the browser (docs/25_desk_and_followups.md, docs/07), on
 * the server of workspaces (the second pair of playwright.config.ts): each flow makes its own
 * workspace, so nothing here meets another flow. Ana is the workspace's admin; Bo and Cy are
 * members. The scripted model answers; the desk assembles its answers from the record.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-5);

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

/** A workspace made by `admin` with `members` in it, over the API; answers its ids. */
async function workspace(
  request: APIRequestContext,
  company: string,
  admin: { id: string; name: string },
  members: { id: string; name: string }[],
) {
  const made = await request.post(`/api/workspaces?user=${admin.id}&name=${admin.name}`, {
    data: { name: company },
  });
  expect(made.status()).toBe(201);
  const org = ((await made.json()) as { workspace: { id: string } }).workspace.id;
  for (const m of members) {
    const invite = await request.post(`/api/workspaces/${org}/invites?user=${admin.id}`, {
      data: { role: "member" },
    });
    const { token: t } = (await invite.json()) as { token: string };
    const accepted = await request.post(`/api/invites/${t}/accept?user=${m.id}&name=${m.name}`, {
      data: {},
    });
    expect(accepted.status()).toBe(200);
  }
  const me = (await (await request.get(`/api/me?user=${admin.id}`)).json()) as {
    projects: { projectId: string; teamId: string; name: string }[];
  };
  const project = me.projects[0];
  if (!project) throw new Error("the workspace has no project");
  return { org, project: project.projectId, team: project.teamId, projectName: project.name };
}

/** A page of its own for one person, signed in. */
async function personPage(browser: Browser, name: string, userId: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, name, userId);
  return page;
}

async function steer(page: Page, text: string) {
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(page.getByLabel("Conversation")).toContainText(text);
}

const deskBox = (page: Page) => page.getByLabel("Your question for the desk");
const deskCard = (page: Page) => page.getByRole("region", { name: "Ask the desk" });

test("the desk answers from the record with its sources, asks a person for what it lacks, and remembers the answer", async ({
  browser,
  request,
}) => {
  const t = token();
  const ana = { id: `ana-${t}`, name: "Ana" };
  const bo = { id: `bo-${t}`, name: "Bo" };
  const cy = { id: `cy-${t}`, name: "Cy" };
  const ws = await workspace(request, `Desk ${t}`, ana, [bo, cy]);

  // Cy writes something down in a session: the record now holds it.
  const cyPage = await personPage(browser, cy.name, cy.id);
  await cyPage.goto(`/#/p/${ws.project}/s/staging-${t}`);
  await expect(cyPage.getByLabel("Directive", { exact: true })).toBeVisible();
  await steer(cyPage, "Staging runs Postgres 16 on the host pg-staging");
  await expect(cyPage.getByLabel("Conversation")).toContainText("Done", { timeout: 45_000 });

  // Bo asks the desk on the home page. An empty question says so on the field.
  const boPage = await personPage(browser, bo.name, bo.id);
  const card = deskCard(boPage);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(card.getByRole("alert")).toHaveText("Write a question first.");
  await expect(deskBox(boPage)).toBeFocused();
  await deskBox(boPage).fill("Which database does staging run?");
  await deskBox(boPage).press("Enter");
  // The answer is from the record, and each fact names where it came from, as a link.
  await expect(card).toContainText("This is what the record says.");
  await expect(card).toContainText("Postgres 16");
  const sources = card.getByRole("list", { name: "Sources" });
  await expect(sources.getByRole("link").first()).toBeVisible();
  await expect(card).toContainText("Assembled from the record, word for word.");
  // The citation in the sentence is a link too, reachable from the keyboard, and it opens the place.
  const cite = card.getByRole("link", { name: /^Sources 1: / });
  await cite.focus();
  await expect(cite).toBeFocused();
  await boPage.keyboard.press("Enter");
  await expect(boPage).toHaveURL(new RegExp(`#/(p/${ws.project}/s/staging-${t}|memory/${ws.org})`));

  // What the record lacks: the desk does not guess. It asks a named person and says why.
  await boPage.goto("/#/");
  const question = `What is the codename of the ${t} winter release?`;
  await deskBox(boPage).fill(question);
  await deskBox(boPage).press("Enter");
  await expect(deskCard(boPage)).toContainText(
    "I could not find that. I asked Ana, because Ana leads this workspace.",
  );
  await expect(deskCard(boPage)).toContainText("Ana has the question in their inbox.");

  // Ana finds it in her inbox as a question with an answer box; Remember this is on.
  const anaPage = await personPage(browser, ana.name, ana.id);
  await anaPage.goto("/#/inbox");
  const questions = anaPage.getByRole("region", { name: "Questions for you" });
  await expect(questions).toContainText(question);
  await expect(questions).toContainText("The desk asks you, for Bo");
  await expect(questions).toContainText("Asked of you because Ana leads this workspace.");
  const remember = questions.getByRole("checkbox", { name: /Remember this/ });
  await expect(remember).toBeChecked();
  // Sending nothing says so, with focus back in the box.
  await questions.getByRole("button", { name: "Send answer" }).click();
  await expect(questions.getByRole("alert")).toHaveText("Write an answer first.");
  await expect(questions.getByLabel("Your answer")).toBeFocused();
  await questions.getByLabel("Your answer").fill(`The codename is Juniper ${t}.`);
  await questions.getByRole("button", { name: "Send answer" }).click();
  await expect(anaPage.getByText("Sent, and kept in team memory.")).toBeVisible();
  // The question is closed: its card is gone.
  await expect(anaPage.getByRole("region", { name: "Questions for you" })).toHaveCount(0);

  // The answer went back to Bo, and the same question is now answered from memory: nobody is asked.
  await boPage.goto("/#/inbox");
  await expect(boPage.getByText(`The codename is Juniper ${t}.`).first()).toBeVisible();
  await boPage.goto("/#/");
  await deskBox(boPage).fill(question);
  await deskBox(boPage).press("Enter");
  await expect(deskCard(boPage)).toContainText(`Juniper ${t}`);
  await expect(deskCard(boPage)).not.toContainText("I asked");
  await expect(deskCard(boPage).getByRole("list", { name: "Sources" })).toContainText("memory");
  await anaPage.goto("/#/inbox");
  await expect(anaPage.getByRole("region", { name: "Questions for you" })).toHaveCount(0);

  // In a group anyone mentions the desk: it answers there, with a link to what it cites.
  await anaPage.goto(`/#/c/${ws.org}?new=1`);
  const sheet = anaPage.getByRole("form", { name: "New group" });
  await sheet.getByLabel("Name").fill(`ops-${t}`);
  await sheet.getByRole("button", { name: `Create #ops-${t}` }).click();
  await expect(anaPage).toHaveURL(new RegExp(`#/c/${ws.org}/grp_`));
  const say = anaPage.getByRole("textbox", { name: "Message" });
  // The desk completes like a member, though it is a member of no group.
  await say.fill("@de");
  const list = anaPage.getByRole("listbox", { name: /Mention/i });
  await expect(list.getByRole("option", { name: /desk/ })).toBeVisible();
  await say.press("Enter");
  await expect(say).toHaveValue("@desk ");
  await say.pressSequentially(`where is ${ws.projectName}?`);
  await say.press("Enter");
  const messages = anaPage.getByRole("region", { name: "Messages" });
  await expect(messages).toContainText("The desk");
  await expect(messages).toContainText(`${ws.projectName} has 1 open session.`);
  await expect(messages).toContainText("Cy drives");
  const cited = messages.getByRole("list", { name: "Sources" }).getByRole("link").first();
  await expect(cited).toHaveAttribute("href", `#/p/${ws.project}/s/staging-${t}`);

  // Tenancy: a person outside the workspace reaches none of it.
  const outsider = await request.post(`/api/desk/${ws.org}/ask?user=zed-${t}`, {
    data: { question: "Which database does staging run?" },
  });
  expect(outsider.status()).toBe(404);
  for (const p of [cyPage, boPage, anaPage]) await p.context().close();
});

test("a private session is found and opened by its owner and the people it is shared with, and by nobody else", async ({
  browser,
  request,
}) => {
  const t = token();
  const ana = { id: `ana-${t}`, name: "Ana" };
  const bo = { id: `bo-${t}`, name: "Bo" };
  const cy = { id: `cy-${t}`, name: "Cy" };
  const ws = await workspace(request, `Quiet ${t}`, ana, [bo, cy]);
  const title = `Salary review ${t}`;

  // Cy starts a session and chooses Private on the new-session control.
  const cyPage = await personPage(browser, cy.name, cy.id);
  await cyPage.goto(`/#/p/${ws.project}`);
  await cyPage.getByRole("button", { name: "New session" }).first().click();
  const agents = cyPage.getByRole("region", { name: "Agents" });
  await agents.getByLabel("Title").fill(title);
  const choice = agents.getByRole("checkbox", { name: /^Private/ });
  await expect(choice).not.toBeChecked();
  await choice.focus();
  await cyPage.keyboard.press("Space");
  await expect(choice).toBeChecked();
  await expect(agents).toContainText(
    "Only you and the people you share it with can find or open it.",
  );
  await agents.getByRole("button", { name: "Open", exact: true }).click();
  await expect(cyPage).toHaveURL(new RegExp(`#/p/${ws.project}/s/`));
  const sessionUrl = new URL(cyPage.url()).hash.replace(/\?.*$/, "");
  await expect(cyPage.getByLabel("Directive", { exact: true })).toBeVisible();
  await steer(cyPage, "Draft the zebra salary bands note");
  await expect(cyPage.getByText("Private", { exact: true }).first()).toBeVisible();

  // Bo is on the project and not on the list: the board, the link and the search give him nothing.
  const boPage = await personPage(browser, bo.name, bo.id);
  await boPage.goto(`/#/p/${ws.project}`);
  await expect(boPage.getByRole("heading", { name: ws.projectName, level: 1 })).toBeVisible();
  await expect(boPage.getByRole("button", { name: "New session" }).first()).toBeVisible();
  await expect(boPage.getByText(title)).toHaveCount(0);
  await expect(boPage.getByText("Private session")).toHaveCount(0);
  await boPage.goto(`/${sessionUrl}`);
  await expect(boPage.getByText(/Unknown session/i).first()).toBeVisible();
  await expect(boPage.getByLabel("Directive", { exact: true })).toHaveCount(0);
  const found = (await (
    await request.get(`/api/search?q=zebra&org=${ws.org}&user=${bo.id}`)
  ).json()) as { total: number };
  expect(found.total).toBe(0);

  // Ana leads: she sees that a private session exists and what it spends, not its title.
  const anaPage = await personPage(browser, ana.name, ana.id);
  await anaPage.goto(`/#/p/${ws.project}`);
  const board = anaPage.getByRole("region", { name: "Agents" });
  await expect(board).toContainText("Private session");
  await expect(board).toContainText(
    "you see that it exists and what it spends, not its title or contents",
  );
  await expect(anaPage.getByText(title)).toHaveCount(0);
  await expect(board.getByRole("link", { name: /Private session/ })).toHaveCount(0);

  // Cy shares it with Bo from the share sheet: only its owner has the switch.
  await cyPage.getByRole("button", { name: "Share", exact: true }).click();
  const share = cyPage.getByRole("complementary", { name: "Share" });
  const privacy = share.getByRole("region", { name: "Who can find it" });
  const toggle = privacy.getByRole("switch", { name: "Private session" });
  await expect(toggle).toBeChecked();
  await expect(privacy).toContainText(
    "A lead of the project still sees that a private session exists and what it spends, never its title or contents.",
  );
  await expect(privacy).toContainText("Nobody yet.");
  await privacy.getByLabel("Share with").selectOption({ label: "Bo" });
  await privacy.getByRole("button", { name: "Add" }).click();
  await expect(privacy.getByRole("listitem").filter({ hasText: "Bo" })).toBeVisible();
  // Now Bo opens it.
  await boPage.goto("/#/");
  await boPage.goto(`/${sessionUrl}`);
  await expect(boPage.getByLabel("Directive", { exact: true })).toBeVisible();
  await expect(boPage.getByLabel("Conversation")).toContainText("zebra salary bands");

  // Cy opens it to the project again; the sheet says what making it private would not undo.
  await toggle.focus();
  await cyPage.keyboard.press("Space");
  await expect(cyPage.getByText("This session is open to the project again.")).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await expect(privacy).toContainText(
    "Making it private does not unsend what people have already read.",
  );
  await cyPage.keyboard.press("Escape");
  await expect(share).toHaveCount(0);
  await anaPage.reload();
  await expect(anaPage.getByRole("region", { name: "Agents" })).toContainText(title);
  for (const p of [cyPage, boPage, anaPage]) await p.context().close();
});

test("a lead sets how the desk follows up, sees what is stale, and a reminder is snoozed or handed on", async ({
  browser,
  request,
}) => {
  const t = token();
  const ana = { id: `ana-${t}`, name: "Ana" };
  const bo = { id: `bo-${t}`, name: "Bo" };
  const ws = await workspace(request, `Chase ${t}`, ana, [bo]);

  // Settings → Workspace → Follow-ups: the admin changes the schedule.
  const anaPage = await personPage(browser, ana.name, ana.id);
  await anaPage.goto("/#/settings");
  const card = anaPage.locator(`#followups-${ws.org}`);
  await expect(card.getByRole("heading", { name: /Follow-ups/ })).toBeVisible();
  const first = card.getByLabel("First reminder after");
  await expect(first).toHaveValue("4");
  // A schedule out of order is refused in a sentence, and nothing is saved.
  await first.fill("30");
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByRole("alert")).toContainText("The second reminder comes after the first");
  await first.fill("2");
  await card.getByRole("checkbox", { name: /Count working hours only/ }).uncheck();
  await card.getByRole("button", { name: "Save" }).click();
  await expect(anaPage.getByText("Follow-ups saved.")).toBeVisible();
  const saved = (await (
    await request.get(`/api/desk/${ws.org}/followups?user=${ana.id}`)
  ).json()) as { policy: { firstHours: number; workingHours: boolean } };
  expect(saved.policy).toMatchObject({ firstHours: 2, workingHours: false });
  await card.getByRole("button", { name: "Look now" }).click();
  await expect(anaPage.getByText("Nothing new to remind.")).toBeVisible();
  // The manager's view lists what is stale; with nothing waiting it says so.
  await anaPage.goto(`/#/m/${ws.team}`);
  const stale = anaPage.getByRole("region", { name: "Waiting on people" });
  await expect(stale).toContainText("Nothing has waited past the first reminder.");

  // A member reads the schedule and changes nothing.
  const boPage = await personPage(browser, bo.name, bo.id);
  await boPage.goto("/#/settings");
  const mine = boPage.locator(`#followups-${ws.org}`);
  await expect(mine).toContainText("A lead or an admin changes these.");
  await expect(mine.getByText("2 hours")).toBeVisible();
  await expect(mine.getByRole("button", { name: "Save" })).toHaveCount(0);
  const refused = await request.put(`/api/desk/${ws.org}/followups?user=${bo.id}`, {
    data: { enabled: false },
  });
  expect(refused.status()).toBe(403);

  // A reminder in the inbox, as the server lists one that has waited: Open, Snooze, Not mine.
  // (An hour cannot pass in a flow, so the list is answered here; the schedule itself is
  // proven on the server, packages/server/test/desk.test.ts.)
  const item = {
    key: "mention:grp_x:msg_y:bo",
    kind: "mention",
    what: "Ana's question: “@Bo is the export ready?”",
    where: "#launch",
    route: `#/c/${ws.org}`,
    on: [{ id: bo.id, name: "Bo" }],
    since: Date.now() - 5 * 3_600_000,
    hours: 5,
    reminded: [{ who: bo.id, name: "Bo", at: Date.now(), step: 1 }],
    snoozedUntil: null,
    notMine: false,
  };
  let waiting = [item];
  const acts: { key: string; action: string }[] = [];
  const view = () => ({
    policy: { ...saved.policy, enabled: true, secondHours: 8, leadHours: 16 },
    canEdit: false,
    mine: waiting,
    stale: [],
  });
  await boPage.route("**/api/desk/*/followups?*", (route) => route.fulfill({ json: view() }));
  await boPage.route("**/api/desk/*/followups/act?*", async (route) => {
    acts.push(route.request().postDataJSON() as { key: string; action: string });
    waiting = [];
    await route.fulfill({ json: view() });
  });
  await boPage.goto("/#/inbox");
  const reminders = boPage.getByRole("region", { name: "Still waiting on you" });
  await expect(reminders).toContainText("Ana's question: “@Bo is the export ready?”");
  await expect(reminders).toContainText("#launch · waiting 5 hours");
  await expect(reminders.getByRole("link", { name: "Open" })).toHaveAttribute("href", item.route);
  // From the keyboard: Snooze takes it away for a day.
  const snooze = reminders.getByRole("button", { name: "Snooze a day" });
  await snooze.focus();
  await boPage.keyboard.press("Enter");
  await expect(boPage.getByText("Snoozed. You will be reminded tomorrow.")).toBeVisible();
  await expect(boPage.getByRole("region", { name: "Still waiting on you" })).toHaveCount(0);
  expect(acts).toEqual([{ key: item.key, action: "snooze" }]);
  // Not mine hands it to the lead.
  waiting = [item];
  await boPage.reload();
  await boPage
    .getByRole("region", { name: "Still waiting on you" })
    .getByRole("button", { name: "Not mine" })
    .click();
  await expect(boPage.getByText("The lead was told. It will not come back to you.")).toBeVisible();
  expect(acts[1]).toEqual({ key: item.key, action: "notMine" });
  for (const p of [anaPage, boPage]) await p.context().close();
});
