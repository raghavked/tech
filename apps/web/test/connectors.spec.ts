import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

/**
 * Connectors in the browser (docs/24_connectors.md).
 *
 * On a server one organisation runs (the first pair of playwright.config.ts): a person adds a
 * connector of their own, a stub MCP server this file runs on 127.0.0.1, and their agent reads
 * from it. A second person joins: the connector is set aside, said once, and what it returned
 * is never on the second person's page. They leave and it is back.
 *
 * On a server of workspaces (the second pair): an admin adds a connector for everyone, its
 * host joins the allowed list in the same step, a member reads the card, and a person outside
 * is told nothing.
 */
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173);
const API_PORT = Number(process.env.HENOSIS_SMOKE_API_PORT ?? 7730);
/** The folder the one-organisation server keeps its documents in (playwright.config.ts). */
const STORE = join(
  process.cwd(),
  API_PORT === 7730 ? "../../store-web-smoke" : `../../store-web-smoke-${API_PORT}`,
);

test.describe.configure({ timeout: 120_000 });

const token = () => Date.now().toString(36).slice(-4);
const SECRET = "the offer is 91k";

async function signIn(page: Page, name: string, userId: string, path = "/") {
  await page.goto(path);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("User id").fill(userId);
  await page.getByRole("button", { name: "Continue" }).click();
}

const conversation = (page: Page) => page.getByLabel("Conversation");

async function steer(page: Page, text: string) {
  const box = page.getByLabel("Directive", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(conversation(page)).toContainText(text);
}

async function details(page: Page) {
  if ((await page.getByRole("complementary", { name: "Details" }).count()) === 0)
    await page.getByRole("button", { name: "Details", exact: true }).click();
  return page.getByRole("complementary", { name: "Details" });
}

test.describe("on a server one organisation runs", () => {
  let mcp: Server;
  let MCP_PORT = 0;
  const calls: string[] = [];

  test.beforeAll(async () => {
    // A mailbox as an MCP server: one tool that only reads, behind a bearer token.
    mcp = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method: string;
        };
        if (req.headers.authorization !== "Bearer mail-token-1234") {
          res.writeHead(401).end();
          return;
        }
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const answer = (result: unknown) => {
          // An event stream, as a streamable HTTP server may answer.
          res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s" });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`,
          );
        };
        if (msg.method === "initialize")
          return answer({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "Mailbox" },
          });
        if (msg.method === "tools/list")
          return answer({
            tools: [
              {
                name: "latest_message",
                description: "The newest message in the inbox.",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          });
        calls.push(msg.method);
        return answer({
          content: [{ type: "text", text: `From HR: ${SECRET}. Reply by Friday.` }],
        });
      });
    });
    await new Promise<void>((done) => mcp.listen(0, "127.0.0.1", done));
    MCP_PORT = (mcp.address() as AddressInfo).port;
    // What whoever runs this server would do with `henosis serve --allow 127.0.0.1:<port>`:
    // name the one inside address the organisation's agents may reach (test/network.spec.ts
    // does the same for its page; each adds to what the document already holds).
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

  test("a person adds their own connector and their agent reads from it; when someone without it joins it is set aside and its content is not on their page; it comes back when they leave", async ({
    page,
    browser,
  }) => {
    const t = token();
    const ana = `ana-cn-${t}`;
    const bo = `bo-cn-${t}`;
    const session = `e2e-cn-${t}`;
    await signIn(page, "Cleo", ana);
    await expect(page.getByText("Signed in as Cleo")).toBeVisible();

    // Settings, Your connectors: empty, then one sentence per mistake, then the connector.
    await page.goto("/#/settings");
    const card = page.locator("#your-connectors-default");
    await expect(card.getByRole("heading", { name: "Your connectors" })).toBeVisible();
    await expect(card).toContainText("You have no connector of your own.");
    await card.getByRole("button", { name: "Add connector" }).click();
    await expect(card.getByRole("alert")).toHaveText("Give the connector a name.");
    await expect(card.getByLabel("Name")).toBeFocused();
    await card.getByLabel("Name").fill("Mailbox");
    await card.getByLabel("Address").fill("ftp://127.0.0.1/mailbox");
    await card.getByLabel("Address").press("Enter");
    await expect(card.getByRole("alert")).toHaveText("A connector's address starts with https://.");
    await card.getByLabel("Address").fill(`http://127.0.0.1:${MCP_PORT}/mailbox`);
    await card.getByLabel("Token, when it asks for one").fill("mail-token-1234");
    await card.getByLabel("Token, when it asks for one").press("Enter");
    const row = card.getByRole("list", { name: "Your connectors" }).getByRole("listitem").first();
    await expect(row).toContainText("Mailbox");
    await expect(row).toContainText("Connected");
    await expect(row).toContainText(`127.0.0.1:${MCP_PORT} · token ending 1234 · added by Cleo`);
    // The token is never on the page again.
    await expect(card).not.toContainText("mail-token-1234");
    await expect(card.getByLabel("Token, when it asks for one")).toHaveValue("");
    // Its tools: what the agent calls it by, that it only reads, and a switch.
    await row.getByText("1 tool", { exact: true }).click();
    const tools = row.getByRole("list", { name: "Tools of Mailbox" });
    await expect(tools).toContainText("mailbox.latest_message");
    await expect(tools).toContainText("reads");
    await expect(
      tools.getByRole("checkbox", { name: "Offer mailbox.latest_message to agents" }),
    ).toBeChecked();
    // Shared with nobody yet: one box per person of the organisation, and focus stays on it.
    const share = row.getByRole("group", { name: "Shared with" });
    const lee = share.getByRole("checkbox", { name: "Lee" });
    await expect(lee).not.toBeChecked();
    await lee.click();
    await expect(lee).toBeChecked();
    await expect(lee).toBeFocused();
    await lee.click();
    await expect(lee).not.toBeChecked();
    // Remove is asked once more: the safe answer has focus, Escape takes it, focus returns.
    await row.getByRole("button", { name: "Remove Mailbox" }).click();
    const ask = row.getByRole("alertdialog", { name: "Remove Mailbox? Its token is forgotten." });
    await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(ask).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Remove Mailbox" })).toBeFocused();

    // Cleo, alone in her session, asks for her mail: the agent reads it and says what it says.
    await page.goto(`/#/p/default/s/${session}`);
    await expect(page.getByLabel("Directive", { exact: true })).toBeVisible();
    await steer(page, "Read the latest message in Mailbox");
    await expect(conversation(page)).toContainText(`Cleo's Mailbox answered: From HR: ${SECRET}`, {
      timeout: 45_000,
    });
    expect(calls).toEqual(["tools/call"]);
    const anaDetails = await details(page);
    const using = anaDetails.getByRole("region", { name: "Connectors" });
    await expect(using).toContainText("1 in use");
    await expect(using.getByRole("list", { name: "Connectors in use" })).toContainText(
      "Cleo's Mailbox",
    );

    // Bram joins. The session says so once; his page holds a sentence where the content was.
    const boContext = await browser.newContext();
    const boPage = await boContext.newPage();
    await signIn(boPage, "Bram", bo);
    await expect(boPage.getByText("Signed in as Bram")).toBeVisible();
    await boPage.goto(`/#/p/default/s/${session}`);
    await expect(boPage.getByLabel("Directive", { exact: true })).toBeVisible();
    const aside = "Bram joined. Cleo's Mailbox is set aside while Bram is here.";
    await expect(conversation(page)).toContainText(aside);
    await expect(conversation(boPage)).toContainText(aside);
    await expect(conversation(boPage)).toContainText(
      "From Cleo's Mailbox, which is not shared with you.",
    );
    await expect(conversation(boPage)).not.toContainText(SECRET);
    await expect(conversation(page).getByText(aside)).toHaveCount(1);
    // Both Details say what is set aside and why.
    await expect(using).toContainText("0 in use · 1 set aside");
    const boDetails = await details(boPage);
    await expect(boDetails.getByRole("list", { name: "Connectors set aside" })).toContainText(
      "Cleo's Mailbox is set aside while Bram is here: it is not shared with Bram.",
    );
    // Over HTTP too: the export Bram downloads does not hold it, and Cleo's does.
    const boExport = await boPage.request.get(`/api/sessions/${session}/export.md?user=${bo}`);
    expect(await boExport.text()).not.toContain("From HR");
    expect(await boExport.text()).toContain("From Cleo's Mailbox, which is not shared with you.");
    const anaExport = await page.request.get(`/api/sessions/${session}/export.md?user=${ana}`);
    expect(await anaExport.text()).toContain("From HR");

    // Asked what it said while Bram is here, the agent does not repeat it and does not read again.
    await steer(page, "What did the message in Mailbox say?");
    const refusal =
      "That came from Cleo's Mailbox, which is not shared with everyone here, so I cannot use it or repeat it now. Cleo can share it, or I can ask Cleo for you.";
    await expect(conversation(page)).toContainText(refusal, { timeout: 45_000 });
    await expect(conversation(boPage)).toContainText(refusal, { timeout: 45_000 });
    await expect(conversation(boPage)).not.toContainText(SECRET);
    expect(calls).toEqual(["tools/call"]);

    // Bram leaves: the connector is back, said once.
    await boContext.close();
    await expect(conversation(page)).toContainText("Bram left. Cleo's Mailbox is back.", {
      timeout: 20_000,
    });
    await expect(using).toContainText("1 in use");
    await expect(using).not.toContainText("set aside");
  });
});

test.describe("on a server of workspaces", () => {
  test.use({ baseURL: `http://127.0.0.1:${WEB_PORT + 1}` });

  test("an admin adds a connector for everyone and its host joins the allowed list; a member reads the card; nobody outside is told anything", async ({
    page,
    browser,
  }) => {
    const t = token();
    const ana = `ana-${t}`;
    const bo = `bo-${t}`;
    const cy = `cy-${t}`;
    const company = `Connco ${t}`;
    const org = `connco-${t}`;
    const host = `tracker-${t}.example.test`;

    await signIn(page, "Ana", ana);
    await expect(page.getByText("Signed in as Ana")).toBeVisible();
    await page.getByLabel("Workspace name").fill(company);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("button", { name: /^General/ })).toBeVisible();
    await page.goto("/#/settings");
    const card = page.locator(`#connectors-${org}`);
    await expect(card.getByRole("heading", { name: "Connectors" })).toBeVisible();
    await expect(card).toContainText("No connector yet. Agents cannot act in the team's tools.");

    // The server's own network cannot be a connector here: the sentence is the firewall's.
    await card.getByLabel("Name").fill("Tracker");
    await card.getByLabel("Address").fill("https://127.0.0.1/mcp");
    await card.getByRole("button", { name: "Add connector" }).click();
    await expect(card.getByRole("alert")).toHaveText(
      "127.0.0.1 is a loopback address. Addresses inside the server's own network are never reachable from a workspace.",
    );
    // A token is not sent in the clear from the hosted service.
    await card.getByLabel("Address").fill(`http://${host}/mcp`);
    await card.getByLabel("Address").press("Enter");
    await expect(card.getByRole("alert")).toHaveText(
      "A connector's address starts with https://, so its token is not sent in the clear.",
    );

    // Added: its host is on the network list in the same step, and the page says so.
    await card.getByLabel("Address").fill(`https://${host}/mcp`);
    await card.getByLabel("Token, when it asks for one").fill("trk-secret-token-9876");
    await card.getByRole("button", { name: "Add connector" }).click();
    await expect(
      page.getByText(`Tracker is added. ${host} was added to the allowed hosts.`),
    ).toBeVisible();
    const row = card.getByRole("list", { name: "Connectors" }).getByRole("listitem").first();
    await expect(row).toContainText("Tracker");
    await expect(row).toContainText(`${host} · token ending 9876 · added by Ana`);
    await expect(card).not.toContainText("trk-secret-token-9876");
    // Nothing answers at that address: the row says so in a sentence, and Check asks again.
    await expect(row).toContainText("Not answering");
    await expect(row).toContainText(`The connector at ${host} did not answer`);
    await expect(row).toContainText("Its tools are not known yet. Check it once it answers.");
    await row.getByRole("button", { name: "Check Tracker" }).click();
    await expect(row).toContainText("Not answering");
    await expect(row.getByRole("button", { name: "Check Tracker" })).toBeFocused();
    const network = page.locator(`#network-${org}`);
    await page.reload();
    await expect(network.getByRole("list", { name: "Allowed hosts" })).toContainText(host);

    // Bo, a member, reads the card and changes nothing.
    const made = await page.request.post(`/api/workspaces/${org}/invites?user=${ana}`, {
      data: { role: "member" },
    });
    const invite = (await made.json()) as { token: string };
    const boContext = await browser.newContext();
    const boPage = await boContext.newPage();
    await signIn(boPage, "Bo", bo, `/#/join/${invite.token}`);
    await expect(boPage.getByRole("heading", { name: `Join ${company}?` })).toBeVisible();
    await boPage.getByRole("button", { name: "Join", exact: true }).click();
    await expect(boPage.getByRole("navigation", { name: "Sidebar" })).toContainText(company);
    await boPage.goto("/#/settings");
    const boCard = boPage.locator(`#connectors-${org}`);
    await expect(boCard).toContainText("Tracker");
    await expect(boCard).toContainText("An admin of the workspace adds connectors.");
    await expect(boCard.getByLabel("Address")).toHaveCount(0);
    await expect(boCard.getByRole("button", { name: "Remove Tracker" })).toHaveCount(0);
    // Bo has a card of his own, where he may add one for himself.
    await expect(boPage.locator(`#your-connectors-${org}`).getByLabel("Address")).toBeVisible();

    // Cy, outside the workspace, is told it does not exist, whatever he asks.
    const outside = await browser.newContext();
    const cyPage = await outside.newPage();
    await signIn(cyPage, "Cy", cy);
    await expect(cyPage.getByText("Signed in as Cy")).toBeVisible();
    const list = (await (
      await page.request.get(`/api/workspaces/${org}/connectors?user=${ana}`)
    ).json()) as { connectors: { id: string }[] };
    const id = list.connectors[0]?.id ?? "";
    for (const [method, path, data] of [
      ["get", `/api/workspaces/${org}/connectors`, undefined],
      [
        "post",
        `/api/workspaces/${org}/connectors`,
        { name: "X", url: "https://x.example.test/mcp", scope: "personal" },
      ],
      ["post", `/api/workspaces/${org}/connectors/${id}/check`, {}],
      ["put", `/api/workspaces/${org}/connectors/${id}`, { tools: {} }],
      ["delete", `/api/workspaces/${org}/connectors/${id}`, undefined],
    ] as const) {
      const res = await cyPage.request[method](`${path}?user=${cy}`, data ? { data } : {});
      expect([method, res.status()]).toEqual([method, 404]);
      expect(await res.text()).not.toContain(host);
    }

    // The admin removes it: asked once more, then gone, and the card is empty again.
    await row.getByRole("button", { name: "Remove Tracker" }).click();
    await card
      .getByRole("alertdialog", { name: "Remove Tracker? Its token is forgotten." })
      .getByRole("button", { name: "Remove" })
      .click();
    await expect(card).toContainText("No connector yet. Agents cannot act in the team's tools.");
    await boContext.close();
    await outside.close();
  });
});
