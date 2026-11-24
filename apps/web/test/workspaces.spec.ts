import { expect, type Page, test } from "@playwright/test";

/**
 * A server of workspaces in the browser (the second pair of playwright.config.ts): a person
 * makes a workspace for their company, connects its model key, invites a colleague by link,
 * and works in a session; someone outside sees nothing of it.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 90_000 });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string, path = "/") {
  await page.goto(path);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
}

test("a company makes its workspace, connects its key, invites a colleague, and nobody else sees in", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `ana-${t}`;
  const bo = `bo-${t}`;
  const cy = `cy-${t}`;
  const company = `Acme ${t}`;
  const org = `acme-${t}`;

  // Ana signs in to an empty server: the second step asks for her workspace.
  await signIn(page, "Ana", ana);
  await expect(page.getByText("Signed in as Ana")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your workspace" })).toBeVisible();
  // In no workspace yet nothing is offered that leads nowhere: no session to open, no inbox,
  // no queue, no group, and the rail does not call her a member of anything.
  const rail = page.getByRole("navigation", { name: "Sidebar" });
  await expect(page.getByText("Sessions open here once you have a workspace.")).toBeVisible();
  await expect(page.getByText("Try the demo session")).toHaveCount(0);
  await expect(page.getByText("first in owns a session")).toHaveCount(0);
  for (const name of ["Inbox", "Approvals", "New group", "New session"])
    await expect(rail.getByRole("link", { name })).toHaveCount(0);
  await expect(rail.getByRole("button", { name: /Ana/ })).toContainText("No workspace yet");
  // A link into nowhere (a session, the inbox) brings her home, and the address says so, so
  // making the workspace from there lands in it and not on "Not in your workspaces".
  await page.goto("/#/p/default/s/demo");
  await expect(page).toHaveURL(/#\/$/);
  await page.goto("/#/inbox");
  await expect(page).toHaveURL(/#\/$/);
  // Enter with no name says what is missing, on the field.
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("alert")).toHaveText("Give the workspace a name.");
  await expect(page.getByLabel("Workspace name")).toBeFocused();
  await expect(page.getByLabel("Workspace name")).toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Workspace name").fill(company);
  // The page reads her projects again a moment after the workspace is made; meanwhile a second
  // press makes no second workspace.
  await page.route("**/api/me?*", async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue().catch(() => undefined);
  });
  const create = page.getByRole("button", { name: /^Creat/ });
  await create.click();
  await expect(create).toHaveText("Creating");
  // (forced: the busy button says it is disabled, and a hurried second click lands anyway)
  await create.click({ force: true });
  // The workspace's first team appears in the step, and the line under the top row says what
  // its agents run on. This server has provider calls switched off, so the line says that and
  // offers no "Connect your key": connecting one changes nothing here.
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
  await page.unroute("**/api/me?*");
  await expect(page).toHaveURL(/#\/$/);
  const made = (await (await page.request.get(`/api/workspaces?user=${ana}`)).json()) as {
    workspaces: { id: string }[];
  };
  expect(made.workspaces.map((w) => w.id)).toEqual([org]);
  const notice = page.getByRole("status").filter({ hasText: "run the demo model" });
  await expect(notice).toContainText("provider calls switched off");
  await expect(notice.getByRole("link")).toHaveCount(0);
  // The rail names the workspace with her standing in it.
  await expect(rail.getByRole("button", { name: /Ana/ })).toContainText(`${company} · admin`);
  await page.goto("/#/settings");

  // Settings → Workspace: she is its admin, and connects the company's key.
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page).toHaveTitle("Settings · Henosis");
  const section = page.locator(`#workspace-${org}`);
  await expect(section.getByRole("heading", { name: `Workspace · ${company}` })).toBeVisible();
  await expect(section.getByText("You are an admin")).toBeVisible();
  const key = `sk-ant-api03-${"k".repeat(40)}-${t}`;
  // A key that is not one: the message is tied to the field, and focus is back in it.
  const keyField = section.getByLabel("Anthropic API key");
  await keyField.fill("nope");
  await section.getByRole("button", { name: "Connect key" }).click();
  await expect(section.getByRole("alert")).toContainText("does not look like a key");
  await expect(keyField).toHaveAttribute("aria-invalid", "true");
  await expect(keyField).toBeFocused();
  await keyField.fill(key);
  await section.getByRole("button", { name: "Connect key" }).click();
  await expect(section.getByText(`Connected · key ending ${t}`)).toBeVisible();
  // Nobody asked the provider about it here: the card says kept, not working, and so does Check.
  await expect(section.getByText("Kept, not checked")).toBeVisible();
  await expect(section.getByText("Working", { exact: true })).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Check" })).toBeFocused();
  await section.getByRole("button", { name: "Check" }).click();
  await expect(
    page.getByText("Provider calls are switched off here, so the key was not checked."),
  ).toBeVisible();
  // Rename from the keyboard: focus goes into the field, and Escape hands it back to Rename.
  await section.getByRole("button", { name: "Rename" }).press("Enter");
  await expect(section.getByLabel("Workspace name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(section.getByRole("button", { name: "Rename" })).toBeFocused();
  // The question before disconnecting: focus on the safe answer, and Escape takes it.
  await section.getByRole("button", { name: "Disconnect" }).click();
  const ask = section.getByRole("alertdialog", { name: "Disconnect" });
  await expect(ask.getByRole("button", { name: "Keep it" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Disconnect" })).toBeFocused();
  // The key is never shown again: not in the page, not in what the server answers.
  await expect(page.locator("body")).not.toContainText(key);
  const listed = await page.request.get(`/api/workspaces?user=${ana}`);
  expect(await listed.text()).not.toContain(key);

  // An admin link, then withdrawn: the box offering to copy it goes with it, and the next
  // link is a member's again without anyone remembering to switch back.
  const linkField = section.getByLabel("Copy this link now. It is not shown again.");
  await section.getByLabel("Invite as").selectOption("admin");
  await section.getByRole("button", { name: "Create invitation link" }).click();
  await expect(linkField).toBeFocused();
  await expect(section.getByLabel("Invite as")).toHaveValue("member");
  const open = section.getByRole("list", { name: "Invitations" });
  await expect(open.getByRole("listitem")).toHaveCount(1);
  await expect(open).toContainText(/Made .* · not used yet/);
  await open.getByRole("button", { name: /^Withdraw/ }).click();
  await expect(linkField).toHaveCount(0);
  await expect(open).toHaveCount(0);

  // An invitation link for Bo.
  await section.getByRole("button", { name: "Create invitation link" }).click();
  const link = await linkField.inputValue();
  expect(link).toMatch(/#\/join\/[\w-]{20,}$/);

  // Bo opens the link in his own browser. Signed out, the one instruction on the page is a
  // line he can read on the navy card, and it is said aloud.
  const boContext = await browser.newContext();
  const boPage = await boContext.newPage();
  const path = link.replace(/^https?:\/\/[^/]+/, "");
  await boPage.goto(path);
  const hint = boPage.getByRole("status").filter({ hasText: "Sign in to accept the invitation." });
  await expect(hint).toBeVisible();
  // rgb(248, 242, 234) is --grad-fg: 9 : 1 or more on both ends of the gradient.
  await expect(hint).toHaveCSS("color", "rgb(248, 242, 234)");
  // Continue with nothing typed says what is missing instead of doing nothing.
  await boPage.getByRole("button", { name: "Continue" }).click();
  await expect(boPage.getByRole("alert")).toHaveText("Enter your name.");
  await expect(boPage.getByLabel("Your name")).toBeFocused();
  // The server stumbles on the lookup: that is not "this invitation does not exist", and
  // there is a way to try again.
  await boPage.route("**/api/invites/*", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 500, body: "{}" })
      : route.continue(),
  );
  await signIn(boPage, "Bo", bo, path);
  await expect(boPage.getByRole("alert")).toContainText("The server could not be reached");
  await expect(boPage.getByText("This invitation does not exist.")).toHaveCount(0);
  await boPage.unroute("**/api/invites/*");
  await boPage.getByRole("button", { name: "Try again" }).click();
  await expect(boPage.getByRole("heading", { name: `Join ${company}?` })).toBeVisible();
  await expect(boPage.getByText("Ana invited you as a member.")).toBeVisible();
  // He joins while the page is slow to read his projects again: it waits on the join page and
  // never offers him a workspace of his own to make in the meantime.
  await boPage.route("**/api/me?*", async (route) => {
    await new Promise((done) => setTimeout(done, 1200));
    await route.continue().catch(() => undefined);
  });
  await boPage.getByRole("button", { name: "Join", exact: true }).click();
  await expect(boPage.getByRole("button", { name: "Joining" })).toBeVisible();
  await expect(boPage.getByLabel("Workspace name")).toHaveCount(0);
  await expect(boPage).toHaveURL(new RegExp(`#/p/${org}-main$`));
  await expect(boPage.getByLabel("Workspace name")).toHaveCount(0);
  await boPage.unroute("**/api/me?*");

  // Ana sees Bo among the people; Bo, a member, sees no way to manage the key.
  await page.reload();
  const people = section.getByRole("list", { name: "People" });
  await expect(people).toContainText("Bo");
  await expect(people.getByLabel("Role of Bo")).toHaveValue("member");
  await boPage.goto("/#/settings");
  const boSection = boPage.locator(`#workspace-${org}`);
  await expect(boSection.getByText("You are a member")).toBeVisible();
  await expect(boSection.getByRole("button", { name: "Replace" })).toHaveCount(0);
  await expect(boSection.getByRole("button", { name: "Create invitation link" })).toHaveCount(0);

  // They work in one session of the workspace's project.
  const session = `ws-${t}`;
  await page.goto(`/#/p/${org}-main/s/${session}`);
  const box = page.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(`Build a widget ${t}`);
  await box.press("Enter");
  await expect(page.getByLabel("Conversation")).toContainText(`Build a widget ${t}`);
  await boPage.goto(`/#/p/${org}-main/s/${session}`);
  await expect(boPage.getByLabel("Conversation")).toContainText(`Build a widget ${t}`, {
    timeout: 15_000,
  });
  // The rail lists the session for both of them: every read names the person asking.
  await expect(rail.getByRole("link", { name: new RegExp(session) })).toBeVisible({
    timeout: 15_000,
  });
  const boRail = boPage.getByRole("navigation", { name: "Sidebar" });
  await boPage.goto("/#/");
  await expect(boRail.getByRole("link", { name: new RegExp(session) })).toBeVisible({
    timeout: 15_000,
  });
  // The account menu from the keyboard: Enter opens it with focus on its first control, the
  // arrows move, and Escape closes it and hands focus back (the search field stays out of it).
  const account = boRail.getByRole("button", { name: /\bBo\b/ });
  await account.press("Enter");
  const menu = boRail.getByRole("group", { name: "Account" });
  await expect(menu.getByRole("button", { name: "Auto" })).toBeFocused();
  await boPage.keyboard.press("ArrowDown");
  await expect(menu.getByRole("button", { name: "Light" })).toBeFocused();
  await boPage.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(account).toBeFocused();
  // Bo signs out: nothing of the workspace stays in the rail or in what the browser keeps,
  // so the next person on this browser reads no project name and no session title.
  await account.press("Enter");
  await menu.getByRole("button", { name: "Sign out" }).click();
  await expect(boRail.getByRole("link", { name: /Sign in/ })).toBeVisible();
  await expect(boRail).not.toContainText(session);
  await expect(boRail).not.toContainText("Main");
  const kept = await boPage.evaluate(() =>
    Object.keys(localStorage).filter((k) => /recents|lastseen|henosis\.team|henosis\.join/.test(k)),
  );
  expect(kept).toEqual([]);
  // Dee signs in on Bo's browser, in no workspace: no recents, in the rail or the palette.
  await signIn(boPage, "Dee", `dee-${t}`);
  await expect(boPage.getByLabel("Workspace name")).toBeVisible();
  await expect(boRail).not.toContainText(session);
  await boPage.keyboard.press("Control+k");
  const palette = boPage.getByRole("dialog", { name: "Commands" });
  await expect(palette).toBeVisible();
  await expect(palette).not.toContainText(session);
  // The footer counts what it shows, and names no workspace when there is none to name.
  await expect(palette.getByText(/^\d+ of \d+/)).toHaveText("1 of 1");
  await boPage.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  // Cy, who was not invited, signs in to the same server and finds none of it.
  const cyContext = await browser.newContext();
  const cyPage = await cyContext.newPage();
  await signIn(cyPage, "Cy", cy);
  await expect(cyPage.getByLabel("Workspace name")).toBeVisible();
  for (const path of [
    `/api/workspaces/${org}`,
    `/api/projects/${org}-main/sessions`,
    `/api/chat/${org}`,
    `/api/sessions/${session}/export.md`,
  ]) {
    const res = await cyPage.request.get(`${path}?user=${cy}`);
    expect(`${path} ${res.status()}`).toBe(`${path} 404`);
  }
  const mine = await cyPage.request.get(`/api/workspaces?user=${cy}`);
  expect(((await mine.json()) as { workspaces: unknown[] }).workspaces).toEqual([]);
  await cyPage.goto(`/#/p/${org}-main/s/${session}`);
  // Cy is in no workspace: a link into Ana's brings him back to making his own, at home's
  // address, so the workspace he makes there is where he lands.
  await expect(cyPage.getByLabel("Workspace name")).toBeVisible();
  await expect(cyPage).toHaveURL(/#\/$/);
  await expect(cyPage.locator("body")).not.toContainText(`Build a widget ${t}`);
  await cyPage.getByLabel("Workspace name").fill(`Beta ${t}`);
  await cyPage.getByRole("button", { name: "Create workspace" }).click();
  await expect(cyPage.getByRole("button", { name: /^General/ })).toBeVisible();
  await expect(cyPage.getByRole("heading", { name: "Not in your workspaces" })).toHaveCount(0);

  // Now that Cy has a workspace of his own, the same link says it is not his to open.
  await cyPage.goto(`/#/p/${org}-main/s/${session}`);
  await expect(cyPage.getByRole("heading", { name: "Not in your workspaces" })).toBeVisible();
  await expect(cyPage.locator("body")).not.toContainText(`Build a widget ${t}`);
  // The rail names Ana by her standing in the workspace.
  await expect(page.getByRole("button", { name: /Ana.*(admin|owner)/ })).toBeVisible();

  await boContext.close();
  await cyContext.close();
});

test("an invitation that does not exist says so", async ({ page }) => {
  const t = token();
  await signIn(page, "Dee", `dee-${t}`, "/#/join/not-a-real-invitation");
  await expect(page.getByText("This invitation does not exist.")).toBeVisible();
  // A dead end still has a way out.
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
});

test("an invitation made for someone else offers no Join to the person reading it", async ({
  page,
}) => {
  const t = token();
  const ana = `ana-e-${t}`;
  const json = { "content-type": "application/json" };
  // Ana's workspace and an invitation addressed to Dee's email, made over the API: on this
  // server nobody's sign-in proves an address, so the form itself offers no email field.
  const made = await page.request.post(`/api/workspaces?user=${ana}&name=Ana`, {
    headers: json,
    data: { name: `Mail ${t}` },
  });
  expect(made.status()).toBe(201);
  const invite = await page.request.post(`/api/workspaces/mail-${t}/invites?user=${ana}`, {
    headers: json,
    data: { email: "dee@example.com" },
  });
  expect(invite.status()).toBe(201);
  const { token: secret } = (await invite.json()) as { token: string };
  await signIn(page, "Bo", `bo-e-${t}`, `/#/join/${secret}`);
  await expect(page.getByRole("heading", { name: `Join Mail ${t}?` })).toBeVisible();
  await expect(
    page.getByText(
      "This invitation is for dee@example.com. Sign in with that address to accept it.",
    ),
  ).toBeVisible();
  // No control he could only be refused by, and no "invited you" said to someone who was not.
  await expect(page.getByRole("button", { name: "Join", exact: true })).toHaveCount(0);
  await expect(page.getByText(/invited you/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
});
