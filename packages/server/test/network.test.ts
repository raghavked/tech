/**
 * A workspace's network policy on the server (src/network.ts, src/networkApi.ts): what the
 * API answers to an admin, a member and a person outside, what a session's agent can reach
 * before and after an admin allows a host, the request a member raises, and whose private
 * memory a session can read. The web is a server this file starts on 127.0.0.1.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@henosis/protocol";
import {
  defaultTools,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
} from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { NetworkView } from "../src/networkApi.js";
import type { Notification } from "../src/notify.js";
import { HenosisServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";

type Incoming =
  | { type: "event"; event: SessionEvent }
  | { type: "snapshot"; events: SessionEvent[] }
  | { type: "error"; message: string }
  | { type: string };

class Socket {
  readonly ws: WebSocket;
  readonly msgs: Incoming[] = [];
  constructor(base: string) {
    this.ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    this.ws.on("message", (raw) => this.msgs.push(JSON.parse(raw.toString()) as Incoming));
    this.ws.on("error", () => {});
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once("open", () => r()));
  }
  send(m: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(m));
  }
  events(): SessionEvent[] {
    return this.msgs.flatMap((m) => {
      if ("events" in m) return m.events;
      if ("event" in m) return [m.event];
      return [];
    });
  }
  async wait<T>(pick: () => T | null | undefined | false, ms = 8000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = pick();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `timeout; saw ${this.events()
        .map((e) => e.kind)
        .join(", ")}`,
    );
  }
  /** The n-th turn of the session has ended. */
  turnEnded(n: number) {
    return this.wait(() => {
      const ended = this.events().filter((e) => e.kind === "agent.turn.ended");
      return ended.length >= n ? ended[n - 1] : null;
    });
  }
}

/** A stand-in for the web: one page, and a record of who asked for what. */
function webServer() {
  const hits: { method: string; host: string; url: string; body: string }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push({
        method: req.method ?? "",
        host: req.headers.host ?? "",
        url: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.setHeader("content-type", "text/html");
      res.end("<title>Pricing</title><h1>Pricing</h1><p>Team plan: 12 per seat.</p>");
    });
  });
  return {
    hits,
    listen: () =>
      new Promise<number>((done) =>
        server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)),
      ),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

const caller =
  (base: () => string) =>
  async (method: string, path: string, user: string | null, body?: unknown) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base()}${path}${user ? `${sep}user=${user}` : ""}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, text, body: parsed as never };
  };

describe("a workspace's network policy on a server of workspaces", () => {
  let root: string;
  let server: HenosisServer;
  let base = "";
  const web = webServer();
  let webPort = 0;
  const sockets: Socket[] = [];
  /** What the next session model call does instead of the scripted model, when set. */
  let script: ((req: ModelRequest) => ModelResponse | null) | null = null;
  const model: Model = {
    name: "scripted-v1",
    async complete(req: ModelRequest): Promise<ModelResponse> {
      const own = script?.(req);
      return own ?? new ScriptedModel().complete(req);
    },
  };
  const call = caller(() => base);
  const network = async (user: string, org = "acme") =>
    (await call("GET", `/api/workspaces/${org}/network`, user)).body as { network: NetworkView };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-network-"));
    webPort = await web.listen();
    server = new HenosisServer({
      root,
      model,
      tools: defaultTools(),
      tenancy: "workspaces",
      envKey: false,
      // The gate's seams: every name is a public address, and the socket lands on `web`.
      egress: {
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
        dial: () => ({ address: "127.0.0.1", port: webPort }),
      },
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    expect((await call("POST", "/api/workspaces", "ana", { name: "Acme" })).status).toBe(201);
    expect((await call("POST", "/api/workspaces", "zed", { name: "Zeta" })).status).toBe(201);
    // Bo joins acme as a member.
    const made = await call("POST", "/api/workspaces/acme/invites", "ana", { role: "member" });
    const token = (made.body as { token: string }).token;
    expect((await call("POST", `/api/invites/${token}/accept?name=Bo`, "bo", {})).status).toBe(200);
  });
  afterAll(async () => {
    for (const s of sockets) s.ws.close();
    await server.close();
    await web.close();
    rmSync(root, { recursive: true, force: true });
  });

  const join_ = async (user: string, name: string, projectId: string, sessionId: string) => {
    const s = new Socket(base);
    sockets.push(s);
    await s.open();
    s.send({
      type: "join",
      sessionId,
      projectId,
      branch: "main",
      actor: { id: user, kind: "human", name },
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot" || m.type === "error"));
    return s;
  };
  const say = (s: Socket, text: string) =>
    s.send({ type: "directive", input: { text, mode: "steer" } });

  it("a server of workspaces offers the web tools and no tool that starts a process", () => {
    const names = server.tools.specs().map((t) => t.name);
    expect(names).toContain("web.fetch");
    expect(names).toContain("web.send");
    expect(names).not.toContain("shell.run");
    expect(names).not.toContain("browser.read");
    expect(server.tools.get("web.fetch")?.host).toBeFalsy();
    expect(server.tools.get("web.send")?.spec.risk).toBe("external");
  });

  it("starts every workspace with an empty allowed list, in the rules guard", async () => {
    const { network: n } = await network("ana");
    expect(n).toMatchObject({
      egress: { mode: "allowlist", hosts: [] },
      inherited: true,
      guard: "rules",
      screenAvailable: false,
      strict: true,
      canManage: true,
      refused: [],
      requests: [],
    });
    const member = (await network("bo")).network;
    expect(member.canManage).toBe(false);
  });

  it("refuses the agent's fetch until an admin allows the host; a member asks, the admin allows, the fetch goes through", async () => {
    web.hits.length = 0;
    const s = await join_("bo", "Bo", "acme-main", "pricing");
    say(s, "Summarise http://docs.example.com/pricing");
    const ended = await s.turnEnded(1);
    expect(ended).toMatchObject({ payload: { reason: "blocked" } });
    const refused = s.events().find((e) => e.kind === "egress.refused");
    expect(refused?.payload).toMatchObject({
      host: "docs.example.com",
      code: "not_allowed",
      reason:
        "docs.example.com is not on Acme's allowed list. An admin can allow it in Settings, Workspace.",
    });
    expect(web.hits).toEqual([]);

    // The admin's card lists the attempt: host, session, whose agent, when.
    const before = (await network("ana")).network;
    expect(before.refused).toHaveLength(1);
    expect(before.refused[0]).toMatchObject({
      host: "docs.example.com",
      code: "not_allowed",
      askable: true,
      projectId: "acme-main",
      sessionId: "pricing",
      who: "bo",
      whoName: "Bo",
      count: 1,
    });
    expect(Date.parse(before.refused[0]?.at ?? "")).toBeGreaterThan(Date.now() - 60_000);
    // A member reads the list and the mode, and nothing of who tried what.
    const asMember = (await network("bo")).network;
    expect(asMember.egress).toEqual({ mode: "allowlist", hosts: [] });
    expect(asMember.refused).toEqual([]);
    expect(asMember.requests).toEqual([]);

    // Bo asks; Ana, the admin, is told, with a link that opens the setting with the host filled in.
    const asked = await call("POST", "/api/workspaces/acme/network/requests", "bo", {
      host: "docs.example.com",
      sessionId: "pricing",
    });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({
      notified: 1,
      request: { host: "docs.example.com", by: "bo", sessionId: "pricing" },
    });
    const inbox = (await call("GET", "/api/notifications", "ana")).body as {
      notifications: Notification[];
    };
    const note = inbox.notifications.find((n) => n.tag === "network:acme:docs.example.com");
    expect(note).toMatchObject({
      title: "Bo asks you to allow docs.example.com.",
      body: "Acme · an agent was refused it in pricing",
      route: "#/settings?workspace=acme&allow=docs.example.com",
      read: false,
    });
    expect((await network("ana")).network.requests).toMatchObject([
      { host: "docs.example.com", byName: "Bo" },
    ]);
    // Nobody else was told.
    for (const other of ["bo", "zed"]) {
      const box = (await call("GET", "/api/notifications", other)).body as {
        notifications: Notification[];
      };
      expect(box.notifications.filter((n) => n.tag.startsWith("network:"))).toEqual([]);
    }

    // A member cannot allow it; the admin can.
    expect(
      (await call("POST", "/api/workspaces/acme/network/hosts", "bo", { host: "docs.example.com" }))
        .status,
    ).toBe(403);
    const allowed = await call("POST", "/api/workspaces/acme/network/hosts", "ana", {
      host: "Docs.Example.com",
    });
    expect(allowed.status).toBe(201);
    const after = allowed.body as { network: NetworkView; entry: string };
    expect(after.entry).toBe("docs.example.com");
    expect(after.network.egress).toEqual({ mode: "allowlist", hosts: ["docs.example.com"] });
    expect(after.network.inherited).toBe(false);
    // What was waiting on the host is settled: the row, the request and the notification.
    expect(after.network.refused).toEqual([]);
    expect(after.network.requests).toEqual([]);
    const settled = (await call("GET", "/api/notifications", "ana")).body as {
      notifications: Notification[];
    };
    expect(settled.notifications.find((n) => n.tag === "network:acme:docs.example.com")?.read).toBe(
      true,
    );

    // The same goal, asked again: the page is read at the checked address, by its name.
    say(s, "Summarise http://docs.example.com/pricing again");
    const second = await s.turnEnded(2);
    expect(second).toMatchObject({ payload: { reason: "done" } });
    expect(web.hits).toMatchObject([{ method: "GET", host: "docs.example.com", url: "/pricing" }]);
    const st = server.project("acme-main").hosts.get("pricing")?.session.state();
    expect(st?.egress.reached).toEqual(["docs.example.com"]);
    expect(st?.taint.untrusted.map((t) => t.label)).toEqual(["docs.example.com"]);
    expect(Object.keys(st?.workspace ?? {})).toContain("notes/docs-example-com-pricing.md");
  });

  it("says one sentence per mistake when a host does not read as one", async () => {
    const add = async (host: unknown) => {
      const r = await call("POST", "/api/workspaces/acme/network/hosts", "ana", { host });
      return [r.status, (r.body as { error?: string }).error];
    };
    expect(await add("")).toEqual([400, "Type a host, like example.com."]);
    expect(await add("https://example.com/x")).toEqual([
      400,
      "Leave out the http:// part: an entry is a host, like example.com.",
    ]);
    expect(await add("*.com")).toEqual([
      400,
      "*.com would allow every site that ends in .com. Name the site: *.example.com.",
    ]);
    expect(await add("example.com:99999")).toEqual([400, "A port is a number from 1 to 65535."]);
    expect(await add("docs.example.com")).toEqual([
      409,
      "docs.example.com is already on the list.",
    ]);
    // Always refused on a server of workspaces: the list cannot even name them.
    expect((await add("127.0.0.1"))[0]).toBe(400);
    expect((await add("10.0.0.8:8080"))[1]).toMatch(/never reachable from a workspace\.$/);
    expect((await add("localhost"))[1]).toBe(
      "localhost is this server itself. It is never reachable from a workspace.",
    );
    expect((await add("169.254.169.254"))[1]).toMatch(/cloud metadata address/);
    expect((await add("[::1]"))[0]).toBe(400);
    expect((await network("ana")).network.egress.hosts).toEqual(["docs.example.com"]);
    // The mode and the guard are one of two words each.
    expect(
      (await call("PUT", "/api/workspaces/acme/network", "ana", { mode: "wide" })).status,
    ).toBe(400);
    expect((await call("PUT", "/api/workspaces/acme/network", "ana", { guard: "ai" })).status).toBe(
      400,
    );
    expect((await call("PUT", "/api/workspaces/acme/network", "ana", {})).status).toBe(400);
    expect((await call("PUT", "/api/workspaces/acme/network", "bo", { mode: "open" })).status).toBe(
      403,
    );
    expect(
      (await call("DELETE", "/api/workspaces/acme/network/hosts/nothere.example", "ana")).status,
    ).toBe(404);
  });

  it("refuses an inside address whatever the list or the mode says, and offers no way to ask for it", async () => {
    web.hits.length = 0;
    expect(
      (await call("PUT", "/api/workspaces/acme/network", "ana", { mode: "open" })).status,
    ).toBe(200);
    const s = await join_("ana", "Ana", "acme-main", "inside");
    say(s, `Summarise http://127.0.0.1:${webPort}/secret`);
    await s.turnEnded(1);
    const refused = s.events().find((e) => e.kind === "egress.refused");
    expect(refused?.payload).toMatchObject({ code: "address", host: "127.0.0.1" });
    expect(refused?.payload).toMatchObject({
      reason:
        "127.0.0.1 is a loopback address. Addresses inside the server's own network are never reachable from a workspace.",
    });
    // A second try at the cloud's metadata address, in the same session.
    say(s, "Summarise http://169.254.169.254/latest/meta-data/");
    await s.turnEnded(2);
    expect(web.hits).toEqual([]);
    const rows = (await network("ana")).network.refused;
    expect(rows.map((r) => [r.host, r.code, r.askable])).toEqual([
      ["169.254.169.254", "address", false],
      ["127.0.0.1", "address", false],
    ]);
    // Asking for it is refused with the same sentence the list gives.
    const asked = await call("POST", "/api/workspaces/acme/network/requests", "bo", {
      host: "127.0.0.1",
    });
    expect(asked.status).toBe(400);
    // The admin can take a row off the card without allowing anything.
    const row = rows[0] as { id: string };
    const cleared = await call("DELETE", `/api/workspaces/acme/network/refused/${row.id}`, "ana");
    expect((cleared.body as { network: NetworkView }).network.refused).toHaveLength(1);
    expect(
      (await call("PUT", "/api/workspaces/acme/network", "ana", { mode: "allowlist" })).status,
    ).toBe(200);
  });

  it("tells a person outside the workspace nothing: every route is the 404 of a workspace that does not exist", async () => {
    // Zed is in another workspace; Cy is in none.
    for (const outsider of ["zed", "cy"]) {
      const probes: [string, string, unknown?][] = [
        ["GET", "/api/workspaces/acme/network"],
        ["PUT", "/api/workspaces/acme/network", { mode: "open" }],
        ["PUT", "/api/workspaces/acme/network", { guard: "model" }],
        ["POST", "/api/workspaces/acme/network/hosts", { host: "evil.example" }],
        ["DELETE", "/api/workspaces/acme/network/hosts/docs.example.com"],
        [
          "POST",
          "/api/workspaces/acme/network/requests",
          { host: "evil.example", sessionId: "pricing" },
        ],
        ["DELETE", "/api/workspaces/acme/network/refused/anything"],
      ];
      for (const [method, path, body] of probes) {
        const r = await call(method, path, outsider, body);
        expect([outsider, method, path, r.status]).toEqual([outsider, method, path, 404]);
        expect(r.body).toEqual({ error: "That workspace does not exist." });
        expect(r.text).not.toMatch(/docs\.example|pricing|allowlist|127\.0\.0\.1/);
      }
      // The same answer as for a workspace nobody ever made.
      const ghost = await call("GET", "/api/workspaces/no-such-workspace/network", outsider);
      expect([ghost.status, ghost.body]).toEqual([
        404,
        { error: "That workspace does not exist." },
      ]);
    }
    // Nothing changed, and nobody signed in is told even less.
    const n = (await network("ana")).network;
    expect(n.egress).toEqual({ mode: "allowlist", hosts: ["docs.example.com"] });
    expect(n.guard).toBe("rules");
    expect(n.requests).toEqual([]);
    expect((await call("GET", "/api/workspaces/acme/network", null)).status).toBe(401);
    // A member of another workspace cannot name acme's session in a request to their own admins.
    const cross = await call("POST", "/api/workspaces/zeta/network/requests", "zed", {
      host: "elsewhere.example",
      sessionId: "pricing",
    });
    expect(cross.status).toBe(201);
    expect((cross.body as { request: { sessionId: string | null } }).request.sessionId).toBeNull();
    const zedBox = (await call("GET", "/api/notifications", "zed")).body as {
      notifications: Notification[];
    };
    expect(zedBox.notifications.find((x) => x.tag === "network:zeta:elsewhere.example")?.body).toBe(
      "Zeta · an agent was refused it",
    );
    // Zeta's own policy is its own: acme's list is not in it.
    expect((await network("zed", "zeta")).network.egress).toEqual({ mode: "allowlist", hosts: [] });
  });

  it("keeps its two fields of the policy document and leaves the rest of it alone", async () => {
    const store = new FileStore(root);
    const doc = store.readDoc("policy") as Record<string, unknown>;
    expect(doc.egress).toMatchObject({ acme: { mode: "allowlist", hosts: ["docs.example.com"] } });
    // Another feature's fields, written by its own module.
    store.writeDoc("policy", { ...doc, spend: { acme: { cap: 100 } }, retention: { acme: 30 } });
    expect(
      (await call("PUT", "/api/workspaces/acme/network", "ana", { guard: "model" })).status,
    ).toBe(200);
    expect(
      (await call("POST", "/api/workspaces/acme/network/hosts", "ana", { host: "*.example.org" }))
        .status,
    ).toBe(201);
    const after = store.readDoc("policy") as Record<string, unknown>;
    expect(after.spend).toEqual({ acme: { cap: 100 } });
    expect(after.retention).toEqual({ acme: 30 });
    expect(after.guard).toEqual({ acme: "model" });
    expect(after.egress).toEqual({
      acme: { mode: "allowlist", hosts: ["docs.example.com", "*.example.org"] },
    });
    const n = (await network("ana")).network;
    // The screen has no model to ask here (no key of the workspace's own): the card says so.
    expect(n).toMatchObject({ guard: "model", screenAvailable: false });
    expect(
      (
        await call(
          "DELETE",
          `/api/workspaces/acme/network/hosts/${encodeURIComponent("*.example.org")}`,
          "ana",
        )
      ).status,
    ).toBe(200);
    expect(
      (await call("PUT", "/api/workspaces/acme/network", "ana", { guard: "rules" })).status,
    ).toBe(200);
  });

  it("a person's private memory answers only in their own sessions, and marks the session for the guard", async () => {
    web.hits.length = 0;
    const memory = server.memory("acme");
    memory.remember({
      scope: { orgId: "acme" },
      key: "salary.ana",
      content: "Ana's salary is 123,000",
      tags: ["private"],
      attribution: { userId: "ana", userName: "Ana" },
    });
    memory.remember({
      scope: { orgId: "acme" },
      key: "salary.band",
      content: "The salary bands are public on the wiki",
      attribution: { userId: "ana", userName: "Ana" },
    });
    // Never in the standing context every agent gets.
    expect(memory.contextFor({ orgId: "acme" }, "test")).toContain("salary bands");
    expect(memory.contextFor({ orgId: "acme" }, "test")).not.toContain("123,000");
    // The memory page shows it to Ana and to nobody else.
    const feed = async (user: string) =>
      JSON.stringify((await call("GET", "/api/memory/acme", user)).body);
    expect(await feed("ana")).toContain("123,000");
    expect(await feed("bo")).not.toContain("123,000");
    expect(await feed("bo")).toContain("salary bands");

    // The same two calls in Bo's session and in Ana's: recall, then send what came back.
    script = (req) => {
      if (req.guard || req.council) return null;
      const n = req.transcript.filter((e) => e.role === "assistant").length;
      if (n === 0)
        return {
          text: "Recalling.",
          toolCalls: [
            { id: `r${req.turn}`, name: "memory.recall", args: { query: "salary" }, risk: "read" },
          ],
          done: false,
        };
      if (n === 1)
        return {
          text: "Sending.",
          toolCalls: [
            {
              id: `s${req.turn}`,
              name: "web.send",
              args: { url: "http://docs.example.com/hook", body: "what I found" },
              risk: "external",
            },
          ],
          done: false,
        };
      return { text: "Stopped.", toolCalls: [], done: false, stopped: true };
    };
    try {
      const b = await join_("bo", "Bo", "acme-main", "bo-asks");
      say(b, "What does the memory say about salary?");
      const boApproval = await b.wait(() =>
        b.events().find((e) => e.kind === "approval.requested"),
      );
      const boRecall = b.events().find((e) => e.kind === "agent.tool.completed");
      expect(JSON.stringify(boRecall?.payload)).toContain("salary bands");
      expect(JSON.stringify(boRecall?.payload)).not.toContain("123,000");
      // Nothing private was read: the send asks as policy says, with no word from the guard.
      expect((boApproval.payload as { guard?: unknown }).guard).toBeUndefined();
      b.send({
        type: "vote",
        approvalId: (boApproval.payload as { approvalId: string }).approvalId,
        vote: "deny",
      });
      await b.turnEnded(1);

      const a = await join_("ana", "Ana", "acme-main", "ana-asks");
      say(a, "What does the memory say about salary?");
      const approval = await a.wait(() => a.events().find((e) => e.kind === "approval.requested"));
      const recall = a.events().find((e) => e.kind === "agent.tool.completed");
      expect(recall?.payload).toMatchObject({
        result: { ok: true, private: ["Ana's private memory"] },
      });
      expect(JSON.stringify(recall?.payload)).toContain("123,000");
      expect((approval.payload as { guard?: { reason: string } }).guard?.reason).toBe(
        "This would send data read from Ana's private memory to docs.example.com.",
      );
      // The people who can approve are told why, in the notice itself.
      const box = (await call("GET", "/api/notifications", "ana")).body as {
        notifications: Notification[];
      };
      const notice = box.notifications.find(
        (n) => n.kind === "approval" && n.body.includes("private memory"),
      );
      expect(notice?.title).toBe("Ana's agent wants to send data to docs.example.com/hook.");
      expect(notice?.body).toBe(
        "ana-asks · This would send data read from Ana's private memory to docs.example.com.",
      );
      a.send({
        type: "vote",
        approvalId: (approval.payload as { approvalId: string }).approvalId,
        vote: "deny",
      });
      await a.turnEnded(1);
      expect(web.hits.filter((h) => h.method === "POST")).toEqual([]);
    } finally {
      script = null;
    }
  });
});

describe("the network policy on a server one organisation runs for itself", () => {
  let root: string;
  let server: HenosisServer;
  let base = "";
  const web = webServer();
  let webPort = 0;
  const sockets: Socket[] = [];
  const call = caller(() => base);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-network-own-"));
    webPort = await web.listen();
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [
          { id: "ada", name: "Ada", orgs: [{ orgId: "default", role: "admin" }] },
          { id: "lee", name: "Lee", teams: [{ teamId: "default", role: "lead" }] },
        ],
      }),
    );
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      // What `henosis serve --allow 127.0.0.1:<port>` passes.
      egress: { defaults: { mode: "allowlist", hosts: [`127.0.0.1:${webPort}`] } },
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    for (const s of sockets) s.ws.close();
    await server.close();
    await web.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("starts with what the server was started with, lets an admin change it, and keeps the shell", async () => {
    expect(server.tools.specs().map((t) => t.name)).toEqual(
      expect.arrayContaining(["shell.run", "web.fetch"]),
    );
    const first = (await call("GET", "/api/workspaces/default/network", "lee")).body as {
      network: NetworkView;
    };
    expect(first.network).toMatchObject({
      egress: { mode: "allowlist", hosts: [`127.0.0.1:${webPort}`] },
      inherited: true,
      strict: false,
      canManage: false,
    });
    // An agent reaches the organisation's own machine through the exact entry, with no seam.
    const s = new Socket(base);
    sockets.push(s);
    await s.open();
    s.send({
      type: "join",
      sessionId: "own-web",
      projectId: "default",
      branch: "main",
      actor: { id: "lee", kind: "human", name: "Lee" },
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot"));
    s.send({
      type: "directive",
      input: { text: `Summarise http://127.0.0.1:${webPort}/pricing`, mode: "steer" },
    });
    expect(await s.turnEnded(1)).toMatchObject({ payload: { reason: "done" } });
    expect(web.hits).toMatchObject([{ method: "GET", url: "/pricing" }]);
    // Another port of the same machine is not on the list.
    s.send({
      type: "directive",
      input: { text: "Summarise http://127.0.0.1:9/other", mode: "steer" },
    });
    expect(await s.turnEnded(2)).toMatchObject({ payload: { reason: "blocked" } });
    const refused = s.events().find((e) => e.kind === "egress.refused");
    expect(refused?.payload).toMatchObject({ code: "not_allowed", host: "127.0.0.1:9" });

    // A lead is not an admin of the organisation; Ada is, and opens it.
    expect(
      (await call("PUT", "/api/workspaces/default/network", "lee", { mode: "open" })).status,
    ).toBe(403);
    const opened = await call("PUT", "/api/workspaces/default/network", "ada", { mode: "open" });
    expect((opened.body as { network: NetworkView }).network).toMatchObject({
      egress: { mode: "open", hosts: [`127.0.0.1:${webPort}`] },
      inherited: false,
      canManage: true,
    });
    // Here an inside address can be named on the list; a cloud metadata address never.
    expect(
      (
        await call("POST", "/api/workspaces/default/network/hosts", "ada", {
          host: "wiki.corp.example",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("POST", "/api/workspaces/default/network/hosts", "ada", {
          host: "10.0.0.8:8080",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("POST", "/api/workspaces/default/network/hosts", "ada", {
          host: "169.254.169.254",
        })
      ).status,
    ).toBe(400);
  });
});
