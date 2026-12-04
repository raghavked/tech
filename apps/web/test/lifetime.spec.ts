import { expect, type Page, test } from "@playwright/test";

/**
 * Settings, Workspace, Data, "What waits on people", on a server of workspaces (the second
 * pair of playwright.config.ts). An admin gives an approval or a plan nobody answers a
 * lifetime in hours, or none; a member reads the sentence; nobody outside the workspace is
 * told anything.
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

test("an admin sets how long an unanswered approval waits, and a member reads it", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `ana-l${t}`;
  const bo = `bo-l${t}`;
  const org = `life-${t}`;
  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(`Life ${t}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();

  await page.goto("/#/settings");
  const card = page.locator(`#lifetime-${org}`);
  await expect(card.getByRole("heading", { name: "What waits on people" })).toBeVisible();
  // Off by default, said in a sentence.
  await expect(
    card.getByText("Off. An approval or a plan waits until somebody answers it."),
  ).toBeVisible();
  const hours = card.getByLabel("An approval or a plan nobody answers expires after");
  await expect(hours).toHaveValue("");
  // What is not a number of hours is refused beside the field, which keeps the focus.
  await hours.fill("soon");
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText(
    "A lifetime is a whole number of hours from 1 to 8,760.",
  );
  await expect(hours).toBeFocused();
  await expect(hours).toHaveAttribute("aria-invalid", "true");
  // Reached and saved with the keyboard alone.
  await hours.fill("72");
  await hours.press("Enter");
  await expect(
    card.getByText(
      "On. An approval or a plan nobody has answered after 72 hours expires. Nothing is approved by it.",
    ),
  ).toBeVisible();
  await expect(hours).toHaveValue("72");
  // It is kept: the page read again says the same.
  await page.reload();
  await expect(page.locator(`#lifetime-${org}`).getByLabel(/expires after/)).toHaveValue("72");
  // The act is a row of the audit trail.
  const trail = (await (
    await page.request.get(`/api/governance/${org}/audit?agent=admin&user=${ana}`)
  ).json()) as { rows: { outcome: string; note: string }[] };
  expect(trail.rows.find((r) => r.outcome === "lifetime set")?.note).toContain(
    "expires after 72 hours",
  );

  // A member reads the sentence and has no field to set it.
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
  const boCard = boPage.locator(`#lifetime-${org}`);
  await expect(boCard.getByText("An admin of the workspace sets this.")).toBeVisible();
  await expect(
    boCard.getByText(/^On\. An approval or a plan nobody has answered after 72 hours/),
  ).toBeVisible();
  await expect(boCard.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  expect(
    (
      await boPage.request.put(`/api/governance/${org}/lifetime?user=${bo}`, {
        data: { hours: 1 },
      })
    ).status(),
  ).toBe(403);
  // Somebody outside the workspace is told it does not exist.
  expect((await boPage.request.get(`/api/governance/${org}/lifetime?user=cy-l${t}`)).status()).toBe(
    404,
  );
  await boContext.close();

  // Emptied, nothing expires again.
  await page
    .locator(`#lifetime-${org}`)
    .getByLabel(/expires after/)
    .fill("");
  await page.locator(`#lifetime-${org}`).getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page
      .locator(`#lifetime-${org}`)
      .getByText("Off. An approval or a plan waits until somebody answers it."),
  ).toBeVisible();
});
