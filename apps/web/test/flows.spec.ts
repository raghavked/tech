import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Flows beyond the smoke: project direction, peer contention, fork and fold, memory, inbox.
 * Each flow runs in its own project (see test/fixtures/orgs.json) because path claims are per
 * project and are held while their session is at work (they are let go when it comes to rest
 * or says nothing for an hour): two sessions writing PLAN.md in one project at the same time
 * would refuse each other.
 * Locators use roles and labels only, and every test stays under thirty seconds against the
 * scripted model.
 */
test.describe.configure({ timeout: 30_000 });

/** A short lowercase token so goals, memory keys and sessions never collide across runs. */
const token = () => Date.now().toString(36).slice(-4);

/** Pick an identity on the home page. */
async function signIn(page: Page, name: string, userId: string) {
  await page.goto("/");
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(`Signed in as ${name}`)).toBeVisible();
}

/** Sign in, then open `session` in `project` by its route and wait until joined. */
async function enter(page: Page, name: string, userId: string, project: string, session: string) {
  await signIn(page, name, userId);
  await page.goto(`/#/p/${project}/s/${session}`);
  await expect(page).toHaveURL(new RegExp(`#/p/${project}/s/${session}$`));
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
}

const conversation = (page: Page) => page.getByLabel("Conversation");
const details = (page: Page) => page.getByRole("complementary", { name: "Details" });

async function openDetails(page: Page) {
  if ((await details(page).count()) === 0)
    await page.getByRole("button", { name: "Details", exact: true }).click();
  await expect(details(page)).toBeVisible();
}

/** Send a directive from the composer, optionally on a named scope, and see it echoed. */
async function steer(page: Page, text: string, scope?: string) {
  if (scope) {
    const more = page.getByRole("button", { name: "Mode and scope" });
    if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
    await page.getByLabel("Scope", { exact: true }).fill(scope);
  }
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(conversation(page)).toContainText(text);
}

/** Every uncaught exception and console error a page reports, oldest first. */
function pageErrors(page: Page): string[] {
  const out: string[] = [];
  page.on("pageerror", (e) => out.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") out.push(`console: ${m.text()}`);
  });
  return out;
}

/**
 * Run an assertion; when it fails, say what the page was doing: its route, the exceptions it
 * reported, and the words in its main column (an error boundary's "Something went wrong" row,
 * a loading shell, a sign-in form) so a stream that is "not found" names what replaced it.
 */
async function withPageState(page: Page, errors: string[], check: () => Promise<void>) {
  try {
    await check();
  } catch (err) {
    const main = await page
      .locator(".main")
      .first()
      .innerText({ timeout: 2_000 })
      .catch(() => "(no .main column)");
    const detail = [
      `route: ${page.url()}`,
      `page errors: ${errors.length ? errors.join("\n  ") : "none"}`,
      `main column: ${main.replace(/\s+/g, " ").trim().slice(0, 600)}`,
    ].join("\n");
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${detail}`);
  }
}

/**
 * Press Escape until `layer` is gone. Escape closes one thing at a time, nearest first, and a
 * decision toast in the corner (another flow's approval reaching this person) is nearer than a
 * menu, an inline question or a drawer, so the first press may go to it.
 */
async function escapeFrom(page: Page, layer: Locator) {
  await expect
    .poll(
      async () => {
        await page.keyboard.press("Escape");
        return await layer.count();
      },
      { timeout: 10_000, intervals: [200] },
    )
    .toBe(0);
}

// Under a release gate the primary reads "Approve with N" (N the rating it sends).
const approve = (page: Page) => page.getByRole("button", { name: /^Approve( with \d)?$/ });
const planCard = (page: Page) => page.getByRole("region", { name: "Plan" }).last();

test("a lead's project direction reaches a session and leaves when withdrawn", async ({
  browser,
}) => {
  const session = `e2e-dir-${token()}`;
  const text = `Keep every function pure ${token()}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-direction", session);

  // Lee is a team lead in users.json; the project page is where direction is set.
  const lee = await browser.newPage();
  await signIn(lee, "Lee", "lee");
  await lee.goto("/#/p/e2e-direction");
  await expect(lee.getByRole("heading", { level: 1 })).toContainText("Direction");
  await lee.getByLabel("Project direction").fill(text);
  await lee.getByRole("button", { name: "Set direction" }).click();
  await expect(lee.getByRole("button", { name: `Withdraw: ${text}` })).toBeVisible();

  // The session sees the direction arrive as a quiet notice and as a standing constraint.
  await expect(conversation(ana)).toContainText(`set a project direction: ${text}`);
  await openDetails(ana);
  const intent = details(ana).getByRole("region", { name: "Intent" });
  await expect(intent).toContainText(text);
  await expect(intent).toContainText("project");

  // Withdrawing it on the project page withdraws it from the session too.
  await lee.getByRole("button", { name: `Withdraw: ${text}` }).click();
  await expect(lee.getByRole("button", { name: `Withdraw: ${text}` })).toHaveCount(0);
  await expect(intent).not.toContainText(text);
});

test("two peers steer one scope at once; the owner picks a direction", async ({ browser }) => {
  const session = `e2e-ctn-${token()}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-contention", session);
  const bo = await browser.newPage();
  await enter(bo, "Bo", "bo", "e2e-contention", session);
  const cy = await browser.newPage();
  await enter(cy, "Cy", "cy", "e2e-contention", session);
  await expect(conversation(ana)).toContainText("Cy joins the circle");

  // Two contributors disagree on `api` before the agent acts: a contention, not an override.
  await steer(bo, "Use REST", "api");
  await steer(cy, "Use GraphQL", "api");
  await expect(conversation(ana)).toContainText("Two directions for api");
  await expect(conversation(ana)).toContainText("until you pick one");
  await expect(conversation(bo)).toContainText("Ana picks one");
  await expect(bo.getByRole("button", { name: "Withdraw: Use REST" })).toBeVisible();
  await expect(bo.getByRole("button", { name: "Pick: Use REST" })).toHaveCount(0);

  // The owner picks; everyone sees the pick and the scope settles on the winner.
  await ana.getByRole("button", { name: "Pick: Use REST" }).click();
  await expect(conversation(bo)).toContainText("Ana picked a direction");
  await expect(conversation(bo)).not.toContainText("Two directions for api");
  await openDetails(cy);
  const intent = details(cy).getByRole("region", { name: "Intent" });
  await expect(intent).toContainText("Use REST");
  await expect(intent).not.toContainText("Use GraphQL");
});

test("fork, steer the branches apart, fold back with a conflict", async ({ page }) => {
  const session = `e2e-fork-${token()}`;
  await enter(page, "Ana", "ana", "e2e-fork", session);

  // One finished turn on main so the fork has a workspace to diverge from.
  await steer(page, `Build a greeter ${token()}`);
  await expect(approve(page)).toBeVisible({ timeout: 15_000 });
  await approve(page).click();
  await expect(conversation(page)).toContainText("Done:", { timeout: 15_000 });

  await openDetails(page);
  const branches = details(page).getByRole("region", { name: "Branches" });
  await branches.getByLabel("New branch name").fill("try/idea");
  await branches.getByRole("button", { name: "Fork" }).click();
  await expect(conversation(page)).toContainText("Branch try/idea forked from main");

  // On the branch the agent rewrites the plan one way...
  await branches.getByRole("button", { name: "Switch" }).click();
  await expect(branches).toContainText("try/idea · here");
  await steer(page, "Use arrow functions", "style");
  await expect(approve(page)).toBeVisible({ timeout: 15_000 });

  // ...and on main another way.
  await branches.getByRole("button", { name: "Switch" }).click();
  await expect(branches).toContainText("main · here");
  await steer(page, "Use classes", "style");
  await expect(approve(page)).toBeVisible({ timeout: 15_000 });

  // Folding the branch into main is a three-way merge: both sides changed PLAN.md.
  await branches.getByRole("button", { name: "More for try/idea" }).click();
  await branches.getByRole("button", { name: "Unite into main" }).click();
  await expect(conversation(page)).toContainText("United try/idea into main");
  await expect(conversation(page)).toContainText(/\d+ conflicts?/);
  await expect(branches).toContainText("conflict");
  // The file list is folded by default; the files line opens it.
  await branches.getByRole("button", { name: /files/ }).click();
  await expect(branches).toContainText("PLAN.md · conflict");
});

test("the memory panel shows an entry attributed to the engineer", async ({ page }) => {
  const session = `e2e-mem-${token()}`;
  const t = token();
  const key = `module.build_a_widget_${t}`;
  await enter(page, "Ana", "ana", "e2e-memory", session);

  // The scripted agent remembers where the module lives as it writes the tests.
  await steer(page, `Build a widget ${t}`);
  await expect(conversation(page)).toContainText(`Remembered ${key}`, { timeout: 15_000 });

  // The session's memory panel (folded by default in Details) lists it with Ana's name and the
  // session it came from.
  await openDetails(page);
  const memory = details(page).getByRole("region", { name: "Memory" });
  await memory.getByRole("button", { name: /Memory/ }).click();
  await expect(memory).toContainText(key);
  await expect(memory).toContainText("Ana");
  await expect(memory).toContainText(`session ${session}`);

  // The project page carries the same attribution line.
  await page.goto("/#/p/e2e-memory");
  const team = page.getByRole("region", { name: "Team memory" });
  await expect(team).toContainText(key, { timeout: 15_000 });
  await expect(team).toContainText(`Ana · ${session}`);

  // The memory browser: its own j and k stay on the page (the shell's next and previous session
  // do not fire under them), and every entry can be opened and retracted with a pointer.
  await page.goto("/#/memory/default?team=default&project=e2e-memory");
  const entries = page.getByRole("region", { name: "Entries" });
  const retract = entries.getByRole("button", { name: `Retract ${key}` });
  await expect(retract).toBeVisible({ timeout: 15_000 });
  await expect(entries.getByRole("link", { name: session, exact: true })).toHaveAttribute(
    "href",
    `#/p/e2e-memory/s/${session}`,
  );
  await page.keyboard.press("j");
  await page.keyboard.press("k");
  await expect(page).toHaveURL(/#\/memory\/default\?team=default&project=e2e-memory$/);
  await retract.click();
  await expect(entries.getByLabel("Why retract it?")).toBeVisible();
  await entries.getByRole("button", { name: "Cancel" }).click();
  await expect(entries.getByLabel("Why retract it?")).toHaveCount(0);
  await expect(page).toHaveURL(/#\/memory\/default\?team=default&project=e2e-memory$/);

  // Search names the entry's author as the memory browser does: the agent, not its owner, so
  // "Said by" keeps Ana and Ana's agent apart. The bar draws its own clear, not the browser's.
  await page.goto(`/#/search?q=build_a_widget_${t}`);
  const hit = page.getByRole("link", { name: /added by/ }).filter({ hasText: key });
  await expect(hit).toContainText(`added by Ana's agent · session ${session}`, {
    timeout: 15_000,
  });
  await expect(
    page.getByRole("complementary").getByRole("button", { name: /^Ana's agent/ }),
  ).toBeVisible();
  // The browser's own cross would sit at the field's right end and clear it on a click there:
  // the click lands on plain field, the words stay, and the page's own Clear is the one cross.
  const field = page.getByRole("searchbox", { name: "Search", exact: true });
  const box = await field.boundingBox();
  await field.click({ position: { x: (box?.width ?? 0) - 10, y: (box?.height ?? 0) / 2 } });
  await expect(field).toHaveValue(`build_a_widget_${t}`);
  await page.getByRole("button", { name: "Clear" }).click();
  await expect(field).toHaveValue("");
});

test("moving from one project to another is quiet, and an unknown project says so", async ({
  page,
}) => {
  await signIn(page, "Lee", "lee");
  await page.goto("/#/p/e2e-contention");
  await expect(page.getByRole("heading", { name: "Contention", exact: true })).toBeVisible();
  // the lede is drawn from the project's own state: the socket is up
  await expect(page.getByText(/\d+ agents? on \d+ tasks?\./)).toBeVisible({ timeout: 15_000 });

  // Another project is another page with a socket of its own: the old one closing is a goodbye,
  // never a "Connection lost". Every toast drawn from here on is kept, so one that came and
  // went is still caught.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { toastsSeen: string[] }).toastsSeen = seen;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[role="status"]'))
        if (el.textContent) seen.push(el.textContent);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await page.goto("/#/p/e2e-fork");
  await expect(page.getByRole("heading", { name: "Fork and fold", exact: true })).toBeVisible();
  await expect(page.getByText(/\d+ agents? on \d+ tasks?\./)).toBeVisible({ timeout: 15_000 });
  await page.goto("/#/p/e2e-direction");
  await expect(page.getByRole("heading", { name: "Direction", exact: true })).toBeVisible();
  await expect(page.getByText(/\d+ agents? on \d+ tasks?\./)).toBeVisible({ timeout: 15_000 });
  const toasts = await page.evaluate(() =>
    (window as unknown as { toastsSeen: string[] }).toastsSeen.join(" | "),
  );
  expect(toasts).not.toContain("Connection lost");

  // A project the server does not know: one sentence and a way back, no board to start
  // sessions on and none of the socket's own words.
  await page.goto(`/#/p/nope-${token()}`);
  await expect(page.getByRole("heading", { name: "There is no project here." })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("link", { name: "Back to Home" })).toHaveAttribute("href", "#/");
  await expect(page.getByRole("region", { name: "Agents" })).toHaveCount(0);
  await expect(page.getByText("subscribe to a project first")).toHaveCount(0);
  await expect(page.getByText(/unknown project/)).toHaveCount(0);
});

test("plan first: the agent proposes, Ana rates it, the plan is approved and the agent proceeds", async ({
  page,
}) => {
  const t = token();
  const session = `e2e-plan-${t}`;
  await signIn(page, "Ana", "ana");

  // A new session from the project page: plan first is on by default.
  await page.goto("/#/p/e2e-plan");
  const agents = page.getByRole("region", { name: "Agents" });
  await agents.getByRole("button", { name: "New session" }).click();
  await expect(page.getByLabel("Plan first")).toBeChecked();
  await page.getByLabel("Token budget").fill("20000");
  await page.getByLabel("Title", { exact: true }).fill(`Plan ${t}`);
  await page.getByLabel("Session id", { exact: true }).fill(session);
  // The form's own Open: a decision toast about another session carries an Open icon too.
  await agents.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/p/e2e-plan/s/${session}`));
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();

  // The goal brings a plan, not work: the card, the pill and the quiet line under the composer.
  await steer(page, `Build a widget ${t}`);
  const plan = planCard(page);
  await expect(plan).toBeVisible({ timeout: 15_000 });
  await expect(plan).toContainText("Plan · 2 steps");
  await expect(plan).toContainText("Waiting for ratings");
  await expect(plan).toContainText(`Write src/build_a_widget_${t}.mjs`);
  await expect(plan).toContainText("budget 20,000 tokens");
  await expect(page.getByText("The plan waits for ratings")).toBeVisible();
  await expect(page.getByText("Planning", { exact: true })).toBeVisible();
  await expect(conversation(page)).not.toContainText("Wrote src/");

  // Ana rates it 5: one rating at 3 or above is the default bar, so the plan is approved.
  await plan.getByRole("radio", { name: "5 of 5, Ship it" }).click();
  await expect(plan).toContainText("1 of 1 ratings · 5 average · approved");
  // The plan's rating is the same dial, compact: one radiogroup, locked at her 5 once approved.
  const rated = plan.getByRole("radiogroup", { name: "Rate the plan" });
  await expect(rated.getByRole("radio", { name: "5 of 5, Ship it" })).toBeChecked();
  await expect(rated.getByRole("radio", { name: "5 of 5, Ship it" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(plan).toContainText("Ana rated it 5");
  await expect(page.getByText("The plan waits for ratings")).toHaveCount(0);

  // The agent proceeds through its steps and asks for the test run as usual.
  await expect(conversation(page)).toContainText(`Wrote src/build_a_widget_${t}.mjs`, {
    timeout: 15_000,
  });
  await expect(approve(page)).toBeVisible({ timeout: 15_000 });
  await approve(page).click();
  await expect(conversation(page)).toContainText("Done:", { timeout: 15_000 });
  await expect(plan).toContainText("Done");
  await expect(plan).toContainText(/\d+ used/);

  // The spend ring in the token breakdown: a meter that says the numbers against the budget,
  // with its state in words, beside the rows that keep the figures as text.
  await page.getByLabel(/^Tokens: /).click();
  const breakdown = page.getByRole("dialog", { name: "Token breakdown" });
  const ring = breakdown.getByRole("meter", {
    name: /: [\d,]+ of 20,000 tokens, \d+ percent of the budget/,
  });
  await expect(ring).toBeVisible();
  await expect(ring).toHaveAttribute("aria-valuemax", "20000");
  await expect(ring).toHaveAttribute(
    "aria-valuetext",
    /^(under|near) the budget, [\d,]+ left$|^over the budget by [\d,]+$/,
  );
  await expect(breakdown).toContainText(/[\d,]+ of 20,000 · \d+%/);
  // The stream never covers the open breakdown: the ring takes the pointer.
  await ring.hover({ trial: true });

  // The project page draws the same ring on the spend card, and its 18 px cut on the session's row.
  await page.goto("/#/p/e2e-plan");
  const spend = page.getByRole("region", { name: "Spend by session" });
  await expect(
    spend.getByRole("meter", {
      name: /^Project spend: [\d,]+ of [\d,]+ tokens, \d+ percent of the budget/,
    }),
  ).toBeVisible();
  await expect(spend).toContainText(/[\d,]+ of [\d,]+ tokens/);
  await expect(
    page
      .getByRole("region", { name: "Agents" })
      .getByRole("meter", { name: new RegExp(`^Plan ${t}: [\\d,]+ of 20,000 tokens`) }),
  ).toBeVisible();
});

test("the project page says a plan waits for ratings: the lede, the row's status and its verb", async ({
  page,
}) => {
  const t = token();
  const session = `e2e-wait-${t}`;
  await signIn(page, "Ana", "ana");
  await page.goto("/#/p/e2e-plan");
  const agents = page.getByRole("region", { name: "Agents" });
  await agents.getByRole("button", { name: "New session" }).click();
  await page.getByLabel("Title", { exact: true }).fill(`Wait ${t}`);
  await page.getByLabel("Session id", { exact: true }).fill(session);
  await agents.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
  await steer(page, `Build a gauge ${t}`);
  await expect(planCard(page)).toContainText("Waiting for ratings", { timeout: 15_000 });

  // Back on the board the plan is what waits on a person: the lede counts it, the row says
  // "Waiting for ratings" (not "Idle") and its one verb is Rate.
  await page.goto("/#/p/e2e-plan");
  await expect(page.getByText(/(One plan waits|\d+ plans wait) for ratings\./)).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText("Nothing waits on a person.")).toHaveCount(0);
  const row = agents.locator(".agentrow", { hasText: `Wait ${t}` });
  await expect(row.locator(".status")).toHaveText("Waiting for ratings");
  await expect(row.getByRole("link", { name: "Rate" })).toBeVisible();
  // the board's tracks are fixed: every row's meter and status start at the same x
  const starts = await agents
    .locator(".agentrow")
    .evaluateAll((rows) =>
      rows.map((r) =>
        [".rowmeter", ".status"]
          .map((s) => Math.round(r.querySelector(s)?.getBoundingClientRect().left ?? 0))
          .join("/"),
      ),
    );
  expect(new Set(starts).size).toBe(1);
  // and the title keeps room to be read beside them
  const what = await row.getByRole("link", { name: new RegExp(`^Wait ${t}`) }).boundingBox();
  expect(what?.width ?? 0).toBeGreaterThanOrEqual(200);
});

test("a deploy waits until two contributors rate it 4 or better", async ({ browser }) => {
  const t = token();
  const session = `e2e-gate-${t}`;
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-gate", session);
  const bo = await browser.newPage();
  await enter(bo, "Bo", "bo", "e2e-gate", session);
  const cy = await browser.newPage();
  await enter(cy, "Cy", "cy", "e2e-gate", session);
  await expect(conversation(ana)).toContainText("Cy joins the circle");

  // The test run needs one contributor; Ana approves it without a rating.
  await steer(ana, `Build a doubler ${t} and deploy it`);
  await expect(conversation(ana)).toContainText("The agent wants to run", { timeout: 15_000 });
  await approve(ana).click();
  await expect(conversation(ana)).toContainText("Approved: run", { timeout: 15_000 });

  // The deploy is a release gate: two contributors or above, rating it 4+ on average.
  await expect(conversation(bo)).toContainText("deploy to production", { timeout: 15_000 });
  await expect(conversation(bo)).toContainText("2 contributors or above rating it 4+ of 5");
  await expect(bo.getByRole("radio", { name: "3 of 5, Fine" })).toBeVisible();

  // The rating is a dial (test/dial.spec.ts): one radiogroup that reads the gate's bar and the
  // ratings in so far.
  await expect(bo.getByRole("radiogroup", { name: "Your rating" })).toHaveAccessibleDescription(
    "No rating is in yet. The gate needs 2 at 4 or above.",
  );

  // Bo rates it 3 and approves: the button carries the number it sends; one rater, and the average is short.
  await bo.getByRole("radio", { name: "3 of 5, Fine" }).click();
  await bo.getByRole("button", { name: "Approve with 3" }).click();
  await expect(conversation(ana)).toContainText("Bo approved · 3 of 5");
  await expect(conversation(ana)).toContainText("1 of 2 raters · 3 average");
  await expect(conversation(ana)).not.toContainText("Deployed to production");

  // Cy's dial reads Bo's rating against the bar, and says what a 5 does before it is sent.
  await expect(cy.getByRole("radiogroup", { name: "Your rating" })).toHaveAccessibleDescription(
    "1 of 2 ratings are in at 3 on average. The bar is 4.",
  );

  // Cy rates it 5: two raters, an average of 4, the deploy goes.
  await cy.getByRole("radio", { name: "5 of 5, Ship it" }).click();
  await expect(conversation(cy)).toContainText("With your 5 the average is 4: the gate opens.");
  await cy.getByRole("button", { name: "Approve with 5" }).click();
  await expect(conversation(ana)).toContainText("Approved: deploy to production");
  await expect(conversation(ana)).toContainText("Deployed to production", { timeout: 15_000 });
});

test("the inbox lists an approval waiting and opens the session to it", async ({ page }) => {
  const session = `e2e-inbox-${token()}`;
  await enter(page, "Ana", "ana", "e2e-inbox", session);
  await steer(page, `Build a counter ${token()}`);
  await expect(approve(page)).toBeVisible({ timeout: 15_000 });

  // The server's inbox for Ana holds the approval with a deep link to this session.
  const res = await page.request.get("/api/notifications?user=ana");
  const { notifications } = (await res.json()) as {
    notifications: { kind: string; link: string }[];
  };
  expect(
    notifications.some(
      (n) => n.kind === "approval" && n.link === `henosis://p/e2e-inbox/s/${session}`,
    ),
  ).toBe(true);

  // The queue: Enter belongs to the control that has focus. On a filter tab it picks the filter
  // and on a rail link it follows the link; it never opens the row under the cursor instead.
  await page.goto("/#/approvals");
  await expect(page.getByRole("link", { name: session, exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const all = page.getByRole("tab", { name: /^All/ });
  await all.focus();
  await page.keyboard.press("Enter");
  await expect(all).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/#\/approvals$/);
  // the aside's cards stack at their own height: "At a glance" is three rows, not a screen
  const glance = await page
    .getByRole("heading", { name: "At a glance" })
    .locator("..")
    .boundingBox();
  expect(glance?.height ?? 0).toBeLessThan(360);
  await page
    .getByRole("navigation", { name: "Sidebar" })
    // By where it goes, not by its name: a project called "Inbox" has a link of that name too.
    .locator('a[href="#/inbox"]')
    .focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/inbox$/);

  // The inbox: the same key rule, and a chip counts the rows it opens.
  const approvals = page.getByRole("tab", { name: /^Approvals/ });
  await approvals.focus();
  await page.keyboard.press("Enter");
  await expect(approvals).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/#\/inbox$/);
  await expect
    .poll(
      async () =>
        Number(((await approvals.textContent()) ?? "").match(/\d+/)?.[0] ?? -1) -
        (await page.locator(".inboxpage .group .ibrow").count()),
      { timeout: 15_000 },
    )
    .toBe(0);
  // with nothing focused, Enter is the page's own: it opens the row under the cursor (a click
  // on the row moves the cursor there and leaves the focus where it was)
  await page.goto("/#/approvals");
  await expect(page.getByRole("link", { name: session, exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await page.locator(`.qrow[data-key*="/${session}/"] .avatar`).click();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/p/e2e-inbox/s/${session}$`));

  // The team page's "Needs you" lists it; the row opens the session with the approval waiting.
  await page.goto("/#/m/default");
  const needs = page.getByRole("region", { name: "Needs you" });
  const row = needs.getByRole("link", { name: new RegExp(`1 approval waiting in ${session}`) });
  await expect(row).toBeVisible({ timeout: 15_000 });
  // the cards are cards, 260 px or wider, and the figure beside the heading counts them
  const first = await needs.getByRole("article").first().boundingBox();
  expect(first?.width ?? 0).toBeGreaterThanOrEqual(240);
  await expect
    .poll(
      async () =>
        ((await needs.getByRole("heading", { name: /^Needs you/ }).textContent()) ?? "") ===
        `Needs you${await needs.getByRole("article").count()}`,
      { timeout: 15_000 },
    )
    .toBe(true);
  await row.click();
  await expect(page).toHaveURL(new RegExp(`#/p/e2e-inbox/s/${session}$`));
  await approve(page).click();
  await expect(conversation(page)).toContainText("Approved: run");
  await expect(conversation(page)).toContainText("Done:", { timeout: 15_000 });
});

test("a group of Ana, Bo and her agent: Bo's mention steers the agent and its reply lands in the chat", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const session = `e2e-chat-${token()}`;
  const groupName = `Rollout ${token()}`;
  const ask = "what is left to do?";
  const messages = (page: Page) => page.getByRole("region", { name: "Messages" });

  // Bo shows up first (the server learns his name), on the org's chat list. Anything his page
  // throws is kept, so a stream that vanishes fails with the exception that took it down.
  const bo = await browser.newPage();
  const boErrors = pageErrors(bo);
  await signIn(bo, "Bo", "bo");
  await bo.goto("/#/c/default");
  await expect(bo.getByRole("heading", { level: 1 })).toContainText("chats");

  // Ana's agent: a goal and one finished turn, so a mention starts its next turn.
  const ana = await browser.newPage();
  await enter(ana, "Ana", "ana", "e2e-chat", session);
  await steer(ana, `Build a greeter ${token()}`);
  await expect(approve(ana)).toBeVisible({ timeout: 15_000 });
  await approve(ana).click();
  await expect(conversation(ana)).toContainText("Done:", { timeout: 15_000 });

  // Ana starts a group from the sidebar: Bo and her agent are the members.
  await ana
    .getByRole("navigation", { name: "Sidebar" })
    .getByRole("link", { name: "New group" })
    .click();
  const sheet = ana.getByRole("form", { name: "New group" });
  await expect(sheet).toBeVisible();
  // The sheet is a modal dialog: focus is in Name, Tab stays inside it, Escape closes it.
  const dialog = ana.getByRole("dialog", { name: "New group" });
  await expect(dialog).toBeVisible();
  await expect(sheet.getByLabel("Name")).toBeFocused();
  await ana.keyboard.press("Shift+Tab");
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await ana.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await ana.getByRole("button", { name: "New group" }).click();
  await expect(sheet.getByLabel("Name")).toBeFocused();
  await sheet.getByLabel("Name").fill(groupName);
  await sheet.getByLabel("Purpose").fill("Greeter rollout");
  await sheet.getByRole("radio", { name: "Project Chat" }).check();
  await sheet.getByRole("checkbox", { name: "Bo", exact: true }).check();
  await sheet.getByRole("checkbox", { name: session, exact: true }).check();
  await sheet.getByRole("button", { name: `Create #${groupName}` }).click();
  await expect(ana).toHaveURL(/#\/c\/default\/grp_/);
  await ana.getByRole("button", { name: "Members" }).click();
  const members = ana.getByRole("complementary", { name: "Members" });
  await expect(members).toContainText("Ana (you)");
  await expect(members).toContainText("Bo");
  await expect(members).toContainText(session);
  // The drawer by keyboard: Remove takes focus without a hover and asks in place, with focus on
  // the safe answer; Escape answers Keep, and the drawer stays.
  const removeBo = members.getByRole("button", { name: "Remove: Bo" });
  await removeBo.focus();
  await expect(removeBo).toBeFocused();
  await ana.keyboard.press("Enter");
  const removeAsk = members.getByRole("alertdialog", { name: `Remove Bo from #${groupName}?` });
  await expect(removeAsk.getByRole("button", { name: "Keep" })).toBeFocused();
  await escapeFrom(ana, removeAsk);
  await expect(members).toBeVisible();
  await expect(removeBo).toBeFocused();
  // The role menu: the arrow keys move in it, Escape closes it and hands focus back to the chip.
  const roleOfBo = members.getByRole("button", { name: "Change role: Bo" });
  await roleOfBo.click();
  const roleMenu = members.getByRole("menu", { name: "Change role: Bo" });
  await expect(roleMenu.getByRole("menuitemradio", { name: /^Member/ })).toBeFocused();
  await ana.keyboard.press("ArrowUp");
  await expect(roleMenu.getByRole("menuitemradio", { name: /^Host/ })).toBeFocused();
  await escapeFrom(ana, roleMenu);
  await expect(members).toBeVisible();
  await expect(roleOfBo).toBeFocused();
  // Escape again closes the drawer and focus goes back to the button that opened it.
  await escapeFrom(ana, members);
  await expect(ana.getByRole("button", { name: "Members" })).toBeFocused();

  // Bo opens it from his list (the rail names it too: the list row carries the purpose) and
  // mentions the agent, picking it from the @ list.
  await bo.getByRole("link", { name: new RegExp(`#${groupName} ·`) }).click();
  await expect(bo).toHaveURL(/#\/c\/default\/grp_/);
  // The stream is up (its join lines name both members) before anything is typed into it.
  await expect(messages(bo)).toBeVisible();
  await expect(messages(bo)).toContainText(session);
  const box = bo.getByLabel("Message", { exact: true });
  // A message over the limit is not sent and not lost: the box says so and Send waits.
  await box.fill("word ".repeat(801));
  await expect(bo.getByRole("form", { name: "Write a message" }).getByRole("status")).toHaveText(
    "Messages hold up to 4,000 characters. This one has 4,004.",
  );
  await expect(bo.getByRole("button", { name: "Send" })).toBeDisabled();
  await box.press("Enter");
  await expect(box).toHaveValue(/^(word ){801}$/);
  // The @ list is tied to the box: the option under the arrow keys is the box's active
  // descendant, and Escape puts the list away with what was typed still there.
  await box.fill(`@${session.slice(0, 9)}`);
  const mentions = bo.getByRole("listbox", { name: "Mention" });
  await expect(mentions).toBeVisible();
  expect(await box.getAttribute("aria-controls")).toBe(await mentions.getAttribute("id"));
  expect(await box.getAttribute("aria-activedescendant")).toBe(
    await mentions.getByRole("option").first().getAttribute("id"),
  );
  await box.press("Escape");
  await expect(mentions).toHaveCount(0);
  await expect(box).toHaveValue(`@${session.slice(0, 9)}`);
  await box.fill(`@${session.slice(0, 9)}`);
  await box.press("Backspace");
  await bo.getByRole("option", { name: new RegExp(session) }).click();
  await expect(box).toHaveValue(`@${session} `);
  await box.pressSequentially(ask);
  await box.press("Enter");
  await withPageState(bo, boErrors, () => expect(messages(bo)).toContainText(`@${session} ${ask}`));
  await expect(messages(bo).locator("mark.mention")).toHaveText(`@${session}`);

  // The agent's next words come back into the group, under its session title, for everyone.
  // The reply itself, not the "answering" line that may still be drawn beside it.
  const said = (p: Page) => messages(p).locator(".msg.agent:not(.typing-line)").last();
  await expect(said(bo)).toContainText("to match the team's direction", { timeout: 20_000 });
  await expect(said(ana)).toContainText(session);
  await expect(said(ana)).toContainText("replied");
  // What others say is announced: one polite log in the stream carries the newest line.
  await expect(messages(ana).getByRole("log")).toContainText(`${session}: `);

  // On a phone the members drawer is a sheet over its scrim: a role changes from inside it.
  await ana.setViewportSize({ width: 390, height: 844 });
  for (const name of ["Convene a council", "Members"]) {
    const b = await ana.getByRole("button", { name, exact: true }).boundingBox();
    expect(b?.width).toBeLessThanOrEqual(40);
  }
  expect(await ana.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await ana.getByRole("button", { name: "Members" }).click();
  const phoneMembers = ana.getByRole("complementary", { name: "Members" });
  await phoneMembers.getByRole("button", { name: "Change role: Bo" }).click();
  await phoneMembers.getByRole("menuitemradio", { name: /^Host/ }).click();
  await expect(phoneMembers.getByRole("button", { name: "Change role: Bo" })).toHaveText("Host");
  await phoneMembers.getByRole("button", { name: "Close members" }).click();
  await expect(phoneMembers).toHaveCount(0);
  await ana.setViewportSize({ width: 1280, height: 720 });

  // And in the session the mention is a directive from Bo, in the scope "chat".
  await ana.goto(`/#/p/e2e-chat/s/${session}`);
  await expect(conversation(ana)).toContainText(`Bo in #${groupName}: @${session} ${ask}`);
  await expect(conversation(ana)).toContainText("chat");
});

test("a council: Ana convenes four models, they answer and discuss, she rates the plan, the work is assigned and the council concludes", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const groupName = `Council ${token()}`;
  const task = `Ship the invoice rollout ${token()}`;

  // Bo shows up first so the server learns his name; his agent is in agents.json.
  const bo = await browser.newPage();
  await signIn(bo, "Bo", "bo");
  await bo.goto("/#/c/default");
  await expect(bo.getByRole("heading", { level: 1 })).toContainText("chats");
  // Cy too: her agent is at the table, and its test run will wait for her word on her own page.
  const cy = await browser.newPage();
  await signIn(cy, "Cy", "cy");
  await cy.goto("/#/c/default");
  await expect(cy.getByRole("heading", { level: 1 })).toContainText("chats");

  // Ana starts a group in the Chat project with Bo.
  const ana = await browser.newPage();
  await signIn(ana, "Ana", "ana");
  await ana.goto("/#/c/default?new=1");
  const sheet = ana.getByRole("form", { name: "New group" });
  await expect(sheet).toBeVisible();
  await sheet.getByLabel("Name").fill(groupName);
  await sheet.getByRole("radio", { name: "Project Chat" }).check();
  await sheet.getByRole("checkbox", { name: "Bo", exact: true }).check();
  await sheet.getByRole("button", { name: `Create #${groupName}` }).click();
  await expect(ana).toHaveURL(/#\/c\/default\/grp_/);

  // Convene: the task, four member models from the org's agent profiles. The chair defaults to
  // the convener's manager's agent (Mo manages the team in users.json, and Ana, whom users.json
  // does not know, is in the team on trust); Ana puts her own agent in the chair instead.
  await ana.getByRole("button", { name: "Convene a council" }).click();
  const convene = ana.getByRole("form", { name: "Convene a council" });
  await expect(convene).toBeVisible();
  // The sheet is a modal dialog: focus is in Task, Escape closes it and focus goes back.
  const conveneDialog = ana.getByRole("dialog", { name: "Convene a council" });
  await expect(conveneDialog).toBeVisible();
  await expect(convene.getByLabel("Task")).toBeFocused();
  await ana.keyboard.press("Escape");
  await expect(conveneDialog).toHaveCount(0);
  await expect(ana.getByRole("button", { name: "Convene a council" })).toBeFocused();
  await ana.keyboard.press("Enter");
  await expect(convene.getByLabel("Task")).toBeFocused();
  // One model per row, each a checkbox; a task over the limit keeps Convene off.
  await expect(convene.getByRole("group", { name: "Member models" }).locator("label")).toHaveCount(
    6,
  );
  await convene.getByLabel("Task").fill("word ".repeat(801));
  await expect(convene.getByRole("status")).toHaveText(
    "A task holds up to 4,000 characters. This one has 4,004.",
  );
  await expect(convene.getByRole("button", { name: "Convene", exact: true })).toBeDisabled();
  await convene.getByLabel("Task").fill(task);
  await expect(convene.getByRole("checkbox", { name: "Ana's agent" })).toBeChecked();
  await convene.getByRole("checkbox", { name: "Bo's agent" }).check();
  await convene.getByRole("checkbox", { name: "Cy's agent" }).check();
  await convene.getByRole("checkbox", { name: "Chat team agent" }).check();
  await expect(convene.getByText("Mo's model · manager")).toBeVisible();
  const chair = convene.getByLabel("Chair", { exact: true });
  await expect(chair).toHaveValue("agent:mo");
  await chair.selectOption("agent:ana");
  await expect(chair).toHaveValue("agent:ana");
  await convene.getByLabel("Token budget").fill("500000");
  await convene.getByRole("button", { name: "Convene", exact: true }).click();

  // The council room opens inside the group: the task on top, who convened it, the chair.
  await expect(ana).toHaveURL(/\/council\/cnc_/, { timeout: 15_000 });
  const room = ana.getByRole("region", { name: "Council room" });
  await expect(room).toContainText(task);
  await expect(room).toContainText("convened by Ana with 4 models");
  await expect(room).toContainText("chair Ana's agent");

  // The table: the same council as a drawing. One seat per model with the chair first; each
  // model's tile is a button named by its state, its person beside it.
  const table = room.getByRole("region", { name: "The table" });
  const seats = table.getByRole("list", { name: "Seats" });
  await expect(seats.getByRole("listitem")).toHaveCount(4);
  await expect(seats.getByRole("button").first()).toHaveAccessibleName(/^Ana's agent, chair, /);
  await expect(seats.getByRole("button").first()).toHaveAccessibleName(/you are in the room/);

  // The individual round: one answer card per model, with its owner and model named.
  const alone = room.getByRole("region", { name: "Each answers alone" });
  await expect(alone.getByRole("article")).toHaveCount(4, { timeout: 30_000 });
  await expect(alone).toContainText("Bo's model · scripted");
  await expect(alone).toContainText("shared agent");
  await expect(alone).toContainText("Main risk:");

  // The discussion: every reply opens with its stance as a word.
  const discussion = room.getByRole("region", { name: "Discussion" });
  await expect(discussion.locator(".stance")).toHaveCount(4, { timeout: 30_000 });
  await expect(discussion.locator(".stance").first()).toHaveText(/agrees|differs|adds/);
  // The table carries each model's stance and the round it answered in; a seat goes to its word.
  const boSeat = seats.getByRole("button", {
    name: /^Bo's agent, (agrees|differs|adds), answered round 2/,
  });
  await expect(boSeat).toBeVisible();
  await boSeat.click();
  await expect(discussion.locator(":focus .who")).toHaveText("Bo's agent");

  // The rail shows the council as a card under its group.
  const rail = ana.getByRole("navigation", { name: "Sidebar" });
  await expect(rail).toContainText(/Council · 4 models · /, { timeout: 15_000 });

  // The synthesis: the chair's plan as the plan card with an owner per step; Ana rates it 5.
  const synthesis = room.getByRole("region", { name: "Synthesis" });
  const plan = synthesis.getByRole("region", { name: "Plan" });
  await expect(plan).toBeVisible({ timeout: 30_000 });
  await expect(plan).toContainText("Plan · 5 steps");
  await expect(plan).toContainText("owner Ana's agent");
  await expect(plan).toContainText("owner Chat team agent");
  const five = plan.getByRole("radio", { name: "5 of 5, Ship it" });
  await expect(five).toBeVisible({ timeout: 30_000 });
  // The plan waits for Ana: the table says so politely, and its button lands on the plan's stars.
  await expect(table.getByRole("status")).toContainText("The plan waits for your rating");
  await expect(seats.getByRole("button").first()).toHaveAccessibleName(
    /the plan waits for your rating$/,
  );
  await table.getByRole("button", { name: "Rate the plan" }).click();
  await expect(
    plan.getByRole("radiogroup", { name: "Rate the plan" }).locator(":focus"),
  ).toHaveRole("radio");
  await five.click();
  await expect(plan).toContainText("Ana rated it 5");
  await expect(plan).toContainText("approved");
  // Her rating sits on the table beside her model, and the table stops waiting for her.
  await expect(seats.getByRole("button").first()).toHaveAccessibleName(/you rated the plan 5$/);
  await expect(table.getByRole("button", { name: "Rate the plan" })).toHaveCount(0);

  // The assignments: one agent card per step, owned by the model that proposed it, with its status.
  const assignments = room.getByRole("region", { name: "Assignments" });
  await expect(assignments).toBeVisible({ timeout: 30_000 });
  await expect(assignments).toContainText("assigned to Bo's agent");
  await expect(assignments.locator(".agent")).toHaveCount(5, { timeout: 30_000 });

  // The member sessions work under the project's policy: a test run is an exec, which waits for
  // the owner's word and reaches the owner as a decision toast. Each person approves their own
  // agent's runs (and only those: the other flows' approvals stay waiting) until every step has
  // reported back. A step nobody let run is not a step done, so the council waits for all three.
  const conclusion = room.getByRole("region", { name: "Conclusion" });
  await expect
    .poll(
      async () => {
        for (const owner of [ana, bo, cy]) {
          const mine = owner.getByRole("alert").filter({ hasText: task });
          const approveRun = mine.getByRole("button", { name: /^Approve/ }).first();
          if (await approveRun.isVisible().catch(() => false))
            await approveRun.click().catch(() => {});
        }
        return (await conclusion.count()) > 0 ? ((await conclusion.textContent()) ?? "") : "";
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toContain("Concluded · done");
  await expect(conclusion).toContainText(/dissents|No dissent recorded/);
  // The conclusion is a sentence and a list of what each step reported; the dissent is said once.
  await expect(conclusion).toContainText("5 of 5 steps done.");
  await expect(conclusion).not.toContainText("dissent, ");
  await expect(
    conclusion.getByRole("list", { name: "What each step reported" }).getByRole("listitem"),
  ).toHaveCount(5);
  // Whether anyone dissents follows from the task's own words (the stand-in's stance is a hash
  // of them): one Dissent region when someone did, none beside "No dissent recorded." when not.
  const noDissent = (await conclusion.getByText("No dissent recorded.").count()) > 0;
  await expect(conclusion.getByRole("region", { name: "Dissent" })).toHaveCount(noDissent ? 0 : 1);
  // The concluded council's plan is a record: nothing on it decides anything any more.
  await expect(plan.getByRole("button", { name: /Approve now|Ask to revise|Reject/ })).toHaveCount(
    0,
  );
  await expect(rail).toContainText("Council · 4 models · concluded: done");
  await expect(table.getByRole("status")).toHaveText("Concluded · done.");

  // The members panel lists every model with its owner, the chair marked, and an Instruct room each.
  // The corner first: the member sessions' path collisions reached Ana as decision toasts, which
  // sit over the top row until she dismisses them (dismissing is local to the page).
  await expect
    .poll(
      async () => {
        const x = ana.getByRole("alert").getByRole("button", { name: "Dismiss" }).first();
        if (await x.isVisible().catch(() => false)) await x.click().catch(() => {});
        return await ana.getByRole("alert").count();
      },
      { timeout: 30_000, intervals: [250] },
    )
    .toBe(0);
  await ana.getByRole("button", { name: "Members" }).click();
  const panel = ana.getByRole("complementary", { name: "Members" });
  await expect(panel).toContainText("Ana's agent");
  await expect(panel).toContainText("Chair");
  // One way in per model: its instruct room.
  await expect(panel.getByRole("link", { name: /^Instruct / })).toHaveCount(4);
  await expect(panel.getByRole("textbox")).toHaveCount(0);
  await panel.getByRole("link", { name: "Instruct Bo's agent" }).click();
  await expect(ana).toHaveURL(/\/instruct\/agent(:|%3A)bo$/);
  await expect(ana.getByRole("region", { name: "Instruct Bo's agent" })).toContainText(
    "Only Bo and the chair see it",
  );

  // Bo sees the same council from his side of the group.
  await bo
    .getByRole("navigation", { name: "Sidebar" })
    .getByRole("link", { name: `#${groupName}`, exact: true })
    .click();
  await bo.getByRole("region", { name: "Councils" }).getByRole("link", { name: task }).click();
  await expect(bo.getByRole("region", { name: "Council room" })).toContainText("Concluded · done");
  // His table seats the same four models; Ana's rating is on it, and it fits a phone.
  const boSeats = bo
    .getByRole("region", { name: "The table" })
    .getByRole("list", { name: "Seats" });
  await expect(boSeats.getByRole("listitem")).toHaveCount(4);
  await expect(boSeats.getByRole("button").first()).toHaveAccessibleName(
    /^Ana's agent, chair, .*Ana rated the plan 5$/,
    { timeout: 15_000 },
  );
  await bo.setViewportSize({ width: 390, height: 844 });
  await expect(boSeats.getByRole("button")).toHaveCount(4);
  expect(await bo.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("ending a council closes its plan: nobody approves a plan the council abandoned", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const groupName = `Halt ${token()}`;
  const task = `Move the ledger ${token()}`;
  await signIn(page, "Ana", "ana");
  await page.goto("/#/c/default?new=1");
  const sheet = page.getByRole("form", { name: "New group" });
  await sheet.getByLabel("Name").fill(groupName);
  await sheet.getByRole("radio", { name: "Project Chat" }).check();
  await sheet.getByRole("button", { name: `Create #${groupName}` }).click();
  await expect(page).toHaveURL(/#\/c\/default\/grp_/);

  // Two models, no discussion: the plan is up in a few seconds and waits for a rating.
  await page.getByRole("button", { name: "Convene a council" }).click();
  const convene = page.getByRole("form", { name: "Convene a council" });
  await convene.getByLabel("Task").fill(task);
  await convene.getByRole("checkbox", { name: "Bo's agent" }).check();
  await convene.getByRole("checkbox", { name: "Discussion", exact: true }).uncheck();
  await convene.getByLabel("Chair", { exact: true }).selectOption("agent:ana");
  await convene.getByRole("button", { name: "Convene", exact: true }).click();
  await expect(page).toHaveURL(/\/council\/cnc_/, { timeout: 15_000 });
  const room = page.getByRole("region", { name: "Council room" });
  const plan = room
    .getByRole("region", { name: "Synthesis" })
    .getByRole("region", { name: "Plan" });
  await expect(plan.getByRole("button", { name: "Approve now" })).toBeVisible({ timeout: 40_000 });
  // A council's plan was not written on a turn of this session.
  await expect(plan).not.toContainText("proposed on turn");

  // End asks in place, with focus on the safe answer; Escape keeps the council going.
  const end = room.getByRole("button", { name: "End the council" });
  await end.click();
  const ask = room.getByRole("alertdialog", { name: "End this council now?" });
  await expect(ask).toContainText("The models stop and the plan is abandoned.");
  await expect(ask.getByRole("button", { name: "Keep going" })).toBeFocused();
  await escapeFrom(page, ask);
  await expect(end).toBeFocused();
  await end.click();
  await ask.getByRole("button", { name: "End the council" }).click();

  // Concluded, by name; and the plan is closed with it: rejected, no dial to turn, no decision.
  const conclusion = room.getByRole("region", { name: "Conclusion" });
  await expect(conclusion).toContainText("Concluded · abandoned");
  await expect(conclusion).toContainText("Ended by Ana.");
  await expect(plan).toContainText("rejected", { timeout: 15_000 });
  await expect(plan.getByRole("button", { name: /Approve now|Ask to revise|Reject/ })).toHaveCount(
    0,
  );
  await expect(plan.getByRole("radio", { disabled: false })).toHaveCount(0);
  await expect(room.getByRole("region", { name: "Assignments" })).toHaveCount(0);
});

test("a group for the whole organisation can be found and joined by someone who is not in it", async ({
  browser,
}) => {
  const groupName = `Everyone ${token()}`;
  const ana = await browser.newPage();
  await signIn(ana, "Ana", "ana");
  await ana.goto("/#/c/default?new=1");
  const sheet = ana.getByRole("form", { name: "New group" });
  await sheet.getByLabel("Name").fill(groupName);
  await sheet.getByLabel("Purpose").fill("Open house");
  // The scope card says what is true: anyone at the organisation can find and join it.
  await expect(sheet.getByRole("group", { name: "Scope" })).toContainText(
    "Anyone at Default org can find and join it.",
  );
  await expect(sheet.getByRole("radio", { name: "Whole organisation" })).toBeChecked();
  await sheet.getByRole("button", { name: `Create #${groupName}` }).click();
  await expect(ana).toHaveURL(/#\/c\/default\/grp_/);
  const said = `open to all ${token()}`;
  await ana.getByLabel("Message", { exact: true }).fill(said);
  await ana.getByLabel("Message", { exact: true }).press("Enter");
  await expect(ana.getByRole("region", { name: "Messages" })).toContainText(said);

  // Dee is not in it: her list offers it under "Groups you can join", on a phone as well.
  const dee = await browser.newPage();
  await dee.setViewportSize({ width: 390, height: 844 });
  await signIn(dee, "Dee", "dee");
  await dee.goto("/#/c/default");
  const open = dee.getByRole("region", { name: "Groups you can join" });
  await expect(open.getByRole("link", { name: `#${groupName}` })).toBeVisible();
  // The topbar's New group folds to its icon and keeps its name; nothing spills sideways.
  const newGroup = await dee.getByRole("button", { name: "New group" }).boundingBox();
  expect(newGroup?.width).toBeLessThanOrEqual(40);
  expect(await dee.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Opened by its link she sees the group and the way in, and nothing that was said: a group's
  // messages are its members'. Joining gives her what was said and the composer.
  await open.getByRole("link", { name: `#${groupName}` }).click();
  const messages = dee.getByRole("region", { name: "Messages" });
  await expect(messages).toContainText("What is said here is read by its members.");
  await expect(messages).not.toContainText(said);
  await expect(dee.getByLabel("Message", { exact: true })).toHaveCount(0);
  await dee.getByRole("button", { name: `Join #${groupName}` }).click();
  await expect(messages).toContainText(said);
  await expect(dee.getByLabel("Message", { exact: true })).toBeVisible();
  await expect(ana.getByRole("region", { name: "Messages" })).toContainText(
    "Dee joins the circle.",
  );
  // And it is hers now: in her groups, no longer on offer.
  await dee.goto("/#/c/default");
  await expect(dee.getByRole("link", { name: `#${groupName} · Open house` })).toBeVisible();
  await expect(open.getByRole("link", { name: `#${groupName}` })).toHaveCount(0);
});

test("what the server refuses comes back: the draft into its box, the task in its open sheet", async ({
  page,
}) => {
  // The page's socket sends an over-long text in place of anything that starts with REFUSE, so
  // the server's own limit answers (the composer would not let a person type past it).
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      let out = data;
      if (typeof data === "string" && data.includes('"REFUSE')) {
        const m = JSON.parse(data) as { type: string; text?: string; task?: string };
        if (m.type === "chat.say") m.text = "x".repeat(5000);
        if (m.type === "chat.council.convene") m.task = "x".repeat(5000);
        out = JSON.stringify(m);
      }
      send.call(this, out);
    };
  });
  const groupName = `Limits ${token()}`;
  await signIn(page, "Ana", "ana");
  await page.goto("/#/c/default?new=1");
  const sheet = page.getByRole("form", { name: "New group" });
  await sheet.getByLabel("Name").fill(groupName);
  await sheet.getByRole("radio", { name: "Project Chat" }).check();
  await sheet.getByRole("button", { name: `Create #${groupName}` }).click();
  await expect(page).toHaveURL(/#\/c\/default\/grp_/);

  // The message: refused in a sentence (never a schema dump), and the draft is back in the box.
  const box = page.getByLabel("Message", { exact: true });
  await box.fill("REFUSE this draft comes back");
  await box.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Not sent." }).first()).toContainText(
    "Not sent. The text holds at most 4,000 characters.",
  );
  await expect(box).toHaveValue("REFUSE this draft comes back");
  await expect(page.locator("body")).not.toContainText("too_big");
  // A message that goes through leaves the box.
  await box.fill("this one is fine");
  await box.press("Enter");
  await expect(page.getByRole("region", { name: "Messages" })).toContainText("this one is fine");
  await expect(box).toHaveValue("");

  // The council's task: the sheet stays open with what was typed and says what was refused.
  await page.getByRole("button", { name: "Convene a council" }).click();
  const convene = page.getByRole("form", { name: "Convene a council" });
  await convene.getByLabel("Task").fill("REFUSE this task stays");
  await convene.getByRole("button", { name: "Convene", exact: true }).click();
  await expect(convene.getByRole("alert")).toHaveText(
    "Not sent. The task holds at most 4,000 characters.",
  );
  await expect(convene.getByLabel("Task")).toHaveValue("REFUSE this task stays");
  await expect(convene.getByRole("button", { name: "Convene", exact: true })).toBeEnabled();
});

test("welcome an agent: the arrival card, what it was told, and the tour from Settings", async ({
  page,
}) => {
  const session = `e2e-tour-${token()}`;
  await enter(page, "Ana", "ana", "e2e-tour", session);

  // A young session opens on its arrival card: the joining line, who it is, the facts, the rule.
  const arrival = page.getByRole("region", { name: `${session} has joined` });
  await expect(arrival).toBeVisible();
  await expect(arrival).toContainText("Ana's agent, joins the circle.");
  await expect(arrival).toContainText("Mentioned by");
  await expect(arrival).toContainText("hears only what mentions it");
  await expect(arrival).toContainText("Who it joined");
  await expect(arrival).toContainText("Ana");

  // "What it was told" opens the welcome brief: the paragraph, the ledger sections and the
  // mono fold with the text the ledger recorded for the agent.
  await arrival.getByRole("button", { name: "What it was told" }).click();
  const told = page.getByRole("complementary", { name: `What ${session} was told` });
  await expect(told).toBeVisible();
  await expect(told).toContainText(`You are Ana's agent on ${session}.`);
  await expect(told).toContainText("Written by the system from the ledger");
  await expect(told.getByRole("region", { name: "The circle" })).toContainText("Ana is your owner");
  await expect(told.getByRole("region", { name: "Manners" })).toContainText("Ask for risky calls.");
  await told.getByText("As the model reads it").click();
  await expect(told).toContainText("## Henosis · you have joined");

  // "Say hello" puts the person in the composer.
  await arrival.getByRole("button", { name: "Say hello" }).click();
  await expect(page.getByLabel("Directive", { exact: true })).toBeFocused();

  // Settings · Help · Take the tour replays it on the most recent session: five coach marks in
  // order, Back and Next, then "Close the ring" and the toast.
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Take the tour" }).click();
  await expect(page).toHaveURL(new RegExp(`#/p/e2e-tour/s/${session}$`));
  const dialog = (n: number) => page.getByRole("dialog", { name: `Tour, step ${n} of 5` });
  await expect(dialog(1)).toBeVisible();
  await expect(dialog(1)).toContainText("The rail is the team.");
  await dialog(1).getByRole("button", { name: "Next · the stream" }).click();
  await expect(dialog(2)).toContainText("Everything is attributed.");
  await dialog(2).getByRole("button", { name: "Back" }).click();
  await expect(dialog(1)).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await dialog(2).getByRole("button", { name: "Next · the plan" }).click();
  await expect(dialog(3)).toContainText("Plans come first.");
  await dialog(3).getByRole("button", { name: "Next · the release gate" }).click();
  await expect(dialog(4)).toContainText("held by the people who consume the code");
  await dialog(4).getByRole("button", { name: "Next · the composer" }).click();
  await expect(dialog(5)).toContainText("Agent, or Team.");
  await dialog(5).getByRole("button", { name: "Close the ring" }).click();
  await expect(page.getByRole("dialog", { name: /^Tour/ })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Ana is in the circle." })).toBeVisible();
});

test("print and export: the session on paper with the cream mark, the audit trail, the recorded act", async ({
  page,
}) => {
  const t = token();
  const session = `e2e-export-${t}`;
  // The print dialog cannot open headless: the flow stands in for it and counts the calls.
  await page.addInitScript(() => {
    (window as unknown as { printed: number }).printed = 0;
    window.print = () => {
      (window as unknown as { printed: number }).printed += 1;
    };
  });
  await enter(page, "Ana", "ana", "e2e-export", session);
  await steer(page, `Build a greeter ${t}`);
  await expect(approve(page)).toBeVisible({ timeout: 15_000 });
  await approve(page).click();
  await expect(conversation(page)).toContainText("Done:", { timeout: 15_000 });

  // Export opens from the Share sheet; the column becomes the session as a document.
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: "Export or print…" }).click();
  const sheet = page.getByRole("complementary", { name: "Export" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("radio", { name: /Session as PDF/ })).toBeChecked();
  const paper = page.getByRole("article", { name: "Session export" });
  await expect(paper).toBeVisible();
  await expect(paper).toContainText(`Build a greeter ${t}`);
  await expect(paper).toContainText("Ana");
  await expect(paper).toContainText("owner");
  await expect(paper).toContainText("Approval granted");
  await expect(paper).toContainText("Replays to the same hash.");
  await expect(paper).toContainText(`henosis verify sessions/${session}/log.json`);
  await expect(paper).toContainText("Sealed by the log");
  await expect(paper).toContainText("tool steps folded to one line each");

  // Every mark on paper is the cream variant, coloured through custom properties: a cream disc,
  // a chocolate and a navy arc, an apricot centre. Never the navy coin with a black dot.
  const marks = await paper.locator("svg.mark").evaluateAll((els) =>
    els.map((el) => {
      const fill = (q: string) => getComputedStyle(el.querySelector(q) as Element).fill;
      const stroke = (q: string) => getComputedStyle(el.querySelector(q) as Element).stroke;
      return { disc: fill(".disc"), a: stroke(".arc.a"), b: stroke(".arc.b"), dot: fill(".dot") };
    }),
  );
  expect(marks.length).toBeGreaterThanOrEqual(2);
  for (const m of marks)
    expect(m).toEqual({
      disc: "rgb(251, 247, 241)",
      a: "rgb(86, 53, 45)",
      b: "rgb(42, 50, 68)",
      dot: "rgb(226, 196, 166)",
    });

  // The audit trail: one row per act, the kernel's decision in green with the rule inline.
  await sheet.getByRole("radio", { name: /Audit trail/ }).check();
  const audit = page.getByRole("article", { name: "Audit trail" });
  await expect(audit).toBeVisible();
  await expect(audit).toContainText("Who planned, rated and approved what");
  const kernel = audit.locator("tr.kernel").first();
  await expect(kernel).toContainText("Approval granted");
  await expect(kernel).toContainText("one contributor or above");
  await expect(kernel).toContainText("✓ fold");
  await expect(kernel.locator("td.a")).toHaveCSS("color", "rgb(62, 102, 57)");
  await expect(audit.locator("tr.exp")).toContainText("Printed the audit trail, this page");
  await expect(audit.locator("tr.exp")).toContainText("Ana");
  await expect(audit).toContainText("Replays to the same hash.");

  // In print the chrome leaves and the sheet stays: the composer is gone, the paper is white.
  await page.emulateMedia({ media: "print" });
  await expect(page.getByLabel("Directive", { exact: true })).toBeHidden();
  await expect(audit).toBeVisible();
  await expect(audit).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await page.emulateMedia({ media: null });

  // Printing is itself an act: a row in the log, in the exporter's voice.
  await expect(sheet).toContainText('Recorded as an act: "Ana exported the audit trail."');
  await sheet.getByRole("button", { name: "Print or save as PDF" }).click();
  expect(await page.evaluate(() => (window as unknown as { printed: number }).printed)).toBe(1);
  await sheet.getByRole("button", { name: "Close export" }).click();
  await expect(conversation(page)).toContainText("Ana exported the audit trail.");
});

// surfaces: the settings page names the three surfaces outside the window and, when none runs
// beside this server, says how to start each one (packages/slack, packages/github, packages/email).
test("settings lists Slack, GitHub and e-mail with how to connect each", async ({ page }) => {
  await signIn(page, "Ana", "ana");
  await page.goto("/#/settings");
  const integrations = page.locator("section.group", { hasText: "Integrations" });
  await expect(integrations.getByRole("heading", { name: "Integrations" })).toBeVisible();
  for (const [title, how] of [
    ["Slack", "henosis slack --config slack.json"],
    ["GitHub", "henosis github --config github.json"],
    ["E-mail", "henosis digest"],
  ]) {
    const row = integrations.locator(".rowitem", { hasText: title });
    await expect(row).toContainText("Not connected");
    await expect(row).toContainText(how ?? "");
  }
});
