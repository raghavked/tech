import { expect, type Page, test } from "@playwright/test";

/**
 * Model providers in the browser, on the server of workspaces (the second pair of
 * playwright.config.ts): an admin connects keys for two providers in Settings → Workspace,
 * picks a model and a default provider, and is refused a custom endpoint that is not https on
 * the public internet; a member reads which providers are connected and never which key; a
 * person outside is told the workspace does not exist. The server has provider calls switched
 * off, so keys are kept unchecked and no provider is asked for its models.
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

test("a workspace connects two providers, picks a default, and is refused a private endpoint; a member reads, an outsider sees nothing", async ({
  page,
  browser,
}) => {
  const t = token();
  const ana = `pana-${t}`;
  const bo = `pbo-${t}`;
  const cy = `pcy-${t}`;
  const company = `Keys ${t}`;
  const org = `keys-${t}`;

  await signIn(page, "Ana", ana);
  await page.getByLabel("Workspace name").fill(company);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
  await page.goto("/#/settings");
  const section = page.locator(`#workspace-${org}`);
  await expect(section.getByRole("heading", { name: `Workspace · ${company}` })).toBeVisible();

  // One row per provider. Nothing is connected, so the first one's form is already open.
  const keys = section.getByRole("list", { name: "Model keys" });
  await expect(keys.getByRole("listitem")).toHaveCount(4);
  const row = (provider: string) => keys.locator(`[data-provider="${provider}"]`);
  await expect(
    section.getByText("Agents here run the demo model, which only acts out"),
  ).toBeVisible();
  await expect(row("anthropic").getByLabel("Anthropic API key")).toBeVisible();
  for (const p of ["openai", "google", "custom"])
    await expect(row(p).getByText("Not connected")).toBeVisible();

  // OpenAI from the keyboard: Connect opens the form with focus in the key field, Escape
  // puts it away and hands focus back.
  const openai = row("openai");
  await openai.getByRole("button", { name: "Connect OpenAI" }).press("Enter");
  const openaiKey = openai.getByLabel("OpenAI API key");
  await expect(openaiKey).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(openaiKey).toHaveCount(0);
  await expect(openai.getByRole("button", { name: "Connect OpenAI" })).toBeFocused();
  await page.keyboard.press("Enter");
  // Something that is not a key: the message is tied to the field, and focus is back in it.
  await openaiKey.fill("nope");
  await openai.getByRole("button", { name: "Connect key" }).click();
  await expect(openai.getByRole("alert")).toContainText("does not look like a key");
  await expect(openaiKey).toHaveAttribute("aria-invalid", "true");
  await expect(openaiKey).toBeFocused();
  const openaiSecret = `sk-proj-${"o".repeat(40)}-${t}`;
  await openaiKey.fill(openaiSecret);
  await openai.getByRole("button", { name: "Connect key" }).click();
  await expect(openai.getByText(`Connected · key ending ${t}`)).toBeVisible();
  // Nobody asked the provider here: kept, not working. It is the workspace's default, being
  // the only one, and the form that was open for Anthropic has closed by itself.
  await expect(openai).toHaveAttribute("data-state", "needs-model");
  await expect(openai.getByText("Default", { exact: true })).toBeVisible();
  await expect(row("anthropic").getByLabel("Anthropic API key")).toHaveCount(0);
  await expect(
    section.getByText("This server has provider calls switched off, so agents run the demo model."),
  ).toBeVisible();
  // The provider could not be asked for its models here, so the id is typed. Focus is on it.
  const model = openai.getByLabel("Model id");
  await expect(model).toBeFocused();
  await model.fill("house-model");
  await openai.getByRole("button", { name: "Save model" }).click();
  await expect(openai).toHaveAttribute("data-state", "unchecked");
  await expect(openai.getByText("Kept, not checked")).toBeVisible();
  await expect(model).toHaveValue("house-model");

  // Anthropic beside it: the default stays with OpenAI until the admin moves it.
  const anthropic = row("anthropic");
  await anthropic.getByRole("button", { name: "Connect Anthropic" }).click();
  const anthropicSecret = `sk-ant-api03-${"a".repeat(40)}-ant${t}`;
  await anthropic.getByLabel("Anthropic API key").fill(anthropicSecret);
  await anthropic.getByRole("button", { name: "Connect key" }).click();
  await expect(anthropic.getByText(`Connected · key ending ${t}`)).toBeVisible();
  await expect(anthropic.getByRole("button", { name: "Check · Anthropic" })).toBeFocused();
  await expect(anthropic.getByText("Default", { exact: true })).toHaveCount(0);
  await anthropic.getByRole("button", { name: "Make Anthropic the default" }).click();
  await expect(page.getByText("Anthropic is now the workspace default.")).toBeVisible();
  await expect(anthropic.getByText("Default", { exact: true })).toBeVisible();
  await expect(openai.getByText("Default", { exact: true })).toHaveCount(0);
  await expect(openai.getByRole("button", { name: "Make OpenAI the default" })).toBeVisible();
  // Each connected provider has its own controls, named for it.
  await expect(section.getByRole("button", { name: "Check · OpenAI" })).toBeVisible();
  await expect(section.getByRole("button", { name: "Disconnect · Anthropic" })).toBeVisible();

  // A custom endpoint here is https on the public internet: plain http and a private host
  // are refused, on the address field, and nothing is kept.
  const custom = row("custom");
  await custom.getByRole("button", { name: "Connect Custom endpoint" }).click();
  await expect(custom.getByText("Here an endpoint is https on the public internet.")).toBeVisible();
  await custom.getByLabel("Name").fill("Our Ollama");
  const url = custom.getByLabel("Base URL");
  await url.fill("http://10.0.0.8:11434/v1");
  await custom.getByLabel("Custom endpoint API key").fill("ollama");
  await custom.getByRole("button", { name: "Connect key" }).click();
  await expect(custom.getByRole("alert")).toContainText("starts with https://");
  await expect(url).toHaveAttribute("aria-invalid", "true");
  await expect(url).toBeFocused();
  await url.fill("https://10.0.0.8:11434/v1");
  await custom.getByRole("button", { name: "Connect key" }).click();
  await expect(custom.getByRole("alert")).toContainText(
    "a private network, which this server does not call",
  );
  await url.fill("https://169.254.169.254/v1");
  await custom.getByRole("button", { name: "Connect key" }).click();
  await expect(custom.getByRole("alert")).toContainText("link-local");
  await custom.getByRole("button", { name: "Cancel" }).click();
  await expect(custom.getByRole("button", { name: "Connect Custom endpoint" })).toBeFocused();
  await expect(custom.getByText("Not connected")).toBeVisible();

  // Disconnecting asks first: focus on the safe answer, Escape takes it, and yes disconnects
  // that provider alone.
  await openai.getByRole("button", { name: "Disconnect · OpenAI" }).click();
  const ask = openai.getByRole("alertdialog", { name: "Disconnect · OpenAI" });
  await expect(ask).toContainText("Agents that ran on it run on the workspace default.");
  await expect(ask.getByRole("button", { name: "Keep it" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(openai.getByRole("button", { name: "Disconnect · OpenAI" })).toBeFocused();

  // No key is ever shown again: not in the page, not in what the server answers.
  for (const secret of [openaiSecret, anthropicSecret])
    await expect(page.locator("body")).not.toContainText(secret);
  const listed = await page.request.get(`/api/workspaces/${org}/providers?user=${ana}`);
  const text = await listed.text();
  expect(text).not.toContain(openaiSecret);
  expect(text).not.toContain(anthropicSecret);
  expect(text).toContain(`"last4":"${t}"`);

  // Bo joins as a member: he reads which providers are connected, not which keys, and has
  // nothing to manage them with.
  const invite = (await (
    await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
      data: { role: "member" },
    })
  ).json()) as { token: string };
  const boPage = await (await browser.newContext()).newPage();
  await signIn(boPage, "Bo", bo);
  expect(
    (await boPage.request.post(`/api/invites/${invite.token}/accept?user=${bo}&name=Bo`)).status(),
  ).toBe(200);
  await boPage.goto("/#/settings");
  await boPage.reload();
  const boSection = boPage.locator(`#workspace-${org}`);
  const boKeys = boSection.getByRole("list", { name: "Model keys" });
  await expect(boKeys.getByRole("listitem")).toHaveCount(2);
  await expect(boKeys.locator('[data-provider="anthropic"]')).toContainText("Connected");
  await expect(boKeys.locator('[data-provider="openai"]')).toContainText("Runs on house-model");
  await expect(boSection.getByText(/key ending/)).toHaveCount(0);
  for (const name of ["Connect", "Check", "Replace", "Disconnect", "Make"])
    await expect(boSection.getByRole("button", { name: new RegExp(`^${name}`) })).toHaveCount(0);
  const asBo = await boPage.request.get(`/api/workspaces/${org}/providers?user=${bo}`);
  expect(await asBo.text()).not.toContain(t);
  expect(
    (
      await boPage.request.put(`/api/workspaces/${org}/providers/openai?user=${bo}`, {
        data: { key: openaiSecret },
      })
    ).status(),
  ).toBe(403);

  // Cy is in no workspace: for her this one does not exist, on every provider route.
  const cyPage = await (await browser.newContext()).newPage();
  await signIn(cyPage, "Cy", cy);
  for (const path of ["providers", "providers/openai", "providers/openai/models"]) {
    const res = await cyPage.request.get(`/api/workspaces/${org}/${path}?user=${cy}`);
    expect(`${path} ${res.status()}`).toBe(`${path} 404`);
  }
  expect(
    (
      await cyPage.request.put(`/api/workspaces/${org}/providers?user=${cy}`, {
        data: { default: "openai" },
      })
    ).status(),
  ).toBe(404);
});
