import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

/**
 * Code at the provider and a connected document beside the chat, in the browser
 * (docs/21_network_and_guard.md, docs/23_work_panel.md).
 *
 * On a server of workspaces (the second pair of playwright.config.ts): an admin turns on code
 * at the provider, a member cannot, the agent's run is in the stream and in the Work panel, and
 * a person outside is told nothing. The provider is the scripted stand-in: nothing is run.
 *
 * On a server one organisation runs (the first pair): a person's agent reads a document
 * through their own connector, a stub MCP server this file runs on 127.0.0.1. The person opens
 * it beside the conversation and asks about a passage; a second person, who does not have that
 * connector, is shown no such document.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173);
const API_PORT = Number(process.env.HENOSIS_SMOKE_API_PORT ?? 7730);
const STORE = join(
  process.cwd(),
  API_PORT === 7730 ? "../../store-web-smoke" : `../../store-web-smoke-${API_PORT}`,
);

test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-4);

async function signIn(page: Page, name: string, userId: string, path = "/") {
  await page.goto(path);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
}

const conversation = (page: Page) => page.getByLabel("Conversation");
const composer = (page: Page) => page.getByLabel("Directive", { exact: true });
const workButton = (page: Page) => page.getByRole("button", { name: "Work", exact: true });
const panel = (page: Page) => page.getByRole("complementary", { name: "Work", exact: true });

async function steer(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(conversation(page)).toContainText(text);
}

/** Nothing on the page is wider than the window. */
async function fits(page: Page) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over).toBeLessThanOrEqual(1);
}

test.describe("code at the provider, on a server of workspaces", () => {
  test.use({ baseURL: `http://127.0.0.1:${WEB_PORT + 1}` });

  test("an admin turns it on, a member cannot, the run is in the stream and the Work panel, and nobody outside is told", async ({
    page,
    browser,
  }) => {
    const t = token();
    const ana = `ana-pc-${t}`;
    const bo = `bo-pc-${t}`;
    const cy = `cy-pc-${t}`;
    const company = `Codeco ${t}`;
    const org = `codeco-${t}`;

    await signIn(page, "Ana", ana);
    await expect(page.getByText("Signed in as Ana")).toBeVisible();
    await page.getByLabel("Workspace name").fill(company);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();

    // Off until an admin turns it on: the agent says it could not run the code, and why.
    await page.goto(`/#/p/${org}-main/s/before-${t}`);
    await expect(composer(page)).toBeVisible();
    await steer(page, "Run code: print(6 * 7)");
    await expect(conversation(page)).toContainText(
      "This workspace has not turned on code at the provider",
      { timeout: 45_000 },
    );

    // Settings, Workspace, Network: the row says where the code runs and what does not rule it.
    await page.goto("/#/settings");
    const card = page.locator(`#network-${org}`);
    const row = card.locator("[data-provider-code]");
    await expect(row).toContainText("Code at the provider");
    await expect(row).toContainText(
      "The code runs at the provider, under the provider's network rules, outside this workspace's list of allowed hosts. Nothing runs on this server.",
    );
    await expect(row).toContainText("Nobody is asked before it runs");
    const off = row.getByRole("button", { name: "Off", exact: true });
    const on = row.getByRole("button", { name: "On", exact: true });
    await expect(off).toHaveAttribute("aria-pressed", "true");
    // By keyboard: focus the choice, press it, and focus stays on it.
    await on.focus();
    await page.keyboard.press("Enter");
    await expect(on).toHaveAttribute("aria-pressed", "true");
    await expect(on).toBeFocused();
    await expect(row).toHaveAttribute("data-provider-code", "on");
    await expect(page.getByText("Agents may run code at the provider now.")).toBeVisible();

    // A member reads the setting and cannot change it, in the page or over the API.
    const made = await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
      data: { role: "member" },
    });
    const invite = (await made.json()) as { token: string };
    const boContext = await browser.newContext();
    const boPage = await boContext.newPage();
    await signIn(boPage, "Bo", bo, `/#/join/${invite.token}`);
    await boPage.getByRole("button", { name: "Join", exact: true }).click();
    await expect(boPage.getByRole("navigation", { name: "Sidebar" })).toContainText(company);
    await boPage.goto("/#/settings");
    const boRow = boPage.locator(`#network-${org} [data-provider-code]`);
    await expect(boRow).toContainText("An admin of the workspace chooses this.");
    await expect(boRow.getByRole("button")).toHaveCount(0);
    const refused = await boPage.request.put(`/api/workspaces/${org}/network?user=${bo}`, {
      data: { providerCode: false },
    });
    expect(refused.status()).toBe(403);
    await boContext.close();

    // The agent runs the code at the provider: the stream says where, with the code and the output.
    await page.goto(`/#/p/${org}-main/s/after-${t}`);
    await expect(composer(page)).toBeVisible();
    await steer(page, "Run code: print(6 * 7)");
    await expect(conversation(page)).toContainText("Done: the code printed 42", {
      timeout: 45_000,
    });
    const step = conversation(page).getByText("Ran code at the demo stand-in: print(6 * 7)");
    await expect(step).toBeVisible();

    // The Work panel lists the run beside the files; it opens as the code and what it printed.
    await workButton(page).click();
    const runs = panel(page).getByRole("region", { name: "Code run at the provider" });
    const run = runs.getByRole("button", { name: /^print\(6 \* 7\), turn 1, ran$/ });
    await expect(run).toBeVisible();
    await run.focus();
    await page.keyboard.press("Enter");
    await expect(panel(page)).toContainText(
      "This code ran in a sandbox at the demo stand-in, in turn 1. It did not run on this server",
    );
    await expect(panel(page).getByRole("region", { name: "Code", exact: true })).toHaveText(
      "print(6 * 7)",
    );
    await expect(panel(page).getByRole("region", { name: "Output", exact: true })).toHaveText("42");
    await expect(panel(page)).toContainText("Nobody approved this before it ran");
    await expect(page).toHaveURL(/file=%2Fcode%2F/);
    await panel(page).getByRole("button", { name: "Files", exact: true }).first().click();
    await expect(runs).toBeVisible();

    // The audit trail has the admin's act and the run.
    await page.goto(`/#/audit/${org}`);
    await expect(page.locator(".audit-rows")).toContainText(
      "Agents may run code in the model provider's own sandbox",
    );
    await expect(page.locator(".audit-rows")).toContainText(`after-${t} · turn 1`);

    // A person of another workspace is told nothing of the setting.
    const outside = await page.request.get(`/api/workspaces/${org}/network?user=${cy}`);
    expect(outside.status()).toBe(404);

    // On a phone the row and the run still fit.
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto("/#/settings");
    await expect(page.locator(`#network-${org} [data-provider-code]`)).toBeVisible();
    await fits(page);
  });
});

test.describe("what a connector returned, in the audit view", () => {
  test.use({ baseURL: `http://127.0.0.1:${WEB_PORT + 1}` });

  /**
   * A server of workspaces refuses every address inside its own network, so no connector this
   * file could run is reachable from it, and the one-organisation pair has no admin to read a
   * trail. The server's side (what a row holds, and that it holds no content) is tested in
   * packages/server/test/connected.test.ts. Here the server's own answer is given one more
   * field, of the shape those tests pin, and the page is checked for how it draws it.
   */
  test("the detail of a run lists each call's count and names, and says they are never content", async ({
    page,
  }) => {
    const t = token();
    const ana = `ana-rt-${t}`;
    const org = `retco-${t}`;
    const session = `find-${t}`;
    await signIn(page, "Ana", ana);
    await page.getByLabel("Workspace name").fill(`Retco ${t}`);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
    await page.goto(`/#/p/${org}-main/s/${session}`);
    await expect(composer(page)).toBeVisible();
    await steer(page, `Build a finder ${t}`);
    await expect(conversation(page)).toContainText("Done: plan", { timeout: 45_000 });

    await page.route(`**/api/governance/${org}/audit?*`, async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as {
        rows: {
          kind: string;
          sessionId: string | null;
          returned?: unknown;
          touched: { connectors: string[] };
          counts: { connectorsRead: number };
        }[];
      };
      for (const row of body.rows)
        if (row.kind === "turn" && row.sessionId === session) {
          // As the server counts two reads of a connector called Drive.
          row.touched.connectors = ["Drive"];
          row.counts.connectorsRead = 2;
          row.returned = [
            {
              connector: "Drive",
              tool: "drive.search",
              count: 50,
              ids: [
                "File 0 · https://docs.example.com/d/f0",
                "File 1 · https://docs.example.com/d/f1",
              ],
            },
            {
              connector: "Drive",
              tool: "drive.read_doc",
              count: 1,
              ids: ["Q3 plan · https://docs.example.com/d/q3-plan"],
            },
          ];
        }
      await route.fulfill({ response: answer, json: body });
    });
    await page.goto(`/#/audit/${org}`);
    const turnRow = page.locator(".audit-rows > li").filter({ hasText: `${session} · turn 1` });
    await turnRow.getByRole("button", { name: /Show what it touched and changed/ }).click();
    const detail = turnRow.getByRole("region", { name: "What Ana's agent did" });
    await expect(detail).toContainText("What connectors returned");
    await expect(detail).toContainText("drive.search: 50 items");
    await expect(detail).toContainText("File 0 · https://docs.example.com/d/f0");
    await expect(detail).toContainText("2 of 50 named. A call keeps 20 names at most.");
    await expect(detail).toContainText("drive.read_doc: 1 item");
    await expect(detail).toContainText(
      "Names and addresses only, never what a document says. An address is kept without its query.",
    );
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(detail).toContainText("drive.search: 50 items");
    await fits(page);
  });
});

test.describe("a connected document, on a server one organisation runs", () => {
  let mcp: Server;
  let MCP_PORT = 0;
  const PLAN = [
    "# Q3 plan",
    "",
    "Ship the importer by August.",
    "",
    "- Owner: Dana",
    "- Budget: forty thousand",
    "",
  ].join("\n");

  test.beforeAll(async () => {
    // A library as an MCP server: one tool that only reads, and answers with an embedded resource.
    mcp = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method: string;
        };
        if (req.headers.authorization !== "Bearer lib-token-5678") {
          res.writeHead(401).end();
          return;
        }
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const answer = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        };
        if (msg.method === "initialize")
          return answer({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "Library" },
          });
        if (msg.method === "tools/list")
          return answer({
            tools: [
              {
                name: "read_page",
                description: "Read one page of the library.",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          });
        return answer({
          content: [
            { type: "text", text: "The page follows." },
            {
              type: "resource",
              resource: {
                uri: "https://library.example.com/pages/q3-plan?sig=signed",
                title: "Q3 plan",
                mimeType: "text/markdown",
                text: PLAN,
              },
            },
          ],
        });
      });
    });
    await new Promise<void>((done) => mcp.listen(0, "127.0.0.1", done));
    MCP_PORT = (mcp.address() as AddressInfo).port;
    // As test/connectors.spec.ts does: name the one inside address this organisation's agents
    // may reach, adding to what the document already holds.
    mkdirSync(STORE, { recursive: true });
    const file = join(STORE, "policy.json");
    const doc = existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as { egress?: { default?: { hosts?: string[] } } })
      : {};
    const hosts = [...(doc.egress?.default?.hosts ?? []), `127.0.0.1:${MCP_PORT}`].slice(-20);
    writeFileSync(
      file,
      JSON.stringify({ ...doc, egress: { ...doc.egress, default: { mode: "allowlist", hosts } } }),
    );
  });
  test.afterAll(async () => {
    await new Promise<void>((done) => mcp.close(() => done()));
  });

  test("a person opens what their connector returned beside the conversation and asks about a passage; a person without the connector is shown no such document", async ({
    page,
    browser,
  }) => {
    const t = token();
    const dana = `dana-cd-${t}`;
    const eli = `eli-cd-${t}`;
    const session = `e2e-cd-${t}`;
    await signIn(page, "Dana", dana);
    await expect(page.getByText("Signed in as Dana")).toBeVisible();

    // Dana adds a connector of her own.
    await page.goto("/#/settings");
    const card = page.locator("#your-connectors-default");
    await card.getByLabel("Name").fill("Library");
    await card.getByLabel("Address").fill(`http://127.0.0.1:${MCP_PORT}/library`);
    await card.getByLabel("Token, when it asks for one").fill("lib-token-5678");
    await card.getByLabel("Token, when it asks for one").press("Enter");
    await expect(
      card.getByRole("list", { name: "Your connectors" }).getByRole("listitem").first(),
    ).toContainText("Connected");

    // Her agent reads a page through it.
    await page.goto(`/#/p/default/s/${session}`);
    await expect(composer(page)).toBeVisible();
    await steer(page, "Read the page in Library");
    await expect(conversation(page)).toContainText("Dana's Library answered:", {
      timeout: 45_000,
    });
    // The agent was handed the document's text, not only told that a resource came back.
    await expect(conversation(page)).toContainText("Ship the importer by August.");

    // The Work panel lists the document beside the files, with where it came from.
    await workButton(page).click();
    const read = panel(page).getByRole("region", { name: "Read through connectors" });
    const row = read.getByRole("button", { name: /^Q3 plan, read through Dana's Library/ });
    await expect(row).toBeVisible();
    await expect(read).toContainText(
      "They are not the documents themselves and do not change when the documents do.",
    );
    await row.focus();
    await page.keyboard.press("Enter");

    // The document: what the connector returned, rendered as the panel renders a document,
    // with its source and a sentence that says what this view is and is not.
    await expect(panel(page)).toContainText(
      "This is what Dana's Library returned when the agent read it",
    );
    await expect(panel(page)).toContainText("not the document in its own editor");
    await expect(panel(page)).toContainText("It came from a personal connector");
    await expect(panel(page).getByRole("link", { name: "Open the source" })).toHaveAttribute(
      "href",
      "https://library.example.com/pages/q3-plan?sig=signed",
    );
    const article = panel(page).getByRole("article");
    await expect(article.getByRole("heading", { name: "Q3 plan" })).toBeVisible();
    await expect(article.getByRole("listitem").first()).toContainText("Owner: Dana");
    // It is read-only: nothing offers to edit it.
    await expect(panel(page).getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(/file=%2Fconnected%2F[0-9a-f]{64}/);
    const link = page.url();

    // A passage is asked about, as with the session's own documents; it cannot be changed.
    await article.getByText("Ship the importer by August.").click({ clickCount: 3 });
    const bar = panel(page).getByRole("group", { name: "The selected passage" });
    await expect(bar).toContainText(/^line 3/);
    await expect(bar.getByRole("button", { name: "Change this" })).toHaveCount(0);
    await bar.getByRole("button", { name: "Ask about this" }).click();
    await expect(composer(page)).toBeFocused();
    await expect(composer(page)).toHaveValue(
      /^About Q3 plan \(read through Dana's Library\), line 3:\n> Ship the importer by August\.\n\n$/,
    );
    await composer(page).fill("");

    // Eli is in the same organisation and does not have Dana's Library: no row, and the link
    // to the document shows a sentence and none of its text.
    const eliContext = await browser.newContext();
    const eliPage = await eliContext.newPage();
    await signIn(eliPage, "Eli", eli);
    await expect(eliPage.getByText("Signed in as Eli")).toBeVisible();
    await eliPage.goto(`/#/p/default/s/${session}`);
    await expect(composer(eliPage)).toBeVisible();
    await expect(conversation(eliPage)).toContainText(
      "From Dana's Library, which is not shared with you.",
    );
    await workButton(eliPage).click();
    await expect(
      panel(eliPage).getByRole("region", { name: "Read through connectors" }),
    ).toHaveCount(0);
    await eliPage.goto(link.replace(/^https?:\/\/[^/]+/, ""));
    await expect(panel(eliPage)).toContainText("This document does not exist for you.");
    await expect(eliPage.locator("body")).not.toContainText("Ship the importer");
    await expect(eliPage.locator("body")).not.toContainText("Q3 plan");
    const hash = /connected%2F([0-9a-f]{64})/.exec(link)?.[1] ?? "";
    const direct = await eliPage.request.get(
      `/api/projects/default/sessions/${session}/connected/${hash}?user=${eli}`,
    );
    expect(direct.status()).toBe(404);
    await eliContext.close();

    // On a phone the panel is a sheet: the same link opens the document over the stream.
    await page.setViewportSize({ width: 390, height: 800 });
    await page.reload();
    const sheet = page.getByRole("dialog", { name: "Work", exact: true });
    await expect(sheet.getByRole("heading", { name: "Q3 plan" })).toBeVisible();
    await expect(sheet).toContainText("not the document in its own editor");
    await fits(page);
  });
});
