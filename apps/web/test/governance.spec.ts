import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

/**
 * Governance in the browser (docs/26_governance.md), on the server of workspaces (the second
 * pair of playwright.config.ts): an admin reads the audit trail of what an agent did, checks
 * the log, exports the query, caps a person's spend and sees a turn stop at the limit, sets a
 * retention, exports the workspace and deletes a session; a member reads their own spend and
 * no trail; somebody outside is told the workspace does not exist.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 1;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string, path = "/") {
  await page.goto(path);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
}

test("an admin reads the audit trail, caps spend, exports the workspace and deletes a session", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const t = token();
  const ana = `ana-g${t}`;
  const bo = `bo-g${t}`;
  const org = `gov-${t}`;
  const session = `widget-${t}`;

  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(`Gov ${t}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();

  // An agent does some work: it writes a plan, a module and a test.
  await page.goto(`/#/p/${org}-main/s/${session}`);
  const box = page.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(`Build a widget ${t}`);
  await box.press("Enter");
  const talk = page.getByLabel("Conversation");
  await expect(talk).toContainText("Done: plan", { timeout: 45_000 });

  // Settings, Workspace, Data leads to the trail.
  await page.goto("/#/settings");
  const data = page.locator(`#data-${org}`);
  await expect(data.getByRole("heading", { name: "Data" })).toBeVisible();
  await data.getByRole("link", { name: "Open the audit trail" }).click();
  await expect(page).toHaveURL(new RegExp(`#/audit/${org}$`));
  await expect(page.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();
  await expect(page.getByText("Admins read the whole workspace.")).toBeVisible();

  // One row for the turn: which agent, who asked, where. Its detail lists what it changed.
  const rows = page.locator(".audit-rows > li");
  const turnRow = rows.filter({ hasText: `${session} · turn 1` });
  await expect(turnRow).toHaveCount(1);
  await expect(turnRow).toContainText("Ana's agent");
  await expect(turnRow).toContainText("Session agent · scripted-v1");
  const open = turnRow.getByRole("button", { name: /Show what it touched and changed/ });
  await open.click();
  const detail = turnRow.getByRole("region", { name: "What Ana's agent did" });
  await expect(detail).toContainText("PLAN.md");
  await expect(detail).toContainText("Demo model");
  await expect(detail).toContainText("Files written");
  await expect(detail).toContainText(/branch main, events \d+ to \d+/);
  await expect(detail.locator("code").first()).toHaveText(/^[0-9a-f]{64}$/);
  await expect(detail.getByRole("link", { name: "Open the session at this turn" })).toHaveAttribute(
    "href",
    `#/p/${org}-main/s/${session}?turn=1`,
  );
  // The server hashes the log again.
  await detail.getByRole("button", { name: "Verify this log" }).click();
  await expect(detail.getByRole("status")).toContainText("The log is intact");
  // Escape closes the detail and hands focus back to its row.
  await detail.getByRole("button", { name: "Verify this log" }).focus();
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  await expect(open).toBeFocused();
  await page.getByRole("button", { name: "Verify all" }).click();
  await expect(page.getByText("1 of 1 logs are intact.")).toBeVisible();

  // A filter that matches nothing says so, and clears.
  await page.getByLabel("Agent", { exact: true }).selectOption("council");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Nothing matches these filters.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(turnRow).toHaveCount(1);
  await page.getByLabel("Changed something").check();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(turnRow).toHaveCount(1);

  // The query as a CSV file.
  const [csv] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export CSV" }).click(),
  ]);
  expect(csv.suggestedFilename()).toBe(`audit-${org}.csv`);
  const csvText = readFileSync(await csv.path(), "utf8");
  expect(csvText.split("\r\n")[0]).toContain("when,kind,agent,provider,model,asked_by");
  expect(csvText).toContain("PLAN.md");

  // Spend limits: each person gets 100 tokens a day, which Ana is already past.
  await page.goto("/#/settings");
  const spend = page.locator(`#spend-${org}`);
  await expect(spend.getByRole("heading", { name: "Spend limits" })).toBeVisible();
  const perDay = spend.getByLabel("Each person, tokens per day");
  await perDay.fill("lots");
  await spend.getByRole("button", { name: "Save limits" }).click();
  await expect(spend.getByRole("alert")).toContainText("A limit is a number of tokens");
  await expect(perDay).toBeFocused();
  await expect(perDay).toHaveAttribute("aria-invalid", "true");
  await perDay.fill("100");
  await spend.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByText("Limits saved.")).toBeVisible();
  await expect(spend.getByText("At the limit").first()).toBeVisible();
  await expect(perDay).toHaveValue("100");

  // Her next turn stops with the sentence, and nothing runs after it.
  await page.goto(`/#/p/${org}-main/s/${session}`);
  await expect(box).toBeVisible();
  await box.fill("Add a README");
  await box.press("Enter");
  await expect(talk).toContainText(
    "Ana has reached today's limit of 100 tokens. An admin can raise it in Settings, Workspace.",
    { timeout: 45_000 },
  );

  // Retention: a plain sentence of what will be deleted, and the workspace as one archive.
  await page.goto("/#/settings");
  await expect(data.getByText("Sessions are kept until somebody deletes them.")).toBeVisible();
  const days = data.getByLabel("Delete sessions after");
  await days.fill("0");
  await data.getByRole("button", { name: "Save", exact: true }).click();
  await expect(data.getByRole("alert")).toContainText("Retention is a whole number of days");
  await days.fill("30");
  await data.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    data.getByText("A session is deleted 30 days after its last event", { exact: false }),
  ).toBeVisible();
  await expect(data.getByText(/The next sweep is around \d\d:\d\d UTC\./)).toBeVisible();
  const [zip] = await Promise.all([
    page.waitForEvent("download"),
    data.getByRole("button", { name: "Export workspace" }).click(),
  ]);
  expect(zip.suggestedFilename()).toMatch(
    new RegExp(`^henosis-${org}-\\d{4}-\\d\\d-\\d\\d\\.zip$`),
  );
  const archive = readFileSync(await zip.path());
  expect(archive.subarray(0, 2).toString("latin1")).toBe("PK");
  const listing = archive.toString("latin1");
  expect(listing).toContain(`sessions/${org}-main/${session}/log.json`);
  expect(listing).toContain("audit/audit.csv");
  await expect(page.getByText("The workspace export is in your downloads.")).toBeVisible();

  // Bo joins as a member: his own spend, no export, no trail.
  const made = await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
    data: { role: "member" },
  });
  const invite = ((await made.json()) as { token: string }).token;
  const boContext = await browser.newContext();
  const boPage = await boContext.newPage();
  await signIn(boPage, "Bo", bo, `/#/join/${invite}`);
  await boPage.getByRole("button", { name: "Join", exact: true }).click();
  await expect(boPage).toHaveURL(new RegExp(`#/p/${org}-main$`));
  await boPage.goto("/#/settings");
  const boSpend = boPage.locator(`#spend-${org}`);
  await expect(boSpend.getByRole("heading", { name: "Your spend" })).toBeVisible();
  await expect(boSpend).toContainText("0 of 100 today");
  await expect(boSpend.getByRole("button", { name: "Save limits" })).toHaveCount(0);
  const boData = boPage.locator(`#data-${org}`);
  await expect(boData.getByText("An admin exports the workspace.")).toBeVisible();
  await expect(boData.getByRole("button", { name: "Export workspace" })).toHaveCount(0);
  await expect(boData.getByRole("link", { name: "Open the audit trail" })).toHaveCount(0);
  await boPage.goto(`/#/audit/${org}`);
  await expect(boPage.getByRole("heading", { name: "For admins and leads" })).toBeVisible();
  await expect(boPage.locator(".audit-rows")).toHaveCount(0);
  expect((await boPage.request.get(`/api/governance/${org}/export.zip?user=${bo}`)).status()).toBe(
    403,
  );
  // Somebody outside the workspace is told it does not exist, on every route.
  for (const path of ["", "/audit", "/audit.csv", "/spend", "/retention", "/export.zip"])
    expect(
      (await boPage.request.get(`/api/governance/${org}${path}?user=cy-g${t}`)).status(),
      path,
    ).toBe(404);
  await boContext.close();

  // An admin deletes the session from its Details, with its id typed.
  await page.goto(`/#/p/${org}-main/s/${session}`);
  await expect(box).toBeVisible();
  await page.getByRole("button", { name: "Details" }).first().click();
  const drawer = page.getByRole("region", { name: "Data" });
  await expect(drawer.getByRole("link", { name: "Open the audit trail" })).toHaveAttribute(
    "href",
    `#/audit/${org}?session=${session}`,
  );
  const ask = drawer.getByRole("button", { name: "Delete this session" });
  await ask.click();
  const dialog = drawer.getByRole("alertdialog", { name: "Delete session" });
  const typed = dialog.getByLabel("The session's id");
  await expect(typed).toBeFocused();
  // Escape puts the question away and hands focus back.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(ask).toBeFocused();
  await ask.click();
  await typed.fill("something else");
  await expect(dialog.getByRole("button", { name: "Delete session" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await typed.fill(session);
  await dialog.getByRole("button", { name: "Delete session" }).click();
  await expect(page).toHaveURL(new RegExp(`#/p/${org}-main$`));
  await expect(page.getByText("The session was deleted.")).toBeVisible();

  // The trail still says the runs happened; the names are gone and the delete is a row.
  await page.goto(`/#/audit/${org}?session=${session}`);
  await expect(page.getByLabel("Session", { exact: true })).toHaveValue(session);
  await expect(rows.filter({ hasText: "Deletion" })).toHaveCount(1);
  const kept = rows.filter({ hasText: "Session agent" }).last();
  await expect(kept).toContainText("Deleted");
  await kept.getByRole("button").click();
  const gone = kept.getByRole("region");
  await expect(gone).toContainText("Deleted by");
  await expect(gone).toContainText("The names are gone and the row stays.");
  await expect(gone).not.toContainText("PLAN.md");
  await expect(gone.locator("code").first()).toHaveText(/^[0-9a-f]{64}$/);
  // The other rows of the workspace are a filter away: the settings that changed, the export.
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(rows.filter({ hasText: "Workspace export" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Spend limits changed" })).toHaveCount(1);
});

test("the audit trail on a phone: stacked rows, filters behind a button", async ({ page }) => {
  test.setTimeout(120_000);
  const t = token();
  const ana = `ana-p${t}`;
  const org = `phone-${t}`;
  const session = `note-${t}`;
  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(`Phone ${t}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
  await page.goto(`/#/p/${org}-main/s/${session}`);
  const box = page.getByLabel("Directive", { exact: true });
  await expect(box).toBeVisible();
  await box.fill(`Build a counter ${t}`);
  await box.press("Enter");
  await expect(page.getByLabel("Conversation")).toContainText("Done: plan", { timeout: 45_000 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/audit/${org}`);
  const row = page.locator(".audit-rows > li").filter({ hasText: `${session} · turn 1` });
  await expect(row).toHaveCount(1);
  // Nothing is wider than the phone.
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(wide).toBeLessThanOrEqual(0);
  const box390 = await row.boundingBox();
  expect(box390?.width ?? 999).toBeLessThanOrEqual(390);
  // The filters wait behind their button.
  const toggle = page.getByRole("button", { name: "Filters", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByLabel("Destination")).toBeHidden();
  await toggle.click();
  await expect(page.getByLabel("Destination")).toBeVisible();
  await page.getByLabel("Destination").fill("nowhere.example");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Nothing matches these filters.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Filters (1)" })).toBeVisible();
});
