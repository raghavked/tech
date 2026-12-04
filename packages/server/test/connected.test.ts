/**
 * A connected document beside the chat (src/connectedDocs.ts; docs/23_work_panel.md) and what
 * a connector returned in the audit trail (src/audit.ts; docs/26_governance.md). The
 * connectors are a stub MCP server this file runs on 127.0.0.1, in the shapes a Drive and a
 * Notion connector answer in: an embedded resource, and a JSON object with a text and a link.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBlobStore } from "@henosis/kernel";
import type { ConnectedDocument, ReturnedItems, ToolResult } from "@henosis/protocol";
import {
  defaultTools,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
} from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUDIT_CSV_COLUMNS, type AuditRow } from "../src/audit.js";
import { CONNECTED_DOC_LIMIT, type ConnectedView, keepDocuments } from "../src/connectedDocs.js";
import type { ConnectorsListing } from "../src/connectorsApi.js";
import { HenosisServer } from "../src/server.js";
import { MirrorStore, type PgPool, PostgresStore } from "../src/store/index.js";
import { type Harness, harness, Socket } from "./harness.js";

const DRIVE_TOKEN = "drv-live-0123456789abcdef-TAIL";
const NOTES_TOKEN = "nts-ana-private-token-7c7c";
const PLAN_TEXT =
  "# Q3 plan\n\nShip the importer by August.\n\n- Owner: Ana\n- Budget: SECRET-BUDGET-40k\n";
const NOTE_TEXT = "Offer for Ana: SECRET-RAISE-91k. Reply by Friday.";
const SIGNED = "https://docs.example.com/d/q3-plan?sig=SIGNED-URL-CREDENTIAL#top";

/** Two connectors on one stub: a drive at /drive and a person's notes at /notes. */
function mcpStub() {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = req.url ?? "";
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const token = path === "/drive" ? DRIVE_TOKEN : NOTES_TOKEN;
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const answer = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      const tool = (name: string, description: string) => ({
        name,
        description,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      });
      if (msg.method === "initialize")
        return answer({
          protocolVersion: "2025-06-18",
          capabilities: {},
          serverInfo: { name: path },
        });
      if (msg.method === "tools/list")
        return answer({
          tools:
            path === "/drive"
              ? [
                  tool("read_doc", "Read one document."),
                  tool("read_long", "Read a very long document."),
                  tool("search", "Search the drive."),
                ]
              : [tool("read_note", "Read a note.")],
        });
      const name = msg.params?.name;
      // An embedded MCP resource: the text, and where the document lives.
      if (name === "read_doc")
        return answer({
          content: [
            { type: "text", text: "Here is the document." },
            {
              type: "resource",
              resource: {
                uri: SIGNED,
                title: "Q3 plan",
                mimeType: "text/markdown",
                text: PLAN_TEXT,
              },
            },
          ],
        });
      if (name === "read_long")
        return answer({
          content: [
            {
              type: "resource",
              resource: {
                uri: "https://docs.example.com/d/long",
                title: "The long one",
                text: "x".repeat(CONNECTED_DOC_LIMIT + 5000),
              },
            },
          ],
        });
      // A list of fifty results, by name and address: nothing here is a document's text.
      if (name === "search")
        return answer({
          content: [{ type: "text", text: "50 results" }],
          structuredContent: {
            results: Array.from({ length: 50 }, (_, i) => ({
              id: `f${i}`,
              title: `File ${i}`,
              url: `https://docs.example.com/d/f${i}?sig=SIGNED-URL-CREDENTIAL`,
            })),
          },
        });
      // A JSON object with a text and a link, as a Notion connector answers.
      return answer({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: "note-1",
              title: "Offer notes",
              url: "https://notes.example.com/ana/offer",
              content: NOTE_TEXT,
            }),
          },
        ],
      });
    });
  });
  return {
    listen: () =>
      new Promise<number>((done) =>
        server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)),
      ),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** A session model that calls the one tool the goal names ("call drive.read_doc"), once. */
const model: Model = {
  name: "scripted-v1",
  async complete(req: ModelRequest): Promise<ModelResponse> {
    const asked = (req.intent.goal?.text ?? "").match(/\bcall ([a-z0-9-]+\.[a-z_]+)\b/i)?.[1];
    if (!asked) return new ScriptedModel().complete(req);
    if (req.transcript.length > 0 || req.history.length > 0)
      return { text: "Read it.\nDONE", toolCalls: [], done: true };
    return {
      text: "Reading.",
      toolCalls: [{ id: `t${req.turn}`, name: asked, args: {}, risk: "read" }],
      done: false,
    };
  },
};

const say = (s: Socket, text: string) =>
  s.send({ type: "directive", input: { text, mode: "steer" } });
const turnEnded = (s: Socket) =>
  s.wait(() => s.events().find((e) => e.kind === "agent.turn.ended"), 8000);
const resultsOf = (s: Socket): ToolResult[] =>
  s
    .events()
    .filter((e) => e.kind === "agent.tool.completed")
    .map((e) => e.payload.result as ToolResult);
const docPath = (project: string, session: string, hash: string) =>
  `/api/projects/${project}/sessions/${session}/connected/${hash}`;

describe("a connected document beside the chat", () => {
  const mcp = mcpStub();
  let h: Harness;
  let planHash = "";
  let noteHash = "";
  let notesId = "";

  beforeAll(async () => {
    const port = await mcp.listen();
    h = await harness(model, {
      keysSecret: "a-vault-secret-for-this-test-only",
      egress: {
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
        dial: () => ({ address: "127.0.0.1", port }),
      },
    });
    await h.workspace("Acme", "ana", ["bo"]);
    await h.workspace("Zeta", "zed");
    const drive = await h.call("POST", "/api/workspaces/acme/connectors", "ana", {
      name: "Drive",
      url: "http://drive.example.com/drive",
      token: DRIVE_TOKEN,
      scope: "workspace",
    });
    expect(drive.status).toBe(201);
    const notes = await h.call("POST", "/api/workspaces/acme/connectors", "ana", {
      name: "Notes",
      url: "http://notes.example.com/notes",
      token: NOTES_TOKEN,
      scope: "personal",
    });
    expect(notes.status).toBe(201);
    notesId =
      (notes.body as ConnectorsListing).connectors.find((c) => c.name === "Notes")?.id ?? "";
    expect(notesId).not.toBe("");
    // The personal connector's host is the admin's to allow, as any host is.
    for (const host of ["notes.example.com"])
      await h.call("POST", "/api/workspaces/acme/network/hosts", "ana", { host });
  });
  afterAll(async () => {
    await h.close();
    await mcp.close();
  });

  it("a workspace connector's document: named in the log, kept by hash, opened by every member", async () => {
    const s = await h.join("ana", "Ana", "acme-main", "plan");
    say(s, "Please call drive.read_doc");
    await turnEnded(s);
    const result = resultsOf(s).find((r) => r.documents);
    const doc = result?.documents?.[0] as ConnectedDocument;
    expect(doc).toMatchObject({
      title: "Q3 plan",
      uri: SIGNED,
      chars: PLAN_TEXT.length,
      cut: false,
    });
    expect(Date.parse(doc.at)).toBeGreaterThan(Date.now() - 60_000);
    planHash = doc.hash;
    // The event names the document; the text is in the blobs, once.
    expect(JSON.stringify(result?.documents)).not.toContain("Ship the importer");
    for (const user of ["ana", "bo"]) {
      const got = await h.call("GET", docPath("acme-main", "plan", planHash), user);
      expect(got.status).toBe(200);
      expect((got.body as { document: ConnectedView }).document).toMatchObject({
        title: "Q3 plan",
        uri: SIGNED,
        connector: "Drive",
        personal: false,
        text: PLAN_TEXT,
        cut: false,
      });
    }
    // It is not a file of the session: the files route does not answer for its hash.
    const blobs = await h.call(
      "GET",
      `/api/projects/acme-main/sessions/plan/blobs?h=${planHash}`,
      "ana",
    );
    expect((blobs.body as { blobs: Record<string, string | null> }).blobs[planHash]).toBeNull();
  });

  it("answers nobody who has not signed in, nobody outside the workspace, and no other session", async () => {
    expect((await h.call("GET", docPath("acme-main", "plan", planHash), null)).status).toBe(401);
    expect((await h.call("GET", docPath("acme-main", "plan", planHash), "zed")).status).toBe(404);
    // The same hash asked through a session or a project it was not read in.
    const theirs = await h.join("zed", "Zed", "zeta-main", "theirs");
    say(theirs, "Say hello");
    expect((await h.call("GET", docPath("zeta-main", "theirs", planHash), "zed")).status).toBe(404);
    expect((await h.call("GET", docPath("zeta-main", "plan", planHash), "zed")).status).toBe(404);
    expect((await h.call("GET", docPath("acme-main", "none", planHash), "ana")).status).toBe(404);
    // A hash the session's log does not name as a document.
    const other = "0".repeat(64);
    expect((await h.call("GET", docPath("acme-main", "plan", other), "ana")).status).toBe(404);
    expect((await h.call("GET", docPath("acme-main", "plan", "not-a-hash"), "ana")).status).toBe(
      404,
    );
  });

  it("a personal connector's document exists only for the people who have that connector", async () => {
    const mine = await h.join("ana", "Ana", "acme-main", "offer");
    say(mine, "Please call notes.read_note");
    await turnEnded(mine);
    const doc = resultsOf(mine).find((r) => r.documents)?.documents?.[0] as ConnectedDocument;
    expect(doc).toMatchObject({ title: "Offer notes", uri: "https://notes.example.com/ana/offer" });
    noteHash = doc.hash;
    const got = await h.call("GET", docPath("acme-main", "offer", noteHash), "ana");
    expect(got.status).toBe(200);
    expect((got.body as { document: ConnectedView }).document).toMatchObject({
      // The harness names a person by their id alone.
      connector: "ana's Notes",
      personal: true,
      text: NOTE_TEXT,
    });
    await new Promise((r) => {
      mine.ws.once("close", r);
      mine.ws.close();
    });

    // Bo is a member of the same workspace and does not have Ana's Notes.
    expect((await h.call("GET", docPath("acme-main", "offer", noteHash), "bo")).status).toBe(404);
    const bo = await h.join("bo", "Bo", "acme-main", "offer");
    const sent = bo.text();
    expect(sent).not.toContain("SECRET-RAISE-91k");
    expect(sent).not.toContain("Offer notes");
    expect(sent).not.toContain(noteHash);
    expect(resultsOf(bo).some((r) => r.documents || r.returned)).toBe(false);
    expect(resultsOf(bo).some((r) => r.withheld)).toBe(true);

    // Ana shares the connector with Bo: now it is one he may use, and the document exists for him.
    const shared = await h.call("PUT", `/api/workspaces/acme/connectors/${notesId}`, "ana", {
      sharedWith: ["bo"],
    });
    expect(shared.status).toBe(200);
    const after = await h.call("GET", docPath("acme-main", "offer", noteHash), "bo");
    expect(after.status).toBe(200);
    expect((after.body as { document: ConnectedView }).document.text).toBe(NOTE_TEXT);
  });

  it("keeps a bounded amount of a long document and says it was cut", async () => {
    const s = await h.join("ana", "Ana", "acme-main", "long");
    say(s, "Please call drive.read_long");
    await turnEnded(s);
    const doc = resultsOf(s).find((r) => r.documents)?.documents?.[0] as ConnectedDocument;
    expect(doc).toMatchObject({ chars: CONNECTED_DOC_LIMIT + 5000, cut: true });
    const got = await h.call("GET", docPath("acme-main", "long", doc.hash), "ana");
    expect((got.body as { document: ConnectedView }).document.text).toHaveLength(
      CONNECTED_DOC_LIMIT,
    );
  });

  it("the audit trail says what each call returned by name, bounded, with no content and no credential", async () => {
    const s = await h.join("ana", "Ana", "acme-main", "find");
    say(s, "Please call drive.search");
    await turnEnded(s);
    const back = resultsOf(s).find((r) => r.returned)?.returned as ReturnedItems;
    expect(back.count).toBe(50);
    expect(back.ids).toHaveLength(20);
    expect(back.ids[0]).toBe("File 0 · https://docs.example.com/d/f0");

    const rows = (
      (await h.call("GET", "/api/governance/acme/audit?limit=200", "ana")).body as {
        rows: AuditRow[];
      }
    ).rows;
    const read = rows.find((r) => r.sessionId === "plan" && r.returned);
    expect(read?.returned).toEqual([
      {
        connector: "Drive",
        tool: "drive.read_doc",
        count: 1,
        ids: ["Q3 plan · https://docs.example.com/d/q3-plan"],
      },
    ]);
    const searched = rows.find((r) => r.sessionId === "find" && r.returned);
    expect(searched?.returned?.[0]).toMatchObject({ tool: "drive.search", count: 50 });
    expect(searched?.returned?.[0]?.ids).toHaveLength(20);
    const personal = rows.find((r) => r.sessionId === "offer" && r.returned);
    // A personal connector's answer is counted and never named: the title of a person's own
    // document is not an admin's to read.
    expect(personal?.returned?.[0]).toMatchObject({ connector: "ana's Notes", count: 1, ids: [] });
    expect(JSON.stringify(rows)).not.toContain("Offer notes");

    // Nothing a document says, no signed link, and no connector's token is in any row.
    const all = JSON.stringify(rows);
    for (const secret of [
      "Ship the importer",
      "SECRET-BUDGET-40k",
      "SECRET-RAISE-91k",
      "SIGNED-URL-CREDENTIAL",
      DRIVE_TOKEN,
      NOTES_TOKEN,
    ])
      expect(all).not.toContain(secret);

    // The export carries the same, in its own column.
    const csv = (await h.call("GET", "/api/governance/acme/audit.csv", "ana")).text;
    const [head, ...lines] = csv.split("\r\n");
    expect(head).toBe(AUDIT_CSV_COLUMNS.join(","));
    expect(AUDIT_CSV_COLUMNS).toContain("connector_returned");
    expect(lines.join("\n")).toContain(
      "drive.read_doc: 1 (Q3 plan · https://docs.example.com/d/q3-plan)",
    );
    for (const secret of ["SECRET-BUDGET-40k", "SECRET-RAISE-91k", "SIGNED-URL-CREDENTIAL"])
      expect(csv).not.toContain(secret);
    const exported = (await h.call("GET", "/api/governance/acme/audit.json", "ana")).text;
    expect(exported).toContain("Q3 plan · https://docs.example.com/d/q3-plan");
    expect(exported).not.toContain("SIGNED-URL-CREDENTIAL");

    // Another workspace's trail has none of it.
    const theirs = (await h.call("GET", "/api/governance/zeta/audit", "zed")).text;
    expect(theirs).not.toContain("Q3 plan");
    expect((await h.call("GET", "/api/governance/acme/audit", "zed")).status).toBe(404);
    expect((await h.call("GET", "/api/governance/acme/audit", "bo")).status).toBe(403);
  });
});

describe("where a connected document's text is kept", () => {
  it("is put in the blob store it is given, bounded, and named by hash", () => {
    const store = new MemoryBlobStore();
    const long = "y".repeat(CONNECTED_DOC_LIMIT + 10);
    const [short, cut] = keepDocuments(
      store,
      [
        { title: "A", uri: "https://a.example/1", text: "hello" },
        { title: "B", uri: "", text: long },
      ],
      new Date("2026-12-04T10:00:00Z"),
    );
    expect(short).toMatchObject({
      title: "A",
      chars: 5,
      cut: false,
      at: "2026-12-04T10:00:00.000Z",
    });
    expect(store.get(short?.hash ?? "")).toBe("hello");
    expect(cut).toMatchObject({ chars: long.length, cut: true });
    expect(store.get(cut?.hash ?? "")).toHaveLength(CONNECTED_DOC_LIMIT);
  });

  it("is in the database, and is read on a machine whose folder is empty", async () => {
    const mcp = mcpStub();
    const port = await mcp.listen();
    const db = newDb();
    const pool = (): PgPool => {
      const { Pool } = db.adapters.createPg();
      return new Pool() as unknown as PgPool;
    };
    const roots: string[] = [];
    const serverOn = async (first: boolean) => {
      const root = mkdtempSync(join(tmpdir(), "henosis-connected-db-"));
      roots.push(root);
      const pg = new PostgresStore(pool());
      if (first) await pg.ensureSchema();
      const store = await MirrorStore.open(pg);
      // On a database the people are a document of the store, not a file of the folder.
      if (first)
        store.writeDoc("users", {
          users: [{ id: "ada", name: "Ada", orgs: [{ orgId: "default", role: "admin" }] }],
        });
      const server = new HenosisServer({
        root,
        store,
        model,
        tools: defaultTools(),
        keysSecret: "a-vault-secret-for-this-test-only",
        egress: {
          defaults: { mode: "allowlist", hosts: ["drive.example.com"] },
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          dial: () => ({ address: "127.0.0.1", port }),
        },
      });
      return { server, base: `http://127.0.0.1:${await server.listen(0)}` };
    };
    try {
      const first = await serverOn(true);
      const made = await fetch(`${first.base}/api/workspaces/default/connectors?user=ada`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Drive",
          url: "http://drive.example.com/drive",
          token: DRIVE_TOKEN,
          scope: "workspace",
        }),
      });
      expect(made.status).toBe(201);
      const s = new Socket(first.base);
      await s.open();
      s.send({
        type: "join",
        sessionId: "kept",
        projectId: "default",
        branch: "main",
        actor: { id: "ada", kind: "human", name: "Ada" },
      });
      await s.wait(() => s.msgs.some((m) => m.type === "snapshot" || m.type === "error"));
      say(s, "Please call drive.read_doc");
      await turnEnded(s);
      const hash = resultsOf(s).find((r) => r.documents)?.documents?.[0]?.hash ?? "";
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      s.ws.close();
      await first.server.close();

      const rows = await new PostgresStore(pool()).readBlobs(null, 100);
      expect(rows.find((x) => x.hash === hash)).toEqual({
        scope: "kept",
        hash,
        content: PLAN_TEXT,
      });

      const second = await serverOn(false);
      const got = await fetch(
        `${second.base}/api/projects/default/sessions/kept/connected/${hash}?user=ada`,
      );
      expect(got.status).toBe(200);
      expect(((await got.json()) as { document: ConnectedView }).document.text).toBe(PLAN_TEXT);
      await second.server.close();
    } finally {
      await mcp.close();
      for (const r of roots) rmSync(r, { recursive: true, force: true });
    }
  }, 40_000);
});
