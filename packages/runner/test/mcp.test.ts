/**
 * The MCP client (src/mcp.ts) against a stub server this file runs on 127.0.0.1, reached
 * through the workspace firewall (src/egress.ts): the JSON answer and the event stream, the
 * protocol version and session headers, a forgotten session, a refused credential, and a host
 * the firewall does not allow.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectorSlug,
  connectorsContext,
  connectorToolName,
  sourcedSummary,
} from "../src/connectors.js";
import { Egress, EgressRefused } from "../src/egress.js";
import { McpClient, McpError, sseMessages, toolResultText } from "../src/mcp.js";

interface Seen {
  method: string;
  headers: IncomingMessage["headers"];
}

function stub() {
  const seen: Seen[] = [];
  const state = { sse: false, token: null as string | null, sessions: new Set<string>(), n: 0 };
  const tools = [
    {
      name: "get_ticket",
      description: "Read one ticket.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnlyHint: true },
    },
    {
      name: "create_ticket",
      description: "File a ticket.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      },
    },
    { name: "close_ticket", description: "Close one." },
  ];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method: string;
        params?: { cursor?: string; name?: string; arguments?: Record<string, unknown> };
      };
      seen.push({ method: msg.method, headers: req.headers });
      if (state.token && req.headers.authorization !== `Bearer ${state.token}`) {
        res.writeHead(401).end();
        return;
      }
      const session = req.headers["mcp-session-id"];
      if (
        msg.method !== "initialize" &&
        (typeof session !== "string" || !state.sessions.has(session))
      ) {
        res.writeHead(404).end();
        return;
      }
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const answer = (result: unknown, headers: Record<string, string> = {}) => {
        const body = { jsonrpc: "2.0", id: msg.id, result };
        if (state.sse) {
          res.writeHead(200, { "content-type": "text/event-stream", ...headers });
          // A note first, then the answer split over two data lines, as a stream may send it.
          const text = JSON.stringify(body);
          const cut = text.indexOf(",");
          res.end(
            `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: ${text.slice(0, cut + 1)}\ndata: ${text.slice(cut + 1)}\n\n`,
          );
        } else {
          res.writeHead(200, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify(body));
        }
      };
      if (msg.method === "initialize") {
        state.n += 1;
        const id = `sess-${state.n}`;
        state.sessions.add(id);
        return answer(
          {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "Stub" },
          },
          { "mcp-session-id": id },
        );
      }
      if (msg.method === "tools/list")
        return msg.params?.cursor === "p2"
          ? answer({ tools: tools.slice(2) })
          : answer({ tools: tools.slice(0, 2), nextCursor: "p2" });
      if (msg.method === "tools/call") {
        if (msg.params?.name === "create_ticket")
          return answer({ content: [{ type: "text", text: "no title" }], isError: true });
        return answer({
          content: [
            { type: "text", text: `Ticket ${String(msg.params?.arguments?.id)}: login fails` },
            { type: "image", data: "…" },
          ],
        });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "no such method" },
        }),
      );
    });
  });
  return {
    seen,
    state,
    listen: () =>
      new Promise<number>((done) =>
        server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)),
      ),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

describe("the MCP client over streamable HTTP, through the firewall", () => {
  const s = stub();
  let port = 0;
  let net: Egress;
  const url = () => `http://127.0.0.1:${port}/mcp`;

  beforeAll(async () => {
    port = await s.listen();
    net = new Egress({
      policy: () => ({ mode: "allowlist", hosts: [`127.0.0.1:${port}`] }),
      strict: false,
    });
  });
  afterAll(() => s.close());

  it("opens a session, lists every page of tools and calls one, with a JSON answer", async () => {
    s.state.sse = false;
    s.seen.length = 0;
    const client = new McpClient(() => ({
      url: url(),
      headers: { authorization: "Bearer tok-1234" },
    }));
    const tools = await client.listTools(net);
    expect(tools.map((t) => [t.name, t.readOnly])).toEqual([
      ["get_ticket", true],
      // A tool that does not say it only reads is taken to write.
      ["create_ticket", false],
      ["close_ticket", false],
    ]);
    expect(tools[2]?.inputSchema).toEqual({ type: "object" });
    expect(await client.callTool(net, "get_ticket", { id: "42" })).toEqual({
      text: "Ticket 42: login fails\n(image, not shown as text)",
      isError: false,
      // Prose and a picture: no document, nothing to name, two parts (connected.ts).
      documents: [],
      returned: { count: 2, ids: [] },
    });
    // A tool's own failure is an answer, not a broken connector.
    expect(await client.callTool(net, "create_ticket", {})).toEqual({
      text: "no title",
      isError: true,
      documents: [],
      returned: { count: 0, ids: [] },
    });
    expect(s.seen.map((x) => x.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
      "tools/call",
      "tools/call",
    ]);
    // Every request accepts both answers and carries the credential; after `initialize`, the
    // version the server agreed to and the session it gave.
    for (const x of s.seen) {
      expect(x.headers.accept).toBe("application/json, text/event-stream");
      expect(x.headers.authorization).toBe("Bearer tok-1234");
    }
    expect(s.seen[0]?.headers["mcp-protocol-version"]).toBeUndefined();
    for (const x of s.seen.slice(1)) {
      expect(x.headers["mcp-protocol-version"]).toBe("2025-03-26");
      expect(x.headers["mcp-session-id"]).toMatch(/^sess-\d+$/);
    }
  });

  it("reads the same answers from an event stream", async () => {
    s.state.sse = true;
    const client = new McpClient(() => ({ url: url() }));
    expect((await client.listTools(net)).map((t) => t.name)).toEqual([
      "get_ticket",
      "create_ticket",
      "close_ticket",
    ]);
    expect((await client.callTool(net, "get_ticket", { id: "7" })).text).toContain("Ticket 7");
    s.state.sse = false;
  });

  it("opens the session once more when the server has forgotten it", async () => {
    const client = new McpClient(() => ({ url: url() }));
    await client.listTools(net);
    s.state.sessions.clear();
    s.seen.length = 0;
    expect((await client.callTool(net, "get_ticket", { id: "9" })).text).toContain("Ticket 9");
    expect(s.seen.map((x) => x.method)).toEqual([
      "tools/call",
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
  });

  it("says in a sentence when the credential is refused, the method is unknown or nothing answers", async () => {
    s.state.token = "right";
    const wrong = new McpClient(() => ({ url: url(), headers: { authorization: "Bearer wrong" } }));
    await expect(wrong.listTools(net)).rejects.toMatchObject({
      name: "McpError",
      code: "auth",
      message: `The connector at 127.0.0.1:${port} refused the credential (401). Check its token.`,
    });
    s.state.token = null;
    const dead = new McpClient(() => ({ url: "http://127.0.0.1:9/mcp" }));
    const open = new Egress({
      policy: () => ({ mode: "allowlist", hosts: ["127.0.0.1:9"] }),
      strict: false,
    });
    const err = await dead.listTools(open).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe("unreachable");
    expect((err as McpError).message).toMatch(/^The connector at 127\.0\.0\.1:9 did not answer: /);
  });

  it("goes nowhere the firewall does not allow, and the refusal is the firewall's own", async () => {
    const closed = new Egress({ policy: () => ({ mode: "allowlist", hosts: [] }), strict: false });
    const before = s.seen.length;
    const client = new McpClient(() => ({ url: url() }));
    await expect(client.listTools(closed)).rejects.toBeInstanceOf(EgressRefused);
    expect(s.seen.length).toBe(before);
  });
});

describe("the small parts", () => {
  it("reads the data lines of an event stream and skips what is not a message", () => {
    expect(
      sseMessages(
        ': ping\n\ndata: {"a":1}\n\nevent: x\ndata: not json\n\ndata: {"b":\ndata: 2}\n\n',
      ),
    ).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("turns a tool result into text", () => {
    expect(toolResultText({ structuredContent: { ok: true } })).toEqual({
      text: '{"ok":true}',
      isError: false,
    });
    expect(toolResultText(null)).toEqual({ text: "", isError: false });
  });

  it("names a connector's tools so that every provider accepts them", () => {
    expect(connectorSlug("Ana's Mailbox (work)")).toBe("ana-s-mailbox-work");
    expect(connectorSlug("***")).toBe("connector");
    expect(connectorToolName("tracker", "get.ticket__now")).toBe("tracker.get_ticket_now");
    expect(
      connectorToolName("a".repeat(20), "b".repeat(80)).replace(".", "__").length,
    ).toBeLessThanOrEqual(64);
  });

  it("ends a turn that read a personal connector with a summary that names it and repeats nothing", () => {
    const src = [{ id: "c1", owner: "ana", label: "Ana's Mailbox" }];
    const note =
      "What the agent said here drew on Ana's Mailbox. It is in the session for the people Ana's Mailbox is shared with.";
    expect(sourcedSummary("DONE The offer is 120k.", src)).toBe(`DONE ${note}`);
    expect(sourcedSummary("continuing: reading the offer", src)).toBe(`continuing: ${note}`);
    expect(sourcedSummary("The offer is 120k.", src)).toBe(note);
    expect(sourcedSummary("yielded: paused", src)).toBe("yielded: paused");
    expect(sourcedSummary("DONE all good", [])).toBe("DONE all good");
  });

  it("tells the model which connectors are in use and which are set aside", () => {
    const text = connectorsContext([
      {
        id: "c1",
        name: "Tracker",
        label: "Tracker",
        slug: "tracker",
        scope: "workspace",
        tools: [
          { name: "tracker.get_ticket", description: "", readOnly: true, schema: {} },
          { name: "tracker.create_ticket", description: "", readOnly: false, schema: {} },
        ],
      },
      {
        id: "c2",
        name: "Mailbox",
        label: "Ana's Mailbox",
        slug: "mailbox",
        scope: "personal",
        tools: [],
        aside: "Ana's Mailbox is set aside while Bo is here: it is not shared with Bo.",
      },
    ]);
    expect(text).toContain(
      "Tracker (shared by the workspace): tracker.get_ticket, tracker.create_ticket [writes]",
    );
    expect(text).toContain(
      "Ana's Mailbox: SET ASIDE. Ana's Mailbox is set aside while Bo is here: it is not shared with Bo. Do not use it",
    );
    expect(connectorsContext([])).toBe("");
  });
});
