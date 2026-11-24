import { expect, type Page, test } from "@playwright/test";

/**
 * The session view's own manners, beyond the flows: what a step that did not happen is called,
 * the chip that brings a waiting gate back, the plan's tallies and its spend against the chip's,
 * paper that masks only secrets, the drawers under a keyboard, a refusal that goes away, the
 * baton taken back from a driver who left, and the clock a dropped socket prints.
 * The two flows that run the agent have a project each (test/fixtures/orgs.json: path claims are
 * per project); the rest never steer, so they share `e2e-session` with it.
 */
test.describe.configure({ timeout: 45_000 });

const token = () => Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4);

async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

async function enter(page: Page, name: string, userId: string, project: string, session: string) {
  await signIn(page, name, userId);
  await page.goto(`/#/p/${project}/s/${session}`);
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
}

const conversation = (page: Page) => page.getByLabel("Conversation");
const drawer = (page: Page, name: string) => page.getByRole("complementary", { name });
const approve = (page: Page) => page.getByRole("button", { name: /^Approve( with \d)?$/ });
const baton = (page: Page) => page.getByRole("group", { name: "The baton" });

async function steer(page: Page, text: string) {
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(conversation(page)).toContainText(text);
}

/** "14:02" on the page's own clock, this minute and the one before (a test may straddle one). */
async function clockNow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const hhmm = (d: Date) =>
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return [hhmm(new Date()), hhmm(new Date(Date.now() - 60_000))];
  });
}

test("the chip brings a gate back from anywhere in the log; a denied deploy never reads as done", async ({
  browser,
}) => {
  const t = token();
  const session = `gate-${t}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-session", session);
  const bo = await browser.newPage();
  await enter(bo, "Bo", "bo", "e2e-session", session);

  await steer(ana, `Build a doubler ${t} and deploy it`);
  await expect(conversation(ana)).toContainText("The agent wants to run", { timeout: 15_000 });
  await approve(ana).click();
  // The decided ask sets its command in mono and never prints the backticks that mark it.
  const decided = conversation(ana).locator(".divider.decided").first();
  await expect(decided).toContainText("Approved: run node --test", { timeout: 15_000 });
  await expect(decided.locator("code")).toContainText("node --test");
  await expect(decided).not.toContainText("`");

  // The release gate waits. Rows pile up after it until it is out of the stream's window.
  const gate = bo.getByRole("region", { name: "Approval" });
  await expect(gate).toContainText("deploy to production", { timeout: 15_000 });
  await ana.getByLabel("Send to").getByText("Team").click();
  const say = ana.getByPlaceholder("Say something to the people in this session");
  for (let i = 1; i <= 30; i++) {
    await say.fill(`Note ${i} of 30 while the gate waits`);
    await say.press("Enter");
  }
  await expect(conversation(bo)).toContainText("Note 30 of 30 while the gate waits");
  await expect(gate).toHaveCount(0);

  // The chip scrolls to the gate, not to the bottom, and the keyboard lands on it.
  const chip = bo.getByRole("button", { name: "1 waits for you" });
  await chip.focus();
  await bo.keyboard.press("Enter");
  await expect(gate).toBeInViewport();
  await expect(gate).toBeFocused();
  await expect(chip).toHaveCount(0);

  // Bo denies. The step row says what was asked and why it did not happen.
  await gate.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(conversation(bo)).toContainText("Denied: deploy to production");
  const step = bo.locator(".step.fail", { hasText: "production" });
  await expect(step).toContainText("Deploy to production");
  await expect(step.locator(".result")).toHaveText("denied");
  await expect(conversation(bo)).not.toContainText("Deployed to production");
});

test("plan first: a second rating never reads '2 of 1', the steps never outspend the chip, paper masks no estimate", async ({
  browser,
}) => {
  const t = token();
  const session = `plan-${t}`;
  const ana = await browser.newPage();
  await signIn(ana, "Ana", "ana");
  await ana.goto("/#/p/e2e-session-plan");
  const agents = ana.getByRole("region", { name: "Agents" });
  await agents.getByRole("button", { name: "New session" }).click();
  await ana.getByLabel("Token budget").fill("20000");
  await ana.getByLabel("Title", { exact: true }).fill(`Plan ${t}`);
  await ana.getByLabel("Session id", { exact: true }).fill(session);
  await agents.getByRole("button", { name: "Open", exact: true }).click();
  await expect(ana.getByLabel("Directive", { exact: true })).toBeVisible();
  const bo = await browser.newPage();
  await enter(bo, "Bo", "bo", "e2e-session-plan", session);

  await steer(ana, `Build a billing page ${t}`);
  const plan = ana.getByRole("region", { name: "Plan" }).last();
  await expect(plan).toContainText("Waiting for ratings", { timeout: 15_000 });
  // The line that says so is a row of the composer card, on the card's own ground.
  const composer = ana.getByRole("form", { name: "Steer the agent" });
  const waits = composer.getByRole("status").filter({ hasText: "The plan waits for ratings" });
  await expect(waits).toBeVisible();

  // Bo's 2 is under the bar of 3; Ana's 5 lifts the average. Two ratings on a bar of one.
  const boPlan = bo.getByRole("region", { name: "Plan" }).last();
  await boPlan.getByRole("radio", { name: "2 of 5, Risky" }).click();
  await expect(plan).toContainText("1 of 1 ratings · 2 average · waiting · needs 1 at 3+");
  await plan.getByRole("radio", { name: "5 of 5, Ship it" }).click();
  await expect(plan).toContainText("2 ratings · 3.5 average · approved");
  await expect(plan).not.toContainText("2 of 1");
  await expect(plan.getByRole("radiogroup", { name: "Rate the plan" })).toHaveAccessibleDescription(
    "2 ratings are in at 3.5 on average. The bar is 3.",
  );
  await expect(waits).toHaveCount(0);

  await expect(approve(ana)).toBeVisible({ timeout: 15_000 });
  await approve(ana).click();
  await expect(conversation(ana)).toContainText("Done:", { timeout: 15_000 });
  await expect(plan).toContainText("used by the steps");

  // One measure of spend: what the steps used is part of what the chip counts, never more.
  const figure = (s: string | null, re: RegExp) =>
    Number((s?.match(re)?.[1] ?? "").replace(/,/g, ""));
  const steps = figure(await plan.textContent(), /([\d,]+) tokens used by the steps/);
  const chip = ana.getByLabel(/^Tokens: /);
  const session_ = figure(await chip.getAttribute("aria-label"), /^Tokens: ([\d,]+) used/);
  expect(steps).toBeGreaterThan(0);
  expect(steps).toBeLessThanOrEqual(session_);

  // The breakdown: pinned, it says what a click does now; Escape puts it away, focus stays.
  await chip.click();
  const breakdown = ana.getByRole("dialog", { name: "Token breakdown" });
  await expect(breakdown).toContainText("click unpins it");
  await ana.keyboard.press("Escape");
  await expect(breakdown).toBeHidden();
  await expect(chip).toBeFocused();

  // Paper: a plan's estimates are figures, not secrets, so nothing is said to be masked.
  await ana.getByRole("button", { name: "Share", exact: true }).click();
  await ana.getByRole("button", { name: "Export or print…" }).click();
  const sheet = drawer(ana, "Export");
  await expect(sheet).toContainText("Tool steps, folded");
  await expect(sheet).not.toContainText("masked");
  const paper = ana.getByRole("article", { name: "Session export" });
  await expect(paper).toContainText("Proposed a plan");
  await expect(paper).toContainText("0 masked");
  await expect(paper).not.toContainText(/[1-9]\d* masked/);
});

test("drawers take focus, close on Escape and give focus back; on a phone they are modal", async ({
  page,
}) => {
  const session = `drawers-${token()}`;
  await enter(page, "Ana", "ana", "e2e-session", session);

  for (const name of ["Team", "Details"]) {
    const trigger = page.getByRole("button", { name, exact: true });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(drawer(page, name)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer(page, name)).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }

  // Share: Escape closes it from inside a field, and the close button gives focus back too.
  const share = page.getByRole("button", { name: "Share", exact: true });
  await share.focus();
  await page.keyboard.press("Enter");
  await expect(drawer(page, "Share")).toBeFocused();
  await drawer(page, "Share").getByLabel("Who to invite").fill("Cy");
  await page.keyboard.press("Escape");
  await expect(drawer(page, "Share")).toHaveCount(0);
  await expect(share).toBeFocused();
  await page.keyboard.press("Enter");
  await drawer(page, "Share").getByRole("button", { name: "Close share" }).click();
  await expect(share).toBeFocused();

  // The invite reads as a sentence, and the agent's command never carries a made-up name.
  await share.click();
  const invite = drawer(page, "Share").getByRole("region", { name: "Invite" });
  await expect(invite).toContainText(
    "Someone not on the project yet is added on the project page under Invite.",
  );
  await expect(invite.getByRole("link", { name: "project page" })).toHaveAttribute(
    "href",
    "#/p/e2e-session",
  );
  await expect(invite.locator("pre")).toContainText(`henosis join ${session} --as "<agent name>"`);
  await invite.getByLabel("Who to invite").fill("Cy");
  await expect(invite).toContainText("Cy, Ana invites you to the circle.");
  await expect(invite.locator("pre")).toContainText('--as "<agent name>"');
  await invite.getByLabel("The agent's name").fill("Cy's agent");
  await expect(invite.locator("pre")).toContainText(`--as "Cy's agent"`);
  await page.keyboard.press("Escape");

  // On a phone the same drawer is a bottom sheet: a modal dialog over a page that is inert.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Details" }).click();
  const sheet = page.getByRole("dialog", { name: "Details" });
  await expect(sheet).toBeFocused();
  await expect(sheet).toHaveAttribute("aria-modal", "true");
  await expect(page.locator(".scroll")).toHaveAttribute("inert", "");
  await expect(page.locator(".topbar")).toHaveAttribute("inert", "");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(page.locator(".scroll")).not.toHaveAttribute("inert", "");
  await expect(page.getByLabel("Directive", { exact: true })).toBeEditable();
});

test("a refusal sits by the field that caused it, and the server's goes when the next act lands", async ({
  browser,
}) => {
  const session = `refusal-${token()}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-session", session);
  await ana.getByRole("button", { name: "Details", exact: true }).click();
  const details = drawer(ana, "Details");

  // A name the kernel would refuse is said under the field and stays typed; nothing is sent.
  const field = details.getByLabel("New branch name");
  await field.fill("Bad Name!");
  await details.getByRole("button", { name: "Fork", exact: true }).click();
  await expect(details.getByRole("alert")).toHaveText(
    "A branch name starts with a lowercase letter or a digit, then lowercase letters, digits and . _ / - only.",
  );
  await expect(field).toHaveValue("Bad Name!");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await field.fill("try/idea");
  await expect(details.getByRole("alert")).toHaveCount(0);
  await details.getByRole("button", { name: "Fork", exact: true }).click();
  await expect(conversation(ana)).toContainText("Branch try/idea forked from main");
  await expect(field).toHaveValue("");
  // One checkpoint is one checkpoint, and an idle session is not called running.
  await expect(details).toContainText("0 files · 1 checkpoint");
  await expect(details).not.toContainText("1 checkpoints");
  await expect(details.getByRole("region", { name: "Intent" })).toContainText("idle · turn 0");

  // Bo may not unite. The server's refusal is a sentence, in the drawer, until his next act.
  const bo = await browser.newPage();
  await enter(bo, "Bo", "bo", "e2e-session", session);
  await bo.getByRole("button", { name: "Details", exact: true }).click();
  const his = drawer(bo, "Details");
  await his.getByRole("button", { name: "More for try/idea" }).click();
  await his.getByRole("button", { name: "Unite into main" }).click();
  const refusal = his.locator("p.danger", { hasText: "Uniting needs the driver or an owner." });
  await expect(refusal).toBeVisible();
  await his.getByRole("button", { name: "Team", exact: true }).click();
  await drawer(bo, "Team").getByLabel("Say to the team").fill("Ana, can you unite it?");
  await drawer(bo, "Team").getByRole("button", { name: "Send to the team" }).click();
  await expect(conversation(bo)).toContainText("Ana, can you unite it?");
  await expect(bo.locator("p.danger")).toHaveCount(0);
  // The compare view does not inherit it either, and names the act the way its button does.
  await drawer(bo, "Team").getByRole("button", { name: "Details", exact: true }).click();
  await his.getByRole("button", { name: "More for try/idea" }).click();
  await his.getByRole("button", { name: "Compare", exact: true }).click();
  const compare = bo.getByRole("region", { name: "Compare main with try/idea" });
  await expect(compare).toContainText("Files that differ");
  await expect(compare).toContainText("Uniting needs the driver or an owner.");
  await expect(compare.locator("p.danger")).toHaveCount(0);
});

test("an owner takes the baton back from a driver who left", async ({ browser }) => {
  const session = `baton-${token()}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-session", session);
  const bo = await browser.newPage();
  await enter(bo, "Bo", "bo", "e2e-session", session);
  await baton(ana).getByRole("button", { name: "Hand off to Bo" }).click();
  await baton(bo).getByRole("button", { name: "Take the baton" }).click();
  await expect(baton(ana)).toContainText("Bo has the baton");

  // Bo leaves. The lane stays open for Ana: the baton is with someone who is gone.
  await bo.close();
  await expect(conversation(ana)).toContainText("Bo left");
  await expect(baton(ana)).toBeVisible();
  await expect(baton(ana)).toContainText("Bo has the baton");
  // The Team face offers the same act, where `h` lands.
  await ana.keyboard.press("h");
  const team = drawer(ana, "Team");
  await expect(team.locator(".person", { hasText: "Bo" })).toContainText("away");
  await expect(team.getByRole("button", { name: "Take back the baton" })).toBeFocused();
  await ana.keyboard.press("Escape");

  await baton(ana).getByRole("button", { name: "Take back the baton" }).click();
  await expect(conversation(ana)).toContainText("Ana has the baton");
  await expect(baton(ana).getByRole("button", { name: "Take back the baton" })).toHaveCount(0);
  await ana.getByRole("button", { name: "Team", exact: true }).click();
  await expect(team.locator(".person", { hasText: "you" })).toContainText("driving");
});

test("a dropped socket says the wall-clock time the stream is as of, never the log's counter", async ({
  context,
  page,
}) => {
  const session = `clock-${token()}`;
  // The page's sockets pass through here, so the test can drop them and keep the server away.
  let down = false;
  const open: { close: () => Promise<void> }[] = [];
  await context.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    if (down) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    open.push(ws);
  });
  await enter(page, "Ana", "ana", "e2e-session", session);
  await page.getByLabel("Send to").getByText("Team").click();
  await page.getByPlaceholder("Say something to the people in this session").fill("Still here");
  await page.getByPlaceholder("Say something to the people in this session").press("Enter");
  await expect(conversation(page)).toContainText("Still here");

  down = true;
  for (const ws of open) await ws.close();
  const line = page.getByText(/^Reconnecting · .*the stream is as of \d\d:\d\d/);
  await expect(line).toBeVisible({ timeout: 15_000 });
  const now = await clockNow(page);
  const asOf = (await line.textContent())?.match(/as of (\d\d:\d\d)/)?.[1] ?? "";
  expect(now).toContain(asOf);
  // The stamp beside the presence stack is the same clock.
  await expect(page.locator(".asof")).toHaveText(`as of ${asOf}`);

  // The same session in a new tab while the server is away: what this browser last saw, and when.
  const tab = await context.newPage();
  await tab.goto(`/#/p/e2e-session/s/${session}`);
  const gone = tab.getByRole("region", { name: "Henosis cannot reach its server right now." });
  await expect(gone).toContainText(/What it last saw · \d\d:\d\d/, { timeout: 20_000 });
  const saw = (await gone.textContent())?.match(/What it last saw · (\d\d:\d\d)/)?.[1] ?? "";
  expect([...now, ...(await clockNow(tab))]).toContain(saw);
  await expect(gone).toContainText("Idle, turn 0.");
});
