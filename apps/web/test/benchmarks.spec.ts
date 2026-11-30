import { expect, type Page, test } from "@playwright/test";

/**
 * Benchmarks in the browser (docs/27_benchmarks.md), on the server of workspaces (the second
 * pair of playwright.config.ts) with the scripted model: three approved sessions of the same
 * kind of task become a benchmark on their own and the lead is told once; the lead runs it and
 * it passes with its scores; a second run with a team skill shows different numbers; the chart
 * has two points; two runs are compared file by file; a finished session is added by hand from
 * its Details; someone outside the workspace sees none of it.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 240_000 });

const token = () => Date.now().toString(36).slice(-4);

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
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Session id", { exact: true }).fill(id);
  await agents.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
}

const conversation = (page: Page) => page.getByLabel("Conversation");
const planCard = (page: Page) => page.getByRole("region", { name: "Plan" }).last();

/** One piece of work, start to approved: the directive, the plan rated 5, the agent done. */
async function approvedSession(
  page: Page,
  project: string,
  id: string,
  title: string,
  directive: string,
) {
  await newSession(page, project, id, title);
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(directive);
  await box.press("Enter");
  await expect(conversation(page)).toContainText(directive);
  await expect(planCard(page)).toContainText("Waiting for ratings", { timeout: 45_000 });
  await planCard(page).getByRole("radio", { name: "5 of 5, Ship it" }).click();
  await expect(conversation(page)).toContainText("Done:", { timeout: 45_000 });
}

test("three approved sessions become a benchmark, a lead runs it, and a second run shows a different number", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const t = token();
  const ana = `ana-${t}`;
  const org = `acme-${t}`;
  await signIn(page, "Ana", ana);
  await makeWorkspace(page, `Acme ${t}`);

  // The page starts empty, and says what fills it.
  const rail = page.getByRole("navigation", { name: "Sidebar" });
  await rail.getByRole("link", { name: "Benchmarks" }).click();
  await expect(page).toHaveURL(new RegExp(`#/benchmarks/${org}$`));
  await expect(page).toHaveTitle("Benchmarks · Henosis");
  await expect(page.getByRole("heading", { name: "No benchmarks yet" })).toBeVisible();
  await expect(
    page.getByText("When the same kind of task is approved in 3 sessions"),
  ).toBeVisible();

  // Three projects, so each session writes its own files.
  for (const name of ["Uploads", "Gateway", "Docs"])
    expect(
      (
        await page.request.post(`/api/workspaces/${org}/projects?user=${ana}`, { data: { name } })
      ).status(),
    ).toBe(201);
  await page.reload();

  // The same kind of task, approved three times.
  await approvedSession(
    page,
    `${org}-main`,
    `api-${t}`,
    "API limiter",
    "Add a rate limiter for the API",
  );
  await approvedSession(
    page,
    `${org}-uploads`,
    `up-${t}`,
    "Upload limiter",
    "Add a rate limiter for uploads",
  );
  // Two are not yet a workflow that recurs.
  const before = (await (await page.request.get(`/api/benchmarks/${org}?user=${ana}`)).json()) as {
    benchmarks: unknown[];
  };
  expect(before.benchmarks).toEqual([]);
  await approvedSession(
    page,
    `${org}-gateway`,
    `gw-${t}`,
    "Gateway limiter",
    "Add a rate limiter to the gateway",
  );

  // The lead is told once, in the inbox, and the notice opens the benchmark.
  await page.goto("/#/inbox");
  const notice = page.getByText("A benchmark from 3 sessions: Add a rate limiter").first();
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(async () => {
    await page
      .getByRole("link", { name: /A benchmark from 3 sessions/ })
      .first()
      .click();
    await expect(page).toHaveURL(new RegExp(`#/benchmarks/${org}/bm_`), { timeout: 3000 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Add a rate limiter" })).toBeVisible();
  await expect(
    page.getByText("Made from 3 sessions of the same kind of task that the team approved."),
  ).toBeVisible();
  const benchUrl = page.url();

  // Its cases say where they came from, and link to the sessions.
  const cases = page.getByRole("region", { name: "Cases" });
  await expect(cases.getByRole("listitem")).toHaveCount(3);
  await expect(cases).toContainText("Add a rate limiter for uploads");
  await expect(cases).toContainText("added from recurring work");
  await expect(cases).toContainText("plan first");
  await expect(
    cases.getByRole("link", { name: "Open the session Upload limiter" }),
  ).toHaveAttribute("href", `#/p/${org}-uploads/s/up-${t}`);
  await expect(page.getByText("Nothing to chart yet.")).toBeVisible();
  await expect(page.getByText("No runs yet.")).toBeVisible();

  // Run: the panel closes on Escape and gives the focus back.
  const run = page.getByRole("button", { name: "Run", exact: true });
  await run.click();
  const panel = page.getByRole("form", { name: "Run this benchmark" });
  await expect(panel.getByLabel(/^Workspace default \(scripted/)).toBeFocused();
  await expect(panel).toContainText("This server runs no commands");
  await expect(panel).toContainText("A run never waits on a person and never reaches outside.");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(run).toBeFocused();
  await run.press("Enter");
  await panel.getByLabel("Without skills").check();
  await panel.getByRole("button", { name: "Start run" }).click();

  // It passes, with its scores: every file the team approved, written again the same.
  const runs = page.getByRole("region", { name: "Runs" });
  const rows = runs.locator("tbody tr");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("3 of 3", { timeout: 45_000 });
  await expect(rows.first()).toContainText("scripted-v1");
  await expect(rows.first()).toContainText("without");
  await expect(rows.first().locator('td[data-label="Files matched"]')).toHaveText("1.00");
  await expect(rows.first().locator('td[data-label="Tests"]')).toHaveText("no test in the cases");
  // The plan each case asks for was approved by the run: one step per case that would have waited.
  await expect(rows.first().locator('td[data-label="Waited on a person"]')).toHaveText("3");
  const firstTokens = await rows.first().locator('td[data-label="Tokens"]').innerText();

  // A lead writes a skill for this kind of task; a run with skills is another number.
  const skill = await page.request.post(`/api/skills/${org}?user=${ana}`, {
    data: {
      name: "rate-limiter",
      description: "Use this to add a rate limiter.",
      body: "1. Also write `docs/limits.md` with the limits and how to change them",
    },
  });
  expect(skill.status()).toBe(201);
  await run.click();
  await expect(panel.getByLabel("With skills")).toBeChecked();
  await panel.getByRole("button", { name: "Start run" }).click();
  await expect(rows).toHaveCount(2);
  // Newest first.
  await expect(rows.first()).toContainText(/\d of 3/, { timeout: 45_000 });
  await expect(rows.first().locator('td[data-label="Skills"]')).toHaveText("with");
  const secondTokens = await rows.first().locator('td[data-label="Tokens"]').innerText();
  expect(secondTokens).not.toBe(firstTokens);
  await expect(rows.first().locator('td[data-label="Files matched"]')).not.toHaveText("1.00");

  // The chart has two points in each panel, and the latest run in words.
  const passPanel = page.getByRole("img", { name: /^Pass rate\. 2 finished runs/ });
  await expect(passPanel.locator("circle")).toHaveCount(2);
  await expect(
    page.getByRole("img", { name: /^Tokens\. 2 finished runs/ }).locator("circle"),
  ).toHaveCount(2);
  await expect(page.getByText(/^Latest: scripted-v1 passed \d of 3 with /)).toBeVisible();

  // Two runs side by side, case by case: the plan differs, and the diff shows the skill's line.
  await rows.nth(0).getByRole("checkbox").check();
  await rows.nth(1).getByRole("checkbox").check();
  await runs.getByRole("link", { name: "Compare" }).click();
  const compare = page.getByRole("region", { name: "Two runs, case by case" });
  await expect(compare.getByRole("heading", { name: "Two runs, case by case" })).toBeFocused();
  const first = compare.getByRole("article", { name: "Case 1 of 3" });
  await expect(first).toContainText("Files matched");
  await first.getByRole("button", { name: "Show what differs in PLAN.md" }).click();
  const diff = first.getByRole("region", { name: /^PLAN\.md: the first run's file/ });
  await expect(diff).toContainText("Skill: rate-limiter");
  await expect(first.getByText("Also wrote: docs/limits.md")).toBeVisible();
  await compare.getByRole("link", { name: "Close" }).click();
  await expect(compare).toHaveCount(0);

  // One run against what the team approved.
  await rows
    .nth(1)
    .getByRole("link", { name: /^Open the run of/ })
    .click();
  const detail = page.getByRole("region", { name: "Run detail" });
  await expect(detail).toContainText("against the approved result");
  const kase = detail.getByRole("article", { name: "Case 1 of 3" });
  await expect(kase).toContainText("Passed");
  await expect(kase).toContainText("followed");
  await kase.getByRole("button", { name: "Show what differs in PLAN.md" }).click();
  await expect(kase.getByText("The two are the same text.")).toBeVisible();

  // Export: one file with the cases and the runs.
  await page.goto(benchUrl);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export" }).click();
  expect((await download).suggestedFilename()).toBe("add-a-rate-limiter-benchmark.json");

  // A lead adds a rubric line; without a model key it says the line is skipped.
  const rubric = page.getByRole("region", { name: "Rubric" });
  await rubric.getByLabel("A new rubric line").fill("The limiter must keep a burst allowance");
  await rubric.getByRole("button", { name: "Add line" }).click();
  await expect(rubric.getByRole("listitem")).toContainText(
    "The limiter must keep a burst allowance",
  );
  await expect(rubric).toContainText("No model key is connected, so these lines are skipped");

  // A session's Details says which benchmark it is a case of.
  await page.goto(`/#/p/${org}-main/s/api-${t}`);
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const inDetails = page
    .getByRole("complementary", { name: "Details" })
    .getByRole("region", { name: "Benchmarks" });
  await expect(inDetails).toContainText("A case in");
  await expect(inDetails.getByRole("link", { name: "Add a rate limiter" })).toBeVisible();

  // Another finished session is added by hand, as a new benchmark.
  await approvedSession(page, `${org}-docs`, `log-${t}`, "Changelog", "Tidy the changelog format");
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const add = page
    .getByRole("complementary", { name: "Details" })
    .getByRole("region", { name: "Benchmarks" });
  const addButton = add.getByRole("button", { name: "Add to a benchmark" });
  await expect(addButton).toBeVisible({ timeout: 20_000 });
  await addButton.click();
  await expect(add.getByLabel("Benchmark", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(addButton).toBeFocused();
  await addButton.click();
  await add.getByLabel("Benchmark", { exact: true }).selectOption({ label: "A new benchmark" });
  await expect(add.getByLabel("Name for the new benchmark")).toHaveValue(
    "Tidy the changelog format",
  );
  await add.getByRole("button", { name: "Add this session" }).click();
  await expect(add.getByRole("link", { name: "Tidy the changelog format" })).toBeVisible();

  // The list: both benchmarks, the first with its last run.
  await page.goto(`/#/benchmarks/${org}`);
  await expect(page.getByText(`2 benchmarks in Acme ${t}`)).toBeVisible();
  const listed = page
    .getByRole("region", { name: "Benchmarks", exact: true })
    .getByRole("listitem");
  await expect(listed).toHaveCount(2);
  await expect(listed.filter({ hasText: "Add a rate limiter" })).toContainText(
    "made from recurring work",
  );
  await expect(listed.filter({ hasText: "Add a rate limiter" })).toContainText(
    /Last run .* on scripted-v1: \d of 3 passed/,
  );
  await expect(listed.filter({ hasText: "Tidy the changelog format" })).toContainText(
    "started by Ana",
  );
  await expect(listed.filter({ hasText: "Tidy the changelog format" })).toContainText(
    "Not run yet",
  );

  // Dismissed: it says so, cannot be run, and can be restored.
  await page.goto(benchUrl);
  await page.getByRole("button", { name: "Dismiss the benchmark Add a rate limiter" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Dismissed. It is not run" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Restore the benchmark Add a rate limiter" }).click();
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeVisible();

  // Someone outside the workspace is told nothing of it.
  const other = await browser.newContext();
  const bo = await other.newPage();
  await signIn(bo, "Bo", `bo-${t}`);
  await makeWorkspace(bo, `Beta ${t}`);
  await bo.goto(benchUrl);
  await expect(bo.getByRole("heading", { name: "That benchmark is not here" })).toBeVisible();
  await bo.goto(`/#/benchmarks/${org}`);
  await expect(
    bo.getByRole("heading", { name: "These benchmarks are not yours to read" }),
  ).toBeVisible();
  await expect(bo.getByText("Add a rate limiter")).toHaveCount(0);
  await other.close();
});

test("a member reads a benchmark and is told who runs it", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const t = token();
  const ana = `ana-${t}`;
  const cy = `cy-${t}`;
  const org = `mem-${t}`;
  await signIn(page, "Ana", ana);
  await makeWorkspace(page, `Mem ${t}`);
  await approvedSession(page, `${org}-main`, `one-${t}`, "Parser", "Build the tide table parser");
  // The admin adds it by hand; a member is invited.
  const added = await page.request.post(`/api/benchmarks/${org}/cases?user=${ana}`, {
    data: { sessionId: `one-${t}` },
  });
  expect(added.status()).toBe(201);
  const id = ((await added.json()) as { benchmark: { id: string } }).benchmark.id;
  const invite = (await (
    await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
      data: { role: "member" },
    })
  ).json()) as { token: string };
  expect(
    (
      await page.request.post(`/api/invites/${invite.token}/accept?user=${cy}`, { data: {} })
    ).status(),
  ).toBe(200);

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const phone = await ctx.newPage();
  await signIn(phone, "Cy", cy);
  await phone.goto(`/#/benchmarks/${org}/${id}`);
  await expect(
    phone.getByRole("heading", { level: 1, name: "Build the tide table parser" }),
  ).toBeVisible();
  await expect(phone.getByText("Started by Ana from a finished session.")).toBeVisible();
  await expect(
    phone.getByText("A lead or an admin of the workspace runs and changes a benchmark."),
  ).toBeVisible();
  await expect(phone.getByRole("button", { name: "Run", exact: true })).toHaveCount(0);
  await expect(phone.getByRole("button", { name: /^Dismiss the benchmark/ })).toHaveCount(0);
  await expect(phone.getByRole("region", { name: "Cases" }).getByRole("button")).toHaveCount(0);
  // Nothing on the page is wider than the phone.
  const wide = await phone.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(wide).toBe(false);
  await ctx.close();
});
