import { expect, type Page, test } from "@playwright/test";

/**
 * Spend limits typed as money in the browser (docs/26_governance.md), on the server of
 * workspaces (the second pair of playwright.config.ts): an admin sets a limit in dollars for
 * the workspace, a team and one person; the card says the figure is an estimate and names the
 * model that has no known price, which no money limit holds; requiring a token limit beside a
 * money limit is refused with the reason while one is missing; and a member reads the money
 * limit that is their own.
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

test("an admin sets limits in dollars, sees what a money limit does not hold, and a member reads their own", async ({
  page,
  browser,
  request,
}) => {
  const t = token();
  const ana = `ana-m${t}`;
  const bo = `bo-m${t}`;
  const org = `coin-${t}`;

  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(`Coin ${t}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();

  // An agent does a turn on the demo model, which has no list price.
  await page.goto(`/#/p/${org}-main/s/first-${t}`);
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(`Build a widget ${t}`);
  await box.press("Enter");
  await expect(page.getByLabel("Conversation")).toContainText("Done: plan", { timeout: 45_000 });

  await page.goto(`/#/settings?workspace=${org}`);
  const card = page.locator(`#money-${org}`);
  await expect(card.getByRole("heading", { name: "Limits in money" })).toBeVisible();
  await expect(card).toContainText("an estimate, not your provider's bill");
  await expect(card.getByText("No limit is set in money.")).toBeVisible();

  // What is not an amount is said on the field that holds it.
  await card.getByLabel("Dollars a day").fill("lots");
  await card.getByRole("button", { name: "Set limit" }).click();
  await expect(card.getByRole("alert")).toHaveText(
    "An amount is dollars and cents, like 50 or 12.50. Leave it empty for no limit.",
  );
  await expect(card.getByLabel("Dollars a day")).toBeFocused();
  await expect(card.getByLabel("Dollars a day")).toHaveAttribute("aria-invalid", "true");
  await card.getByLabel("Dollars a day").fill("");
  await card.getByRole("button", { name: "Set limit" }).click();
  await expect(card.getByRole("alert")).toHaveText(
    "Give an amount for the day, the month, or both.",
  );

  // The workspace: fifty dollars a month, in place of a token limit.
  await card.getByLabel("Dollars a month").fill("50");
  await card.getByRole("button", { name: "Set limit" }).click();
  await expect(page.getByText("The money limit for The workspace was set.")).toBeVisible();
  const limits = card.getByRole("list", { name: "Limits set in money" });
  await expect(limits.locator("li", { hasText: "The workspace" })).toContainText(
    "$50.00 a month, by estimated cost at list price",
  );
  await expect(card.getByLabel("Dollars a day")).toBeFocused();

  // The model the turn ran on has no known price: the card names it and says what holds it.
  const unpriced = card.getByRole("list", { name: "Not held by a money limit" });
  await expect(unpriced).toContainText("scripted");
  await expect(unpriced).toContainText("tokens this month");
  await expect(card).toContainText("A money limit does not hold them; a token limit does.");
  // So by estimate nothing was spent against the fifty dollars.
  await expect(limits.locator("li", { hasText: "The workspace" })).toContainText(
    "Estimated so far: nothing today, nothing this month.",
  );

  // Requiring a token limit beside every money limit is refused while one is missing.
  const too = card.getByLabel("Require a token limit beside every money limit");
  await too.click();
  await expect(card.getByRole("alert")).toHaveText(
    "This workspace requires a token limit beside every money limit. The workspace has a money limit for the month and no token limit for it. Set the token limit, or stop requiring one.",
  );
  await expect(too).not.toBeChecked();

  // A team and one person.
  await card.getByLabel("Limit for", { exact: true }).selectOption("teams");
  await expect(card.getByLabel("Team", { exact: true })).toContainText("General");
  await card.getByLabel("Dollars a day").fill("5");
  await card.getByRole("button", { name: "Set limit" }).click();
  await expect(limits.locator("li", { hasText: "General" })).toContainText("$5.00 a day");
  await card.getByLabel("Limit for", { exact: true }).selectOption("people");
  await card.getByLabel("Find a person").fill("Ana");
  await expect(card.getByLabel("Person", { exact: true })).toContainText("Ana");
  await card.getByLabel("Dollars a day").fill("1.50");
  await card.getByRole("button", { name: "Set limit" }).click();
  await expect(limits.locator("li", { hasText: "Ana" })).toContainText("$1.50 a day");
  // Every person: what a member has unless a limit is their own.
  await card.getByLabel("Limit for", { exact: true }).selectOption("person");
  await card.getByLabel("Dollars a day").fill("2");
  await card.getByRole("button", { name: "Set limit" }).click();
  await expect(limits.locator("li", { hasText: "Every person" })).toContainText("$2.00 a day");
  await expect(limits.locator("li")).toHaveCount(4);

  // On a phone the card does not run off the page.
  await page.setViewportSize({ width: 390, height: 800 });
  await card.scrollIntoViewIfNeeded();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Removed again: the team's limit goes, the others stay.
  await card.getByRole("button", { name: "Remove the money limit for General" }).click();
  await expect(page.getByText("The money limit for General was removed.")).toBeVisible();
  await expect(limits.locator("li")).toHaveCount(3);

  // Bo, a member, reads the money limit that is his own and sets none.
  const made = await request.post(`/api/workspaces/${org}/invites?user=${ana}`, { data: {} });
  const { token: link } = (await made.json()) as { token: string };
  expect(
    (await request.post(`/api/invites/${link}/accept?user=${bo}&name=Bo`, { data: {} })).status(),
  ).toBe(200);
  const boPage = await (await browser.newContext()).newPage();
  await signIn(boPage, "Bo", bo, `/#/settings?workspace=${org}`);
  const mine = boPage.locator(`#money-${org}`);
  await expect(mine).toContainText(
    "Your limit in money: $2.00 a day, by estimated cost at list price.",
  );
  await expect(mine.getByRole("button", { name: "Set limit" })).toHaveCount(0);
  await boPage.context().close();
});
