import { expect, type Page, test } from "@playwright/test";

/**
 * Directory sync and the sealing key in the browser, on the server of workspaces with built-in
 * accounts (the third pair of playwright.config.ts): an admin makes a provisioning token that
 * is shown once, an identity provider's calls push two people and a group, the card says who
 * is in and who waits, a group is mapped to a team's leads, the row of a person the directory
 * manages says so, and a revoked token is refused.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 2;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-5);
const PASSWORD = "a long enough password";
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";

async function signUp(page: Page, name: string, email: string, company: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page
    .locator("form.acct")
    .getByRole("button", { name: "Create account", exact: true })
    .first()
    .click();
  await page.getByLabel("Workspace name").fill(company);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("navigation", { name: "Sidebar" })).toContainText(company);
}

const sessionOf = (page: Page) =>
  page.evaluate(
    () =>
      (JSON.parse(localStorage.getItem("henosis.identity") ?? "{}") as { token?: string }).token,
  );

test("an admin sets up directory sync: a token shown once, people and a group pushed, a group mapped, a token revoked", async ({
  page,
}) => {
  const t = token();
  const company = `Helix ${t}`;
  await signUp(page, "Ana", `ana-${t}@helix.test`, company);
  const ana = (await sessionOf(page)) as string;
  const mine = await page.request.get("/api/workspaces", {
    headers: { authorization: `Bearer ${ana}` },
  });
  const org = ((await mine.json()) as { workspaces: { id: string }[] }).workspaces[0]?.id as string;

  // Bo has an account already; the directory will know him by its id.
  const made = await page.request.post("/api/account/signup", {
    data: { name: "Bo", email: `bo-${t}@helix.test`, password: PASSWORD },
  });
  const bo = (await made.json()) as { token: string; account: { id: string } };
  expect(bo.account.id).toBeTruthy();
  const boHeaders = { authorization: `Bearer ${bo.token}` };
  const before = await page.request.get("/api/workspaces", { headers: boHeaders });
  expect(((await before.json()) as { workspaces: unknown[] }).workspaces).toHaveLength(0);

  await page.goto(`/#/settings?workspace=${org}`);
  const card = page.locator(`#directory-${org}`);
  await expect(card.getByRole("heading", { name: "Directory sync" })).toBeVisible();
  await expect(card.getByText("Nothing has been pushed yet.")).toBeVisible();
  await expect(card.getByText("No token yet.")).toBeVisible();
  const url = await card.getByLabel("SCIM base URL").inputValue();
  expect(url).toBe(`http://127.0.0.1:${WEB_PORT}/api/scim/v2`);

  // The token: made by the form, shown once, focus on it, ready to copy.
  await card.getByLabel("Label").fill("Okta");
  await card.getByRole("button", { name: "Make a token" }).click();
  const field = card.getByLabel("The token. It is shown once: copy it now.");
  await expect(field).toBeFocused();
  const scim = await field.inputValue();
  expect(scim).toMatch(/^hscim_[\w-]{40,}$/);
  await expect(card.getByRole("list", { name: "Provisioning tokens" })).toContainText("Okta");
  await expect(card.getByRole("list", { name: "Provisioning tokens" })).toContainText(
    "Made by Ana",
  );

  // The identity provider's calls, with the token as the bearer.
  const idp = { authorization: `Bearer ${scim}`, "content-type": "application/scim+json" };
  const push = async (path: string, data: unknown) => {
    const res = await page.request.post(`${url}${path}`, { headers: idp, data });
    expect(res.status()).toBe(201);
    return (await res.json()) as { id: string };
  };
  const boUser = await push("/Users", {
    schemas: [USER],
    userName: `bo-${t}@helix.test`,
    externalId: bo.account.id,
    displayName: "Bo Diaz",
    active: true,
  });
  await push("/Users", {
    schemas: [USER],
    userName: `cy-${t}@helix.test`,
    displayName: "Cy Okafor",
    active: true,
  });
  await push("/Groups", {
    schemas: [GROUP],
    displayName: "Platform",
    members: [{ value: boUser.id }],
  });
  // Bo is in the workspace at his next request, with no invitation; Cy has not signed in.
  const after = await page.request.get("/api/workspaces", { headers: boHeaders });
  expect(((await after.json()) as { workspaces: { id: string }[] }).workspaces[0]?.id).toBe(org);

  await page.reload();
  // The token is not shown a second time.
  await expect(card.getByLabel("The token. It is shown once: copy it now.")).toHaveCount(0);
  await expect(card.locator('[data-directory="counts"]')).toHaveText(
    "2 pushed by the directory: 1 in the workspace, 1 waiting for their first sign-in, 0 deactivated or gone.",
  );
  const people = card.getByRole("list", { name: "People the directory pushed" });
  await expect(people).toContainText("Cy Okafor");
  await expect(people).toContainText("Waiting for first sign-in");
  await card.getByLabel("Show").selectOption("member");
  await expect(people).toContainText("Bo Diaz");
  await expect(people).not.toContainText("Cy Okafor");

  // The group is a team; an admin makes it name the team's leads instead.
  const groups = card.getByRole("list", { name: "Groups" });
  await expect(groups).toContainText("Platform");
  await expect(groups).toContainText("1 person");
  await expect(card.getByLabel("The team Platform names")).toContainText("Platform");
  await card.getByLabel("What Platform names").selectOption("leads");
  await expect(page.getByText("Platform was mapped.")).toBeVisible();
  await expect(card.getByLabel("What Platform names")).toHaveValue("leads");
  // Naming the admins is asked first, and can be put away with Escape.
  await card.getByLabel("What Platform names").selectOption("admins");
  const ask = card.getByRole("alertdialog", { name: "Admins of the workspace" });
  await expect(ask).toContainText("Make the one person of Platform admins of the workspace?");
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(card.getByLabel("What Platform names")).toHaveValue("leads");

  // Bo's row in the members says who manages him, and offers no Remove.
  const members = page.getByRole("list", { name: "People", exact: true });
  const boRow = members.locator(`li[data-member="${bo.account.id}"]`);
  await expect(boRow).toContainText("Managed by directory sync");
  await expect(boRow.getByRole("button", { name: "Remove" })).toHaveCount(0);
  const anaRow = members.locator("li", { hasText: "Ana" }).first();
  await expect(anaRow).toBeVisible();
  await expect(anaRow).not.toContainText("Managed by directory sync");
  // His place in the team is the directory's too.
  const teams = page.locator(`#teams-${org}`);
  await expect(teams.locator(`li[data-person="${bo.account.id}"]`)).toContainText(
    "from the directory",
  );

  // The sealing key: one line an admin reads under the keys.
  const sealing = page.locator(`#sealing-${org}`);
  await expect(sealing.getByRole("heading", { name: "Sealing key" })).toBeVisible();
  await expect(sealing).toContainText("is kept beside the store, on the server's own disk.");

  // On a phone the card does not run off the page.
  await page.setViewportSize({ width: 390, height: 800 });
  await card.scrollIntoViewIfNeeded();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Revoked: asked first, then the identity provider is refused from its next request.
  await card.getByRole("button", { name: /^Revoke Okta made on/ }).click();
  const revoke = card.getByRole("alertdialog", { name: "Revoke" });
  await expect(revoke).toContainText("Revoke Okta?");
  await revoke.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("The token was revoked.")).toBeVisible();
  await expect(card.getByText("No token yet.")).toBeVisible();
  const refused = await page.request.get(`${url}/Users`, { headers: idp });
  expect(refused.status()).toBe(401);
});
