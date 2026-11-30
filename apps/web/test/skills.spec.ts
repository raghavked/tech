import { expect, type Page, test } from "@playwright/test";

/**
 * Team skills in the browser (docs/22_skills.md), on the server of workspaces (the second pair
 * of playwright.config.ts) with the scripted model: a plan is sent back and then approved, the
 * session shows the skill drafted from that, a lead keeps it, and the next session in another
 * project of the workspace is told of it, reads it and follows it. A prompt that worked first
 * time is saved and offered in the composer. Someone outside the workspace sees none of it.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-4);
const NOTE = "Also write `docs/limits.md` with the limits and how to change them";

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

async function makeWorkspace(page: Page, name: string) {
  await page.getByLabel("Workspace name").fill(name);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
}

/** A new session from the project page (plan first is on by default), opened and joined. */
async function newSession(page: Page, project: string, id: string, title: string) {
  await page.goto(`/#/p/${project}`);
  const agents = page.getByRole("region", { name: "Agents" });
  await agents.getByRole("button", { name: "New session" }).click();
  await expect(page.getByLabel("Plan first")).toBeChecked();
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Session id", { exact: true }).fill(id);
  await agents.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
}

async function steer(page: Page, text: string) {
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(page.getByLabel("Conversation")).toContainText(text);
}

const conversation = (page: Page) => page.getByLabel("Conversation");
const planCard = (page: Page) => page.getByRole("region", { name: "Plan" }).last();
const skillCards = (page: Page) => page.getByRole("region", { name: "Skills from this session" });
const rate5 = (page: Page) => planCard(page).getByRole("radio", { name: "5 of 5, Ship it" });

test("a correction that ended well becomes a skill, a lead keeps it, and the next session follows it", async ({
  page,
}) => {
  // Two sessions, two plans and a library page: more than the default half minute on a busy machine.
  test.setTimeout(120_000);
  const t = token();
  const ana = `ana-${t}`;
  const org = `acme-${t}`;
  await signIn(page, "Ana", ana);
  await makeWorkspace(page, `Acme ${t}`);

  // The library starts empty, and says what fills it.
  const rail = page.getByRole("navigation", { name: "Sidebar" });
  await rail.getByRole("link", { name: "Skills" }).click();
  await expect(page).toHaveURL(new RegExp(`#/skills/${org}$`));
  await expect(page).toHaveTitle("Skills · Henosis");
  await expect(page.getByRole("heading", { name: "No skills yet" })).toBeVisible();
  await expect(page.getByText("A skill is drafted here when a session is corrected")).toBeVisible();

  // Session one: the plan is sent back with a note, proposed again, approved, and the work is done.
  await newSession(page, `${org}-main`, `limiter-${t}`, "Rate limiter");
  await steer(page, "Rate limiter for the API");
  await expect(planCard(page)).toContainText("Waiting for ratings", { timeout: 30_000 });
  await planCard(page).getByLabel("A note with your decision (optional)").fill(NOTE);
  await planCard(page).getByRole("button", { name: "Ask to revise" }).click();
  await expect(conversation(page)).toContainText("Revised plan", { timeout: 30_000 });
  await expect(planCard(page)).toContainText("Waiting for ratings");
  await rate5(page).click();
  await expect(conversation(page)).toContainText("Done:", { timeout: 45_000 });

  // The session comes to rest and shows the skill drafted from that span, with what it was drawn from.
  const cards = skillCards(page);
  const card = cards.getByRole("article", { name: "A skill from this session: rate-limiter-api" });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText("Use this for a task like “Rate limiter for the API”.");
  await expect(card).toContainText("Drawn from a plan sent back and then approved · turn 3");
  // Keep, Edit and Dismiss are reached in that order from the keyboard.
  await card.getByRole("button", { name: "Keep rate-limiter-api" }).focus();
  await page.keyboard.press("Tab");
  await expect(card.getByRole("link", { name: "Edit rate-limiter-api" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(card.getByRole("button", { name: "Dismiss rate-limiter-api" })).toBeFocused();
  // Nothing is told to an agent before it is kept: the library lists it as a draft.
  const listed = (await (await page.request.get(`/api/skills/${org}?user=${ana}`)).json()) as {
    skills: { name: string; status: string; origin: { draftedBy: string; sessionId: string } }[];
    settings: { autoKeep: boolean };
  };
  expect(listed.skills.map((s) => [s.name, s.status, s.origin.draftedBy])).toEqual([
    ["rate-limiter-api", "proposed", "assembled"],
  ]);
  expect(listed.settings.autoKeep).toBe(false);

  // Ana is the workspace's admin: she keeps it, and the card says where it is in use now.
  await card.getByRole("button", { name: "Keep rate-limiter-api" }).click();
  await expect(cards).toContainText("rate-limiter-api is in use across the workspace.");
  await expect(card).toHaveCount(0);

  // The Skills page: status, scope, uses and where it came from.
  await page.goto(`/#/skills/${org}`);
  const row = page.getByRole("listitem").filter({ hasText: "rate-limiter-api" });
  await expect(row).toContainText("in use");
  await expect(row).toContainText("Whole workspace");
  await expect(row).toContainText("not used yet");
  await expect(row).toContainText("from the session Rate limiter");
  await expect(page.getByText("1 skill is in use")).toBeVisible();

  // Another project of the workspace: the next session there is told of the skill and follows it.
  const made = await page.request.post(`/api/workspaces/${org}/projects?user=${ana}`, {
    data: { name: "Uploads" },
  });
  expect(made.status()).toBe(201);
  await page.reload();
  await newSession(page, `${org}-uploads`, `uploads-${t}`, "Upload limits");
  await steer(page, "Upload rate limiter with a burst allowance");
  await expect(planCard(page)).toContainText("Waiting for ratings", { timeout: 30_000 });
  // It read the skill before planning, and the plan carries the skill's step.
  const used = conversation(page).getByRole("link", { name: "rate-limiter-api" }).first();
  await expect(conversation(page)).toContainText("Used the skill rate-limiter-api");
  await expect(planCard(page)).toContainText("Plan · 3 steps");
  await expect(planCard(page)).toContainText(`Follow the skill rate-limiter-api: ${NOTE}`);
  await rate5(page).click();
  await expect(conversation(page)).toContainText("Wrote docs/limits.md", { timeout: 45_000 });
  await expect(conversation(page)).toContainText("Followed the skill rate-limiter-api.", {
    timeout: 45_000,
  });

  // It went right the first time, with a 5: the session offers to save the prompt.
  const offer = skillCards(page).getByRole("form", { name: "This prompt worked first time." });
  await expect(offer).toBeVisible({ timeout: 30_000 });
  await expect(offer).toContainText("Upload rate limiter with a burst allowance");
  await expect(offer).toContainText("approved with a rating of 5");
  await expect(offer.getByLabel("A name for it")).toHaveValue(
    "upload-rate-limiter-burst-allowance",
  );
  await offer.getByLabel("A name for it").fill("upload-limiter");
  await offer.getByRole("button", { name: "Save this prompt" }).click();
  await expect(offer).toHaveCount(0);

  // The composer starts from a saved prompt; Escape closes the list and gives focus back.
  const prompts = page.getByRole("button", { name: "Start from a saved prompt" });
  await expect(prompts).toBeVisible({ timeout: 10_000 });
  await prompts.click();
  const list = page.getByRole("region", { name: "Start from a saved prompt" });
  await expect(list.getByLabel("Find a prompt")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(prompts).toBeFocused();
  await prompts.press("Enter");
  await list.getByRole("button", { name: "Start from upload-limiter" }).click();
  await expect(page.getByLabel("Directive", { exact: true })).toHaveValue(
    "Upload rate limiter with a burst allowance",
  );
  await expect(page.getByLabel("Directive", { exact: true })).toBeFocused();

  // The line in the stream opens the skill: read as a document, with the sessions that used it
  // and the session it came from, which opens at that turn.
  await used.click();
  await expect(page).toHaveURL(new RegExp(`#/skills/${org}/rate-limiter-api$`));
  await expect(page.getByRole("heading", { level: 1, name: "rate-limiter-api" })).toBeVisible();
  const body = page.getByRole("region", { name: "What to do" });
  await expect(body.getByRole("heading", { name: "Do this" })).toBeVisible();
  await expect(body.getByRole("listitem").first()).toContainText("Also write docs/limits.md");
  const origin = page.getByRole("region", { name: "Where it came from" });
  await expect(origin).toContainText("Ana sent the plan back");
  await expect(origin).toContainText("assembled from the session's log, without a model");
  const uses = page.getByRole("region", { name: "Sessions that used it" });
  await expect(uses).toContainText(`uploads-${t}, turn 1`);
  await expect(uses).toContainText(`uploads-${t}, turn 2`);
  await expect(origin.getByRole("link", { name: "Open Rate limiter at turn 3" })).toHaveAttribute(
    "href",
    `#/p/${org}-main/s/limiter-${t}?turn=3`,
  );
  // A use at turn 1 of 2 opens that session looking back at turn 1.
  await uses.getByRole("link", { name: `uploads-${t}, turn 1` }).click();
  await expect(page.getByRole("button", { name: "Return to now" }).first()).toBeVisible({
    timeout: 30_000,
  });

  // The editor: a new version, and the one it replaced is kept in the history.
  await page.goto(`/#/skills/${org}/rate-limiter-api`);
  await page.getByRole("link", { name: "Edit", exact: true }).click();
  const field = page.getByRole("textbox", { name: "What to do" });
  await field.fill(`${await field.inputValue()}\n## Check\n- The limits are named in one place.\n`);
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByRole("heading", { name: "Check" })).toBeVisible();
  await page.getByLabel("What changed").fill("Added a check");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const history = page.getByRole("region", { name: "History" });
  await expect(history).toContainText("Version 2 is the one above.");
  await expect(history).toContainText("Version 1, replaced by Ana");
  await expect(history).toContainText("Added a check");

  // The open format: the skill as a SKILL.md, the whole library as a bundle, and a SKILL.md taken in.
  const md = await (
    await page.request.get(`/api/skills/${org}/rate-limiter-api/SKILL.md?user=${ana}`)
  ).text();
  expect(md.startsWith("---\nname: rate-limiter-api\ndescription: ")).toBe(true);
  expect(md).toContain("## Check");
  const bundle = (await (
    await page.request.get(`/api/skills/${org}/export?user=${ana}`)
  ).json()) as {
    format: string;
    skills: { name: string; kind: string; file: string }[];
  };
  expect(bundle.format).toBe("henosis.skills");
  expect(bundle.skills.map((s) => [s.name, s.kind, s.file])).toEqual([
    ["rate-limiter-api", "recipe", "rate-limiter-api/SKILL.md"],
    ["upload-limiter", "prompt", "upload-limiter/SKILL.md"],
  ]);
  await page.goto(`/#/skills/${org}`);
  const importButton = page.getByRole("button", { name: "Import", exact: true });
  await importButton.click();
  const panel = page.getByRole("form", { name: "Import skills" });
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(importButton).toBeFocused();
  await importButton.click();
  await panel
    .getByLabel("Or paste it here")
    .fill(
      "---\nname: Release Notes\ndescription: Use when a release ships.\n---\n\n1. Say what changed.\n",
    );
  await panel.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page.getByText("1 skill imported.")).toBeVisible();
  await expect(page.getByRole("link", { name: "release-notes", exact: true })).toBeVisible();

  // Retired, it is told to nobody; restored, it is back in use.
  await page.getByRole("link", { name: "release-notes", exact: true }).click();
  await page.getByRole("button", { name: "Retire" }).click();
  await expect(page.getByRole("button", { name: "Restore" })).toBeVisible();
  await page.goto(`/#/skills/${org}`);
  await page.getByRole("button", { name: /^Retired/ }).click();
  await page.getByRole("button", { name: "Restore release-notes" }).click();
  await expect(page.getByText("Nothing was retired.")).toBeVisible();
  // The saved prompt is in the library too, under its own heading.
  await page.getByRole("button", { name: /^Prompts/ }).click();
  await expect(page.getByRole("link", { name: "upload-limiter", exact: true })).toBeVisible();
});

test("skills are the workspace's own: an outsider sees none, a member proposes, an admin chooses how drafts are kept", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `ana-${t}`;
  const bo = `bo-${t}`;
  const cy = `cy-${t}`;
  const org = `acme-${t}`;
  await signIn(page, "Ana", ana);
  await makeWorkspace(page, `Acme ${t}`);

  // Ana writes a skill by hand: an admin's is in use at once.
  await page.goto(`/#/skills/${org}?new=1`);
  await expect(page.getByLabel("Name", { exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Save and use" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "A skill needs a name, a description and a body.",
  );
  await page.getByLabel("Name", { exact: true }).fill("Changelog Entry");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("changelog-entry");
  await page.getByLabel("When to use it").fill("Use when a release needs a changelog entry.");
  await page.getByRole("textbox", { name: "What to do" }).fill("1. Write `CHANGELOG.md`.");
  await page.getByRole("button", { name: "Save and use" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "changelog-entry" })).toBeVisible();
  await expect(page.getByText("in use", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Where it came from" })).toContainText(
    "Written by Ana",
  );

  // Bo has a workspace of his own. Acme's library is, for him, a workspace he is not in.
  const outsider = await browser.newPage();
  await signIn(outsider, "Bo", bo);
  await makeWorkspace(outsider, `Beta ${t}`);
  await outsider.goto(`/#/skills/${org}`);
  await expect(outsider.getByRole("heading", { name: "Not in your workspaces" })).toBeVisible();
  await expect(outsider.locator("body")).not.toContainText("changelog-entry");
  for (const path of [
    `/api/skills/${org}`,
    `/api/skills/${org}/changelog-entry`,
    `/api/skills/${org}/export`,
  ]) {
    const got = await outsider.request.get(`${path}?user=${bo}`);
    expect([path, got.status()]).toEqual([path, 404]);
    expect(await got.text()).not.toContain("changelog");
  }
  const write = await outsider.request.post(`/api/skills/${org}?user=${bo}`, {
    data: { name: "mine", description: "d", body: "b" },
  });
  expect(write.status()).toBe(404);
  // His own library is empty: nothing of Acme's is in it.
  await outsider.goto("/#/skills");
  await expect(outsider.getByRole("heading", { name: "No skills yet" })).toBeVisible();
  await outsider.close();

  // Cy joins Acme as a member: she reads the library and proposes; a lead or an admin keeps.
  const invite = await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
    data: { role: "member" },
  });
  const { token: inviteToken } = (await invite.json()) as { token: string };
  const member = await browser.newPage();
  await signIn(member, "Cy", cy);
  expect(
    (
      await member.request.post(`/api/invites/${inviteToken}/accept?user=${cy}&name=Cy`, {
        data: {},
      })
    ).status(),
  ).toBe(200);
  await member.reload();
  await member.goto(`/#/skills/${org}`);
  await expect(member.getByRole("link", { name: "changelog-entry", exact: true })).toBeVisible();
  // The setting is an admin's: a member sees it and cannot change it.
  await expect(member.getByLabel("Keep drafts automatically")).toBeDisabled();
  await expect(member.getByText("An admin of the workspace chooses this.")).toBeVisible();
  await member.getByRole("link", { name: "Write a skill" }).click();
  await member.getByLabel("Name", { exact: true }).fill("standup notes");
  await member.getByLabel("When to use it").fill("Use when the standup notes are asked for.");
  await member.getByRole("textbox", { name: "What to do" }).fill("1. Three lines per person.");
  await member.getByRole("button", { name: "Propose" }).click();
  await expect(member.getByText("proposed", { exact: true })).toBeVisible();
  await expect(member.getByText("A lead or an admin keeps it.", { exact: true })).toBeVisible();
  await expect(member.getByRole("button", { name: "Keep" })).toHaveCount(0);
  await expect(member.getByRole("link", { name: "Edit", exact: true })).toHaveCount(0);
  // The editor's address, typed in, says who can.
  await member.goto(`/#/skills/${org}/standup-notes?edit=1`);
  await expect(member.getByRole("alert")).toContainText(
    "Only a lead or an admin of the workspace edits a skill.",
  );
  await member.close();

  // Ana sees the proposal first on the page, keeps it, and turns on keeping drafts automatically.
  await page.goto(`/#/skills/${org}`);
  const drafts = page.getByRole("region", { name: "Drafts waiting for a lead" });
  await expect(drafts).toContainText("standup-notes");
  await expect(drafts).toContainText("written by Cy");
  await drafts.getByRole("button", { name: "Keep standup-notes" }).click();
  await expect(drafts).toHaveCount(0);
  await expect(page.getByText("2 skills are in use")).toBeVisible();
  const auto = page.getByLabel("Keep drafts automatically");
  await expect(auto).not.toBeChecked();
  await auto.check();
  await expect(page.getByText("Drafts are kept automatically now.")).toBeVisible();
  await expect(auto).toBeChecked();

  // With that on, a draft from a session is in use without the click, and the session says so.
  await newSession(page, `${org}-main`, `digest-${t}`, "Digest");
  await steer(page, "Weekly digest of open invoices");
  await expect(planCard(page)).toContainText("Waiting for ratings", { timeout: 30_000 });
  await planCard(page)
    .getByLabel("A note with your decision (optional)")
    .fill("Group them by customer");
  await planCard(page).getByRole("button", { name: "Ask to revise" }).click();
  await expect(conversation(page)).toContainText("Revised plan", { timeout: 30_000 });
  await rate5(page).click();
  await expect(conversation(page)).toContainText("Done:", { timeout: 45_000 });
  await expect(skillCards(page)).toContainText(
    "weekly-digest-open-invoice is in use across the workspace.",
    {
      timeout: 30_000,
    },
  );
  await expect(skillCards(page).getByRole("button", { name: /^Keep / })).toHaveCount(0);
});
