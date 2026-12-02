import { expect, type Page, test } from "@playwright/test";

/**
 * Built-in accounts in the browser (the third pair of playwright.config.ts: a server of
 * workspaces with HENOSIS_AUTH=accounts): a person makes an account with an email and a
 * password, makes a workspace, signs out and in again, and a colleague joins by an invitation
 * link by making an account of their own.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173) + 2;
test.use({ baseURL: `http://127.0.0.1:${WEB_PORT}` });
test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-5);
const PASSWORD = "a long enough password";

const password = (page: Page) => page.getByLabel("Password", { exact: true });
const submit = (page: Page, name: string) =>
  page.locator("form.acct").getByRole("button", { name, exact: true }).first();

/** The session token this browser holds, as the app keeps it. */
const sessionOf = (page: Page) =>
  page.evaluate(
    () =>
      (JSON.parse(localStorage.getItem("henosis.identity") ?? "{}") as { token?: string }).token,
  );

test("a person makes an account and a workspace, signs out and in again, and a colleague joins by link", async ({
  page,
  browser,
}) => {
  const t = token();
  const company = `Orbit ${t}`;
  const anaEmail = `ana-${t}@orbit.test`;
  const boEmail = `bo-${t}@orbit.test`;

  // The sign-in page says how people sign in here, and says nothing of codes: no mailer.
  await page.goto("/");
  await expect(page.getByText("Sign in with your email and password.")).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveAttribute("autocomplete", "username");
  await expect(password(page)).toHaveAttribute("autocomplete", "current-password");
  await expect(page.getByText(/code/i)).toHaveCount(0);
  // A lost password, where nothing is mailed: the plain sentence about who can reset it.
  await page.getByRole("button", { name: "Forgot your password?" }).click();
  await expect(page.getByRole("status")).toHaveText("Ask whoever runs this server to reset it.");

  // Create account: the other state of the same form, focus in its first field.
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByLabel("Your name")).toBeFocused();
  await expect(page.getByLabel("Email")).toHaveAttribute("autocomplete", "email");
  await expect(password(page)).toHaveAttribute("autocomplete", "new-password");
  await expect(page.getByText("At least 10 characters.")).toHaveCount(1);
  // Nothing typed: the message is tied to the field that lacks, and focus is in it.
  await submit(page, "Create account").click();
  await expect(page.getByRole("alert")).toHaveText("Give your name.");
  await expect(page.getByLabel("Your name")).toBeFocused();
  await expect(page.getByLabel("Your name")).toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Your name").fill("Ana");
  await page.getByLabel("Email").fill(anaEmail);
  await password(page).fill("short");
  await submit(page, "Create account").click();
  await expect(page.getByRole("alert")).toHaveText("A password is at least 10 characters.");
  await expect(password(page)).toBeFocused();
  // The toggle shows what was typed, and hides it again.
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(password(page)).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide password" }).click();
  await expect(password(page)).toHaveAttribute("type", "password");
  // The email itself is not a password: the server's own sentence, on the same field.
  await password(page).fill(anaEmail);
  await submit(page, "Create account").click();
  await expect(page.getByRole("alert")).toHaveText("Your email cannot be your password.");
  await expect(password(page)).toHaveAttribute("aria-invalid", "true");
  await password(page).fill(PASSWORD);
  await submit(page, "Create account").click();

  // Signed in, on an empty server of workspaces: the next step asks for her workspace.
  await expect(page.getByText("Signed in as Ana")).toBeVisible();
  await expect(page.getByText(anaEmail)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your workspace" })).toBeVisible();
  // No mailer: nothing asks her for a code.
  await expect(page.getByText(/six-digit/)).toHaveCount(0);
  await page.getByLabel("Workspace name").fill(company);
  await page.getByRole("button", { name: "Create workspace" }).click();
  const rail = page.getByRole("navigation", { name: "Sidebar" });
  await expect(rail.getByRole("button", { name: /Ana/ })).toContainText(`${company} · admin`);
  const first = (await sessionOf(page)) as string;
  expect(first).toMatch(/^[\w-]{43}$/);
  const mine = await page.request.get("/api/workspaces", {
    headers: { authorization: `Bearer ${first}` },
  });
  const org = ((await mine.json()) as { workspaces: { id: string }[] }).workspaces[0]?.id as string;
  expect(org).toBeTruthy();

  // Settings, Account: the name she goes by changes everywhere she is named.
  await page.goto("/#/settings");
  const account = page.locator("#account");
  await expect(account.getByRole("heading", { name: "Account" })).toBeVisible();
  await account.getByLabel("Your name").fill("Ana Moreau");
  await account.getByRole("button", { name: "Save" }).click();
  await expect(account.getByRole("status")).toHaveText("Saved.");
  await expect(rail.getByRole("button", { name: /Ana Moreau/ })).toBeVisible();
  // A wrong current password is said on that field, and nothing changes.
  await account.getByLabel("Current password").fill("not her password");
  await account.getByLabel("New password").fill("another long password");
  await account.getByRole("button", { name: "Change password" }).click();
  await expect(account.getByRole("alert")).toHaveText("That is not your current password.");
  await expect(account.getByLabel("Current password")).toBeFocused();

  // Sign out: the session ends on the server too, not only in this browser.
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByText("Sign in with your email and password.")).toBeVisible();
  await expect
    .poll(async () =>
      (
        await page.request.get("/api/me", { headers: { authorization: `Bearer ${first}` } })
      ).status(),
    )
    .toBe(401);

  // In again: a wrong password and an email nobody has are the one sentence, on the password.
  await page.goto("/");
  await page.getByLabel("Email").fill(anaEmail);
  await password(page).fill("not her password");
  await submit(page, "Sign in").click();
  await expect(page.getByRole("alert")).toHaveText("That email and password do not match.");
  await expect(password(page)).toBeFocused();
  await page.getByLabel("Email").fill(`nobody-${t}@orbit.test`);
  await submit(page, "Sign in").click();
  await expect(page.getByRole("alert")).toHaveText("That email and password do not match.");
  await page.getByLabel("Email").fill(anaEmail);
  await password(page).fill(PASSWORD);
  await submit(page, "Sign in").click();
  await expect(rail.getByRole("button", { name: /Ana Moreau/ })).toContainText(
    `${company} · admin`,
  );
  const second = (await sessionOf(page)) as string;
  expect(second).not.toBe(first);

  // An invitation link for Bo, who has no account yet.
  const made = await page.request.post(`/api/workspaces/${org}/invites`, {
    headers: { authorization: `Bearer ${second}` },
    data: {},
  });
  const invite = ((await made.json()) as { token: string }).token;
  const boContext = await browser.newContext();
  const boPage = await boContext.newPage();
  await boPage.goto(`/#/join/${invite}`);
  await expect(
    boPage.getByRole("status").filter({ hasText: "Sign in to accept the invitation." }),
  ).toBeVisible();
  // The email that already has an account says so, plainly; then his own.
  await boPage.getByRole("button", { name: "Create account" }).click();
  await boPage.getByLabel("Your name").fill("Bo");
  await boPage.getByLabel("Email").fill(anaEmail);
  await password(boPage).fill(PASSWORD);
  await submit(boPage, "Create account").click();
  await expect(boPage.getByRole("alert")).toHaveText(
    "That email already has an account. Sign in instead.",
  );
  await expect(boPage.getByLabel("Email")).toBeFocused();
  await boPage.getByLabel("Email").fill(boEmail);
  await submit(boPage, "Create account").click();
  // He lands back on the invitation, and joins.
  await expect(boPage.getByRole("heading", { name: `Join ${company}?` })).toBeVisible();
  await boPage.getByRole("button", { name: "Join", exact: true }).click();
  const boRail = boPage.getByRole("navigation", { name: "Sidebar" });
  await expect(boRail.getByRole("button", { name: /Bo/ })).toContainText(`${company} · member`);

  // Someone with an account and no invitation reads nothing of the workspace.
  const cy = await page.request.post("/api/account/signup", {
    data: { name: "Cy", email: `cy-${t}@elsewhere.test`, password: PASSWORD },
  });
  const cyToken = ((await cy.json()) as { token: string }).token;
  const outside = { headers: { authorization: `Bearer ${cyToken}` } };
  expect((await page.request.get(`/api/workspaces/${org}`, outside)).status()).toBe(404);
  expect(await (await page.request.get("/api/workspaces", outside)).text()).not.toContain(company);

  // Sign out everywhere: Ana's session here ends, and so would any other of hers.
  await page.goto("/#/settings");
  await account.getByRole("button", { name: "Sign out everywhere" }).click();
  await expect(page.getByText("Sign in with your email and password.")).toBeVisible();
  expect(
    (
      await page.request.get("/api/me", { headers: { authorization: `Bearer ${second}` } })
    ).status(),
  ).toBe(401);
  // Bo's session is his own and is untouched.
  await boPage.reload();
  await expect(boRail.getByRole("button", { name: /Bo/ })).toContainText(`${company} · member`);
  await boContext.close();
});

test("a first day on a phone: the key card says where a key is made, Settings names no server commands, and New session opens on screen", async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const t = token();
  await page.goto("/");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByLabel("Your name").fill("Cy");
  await page.getByLabel("Email").fill(`cy-${t}@kiln.test`);
  await password(page).fill(PASSWORD);
  await submit(page, "Create account").click();
  await page.getByLabel("Workspace name").fill(`Kiln ${t}`);
  await page.getByRole("button", { name: "Create workspace" }).click();

  // "New session" from anywhere is a link ending in ?new=1. On a phone the form it opens sits
  // below the first screen: it is brought on screen with the caret in its title, so the first
  // box a person meets is not the project's direction.
  const newSession = page.locator('a[href$="?new=1"]').first();
  await expect(newSession).toBeAttached();
  const href = (await newSession.getAttribute("href")) as string;
  await page.goto(`/${href}`);
  const title = page.getByLabel("Title", { exact: true });
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport();

  // Settings, on a server this person does not run.
  await page.goto("/#/settings");
  const anthropic = page.locator('[data-provider="anthropic"]').first();
  const where = anthropic.getByRole("link", { name: "console.anthropic.com" });
  await expect(where).toHaveAttribute("href", "https://console.anthropic.com/settings/keys");
  await expect(where).toHaveAttribute("target", "_blank");
  // The surfaces that are not running say so without commands only the server's operator can run.
  await expect(page.getByText("Not set up on this server.").first()).toBeVisible();
  await expect(page.getByText(/henosis slack|HENOSIS_SMTP_URL|henosis github/)).toHaveCount(0);
  await context.close();
});
