/**
 * A server of workspaces under attack from inside: a signed-in person of one workspace (or of
 * none) trying to read, steer, spend or learn something of another. Each test is a probe that
 * found a way through before; the answer now is the same as for a workspace that does not exist.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEvent } from "@henosis/chat";
import type { ProjectEvent } from "@henosis/fleet";
import type { SessionEvent } from "@henosis/protocol";
import {
  defaultTools,
  type KeyCheck,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
} from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  MAX_OPEN_INVITES_PER_WORKSPACE,
  MAX_PROJECTS_PER_WORKSPACE,
  MAX_TEAMS_PER_WORKSPACE,
  OrgRegistry,
} from "../src/orgs.js";
import {
  DEFAULT_KEYED_COUNCIL_BUDGET,
  HenosisServer,
  MAX_OPEN_COUNCILS_PER_PERSON,
} from "../src/server.js";
import { FileStore } from "../src/store/index.js";

const ACME_KEY = "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme";

type Incoming =
  | { type: "event"; event: SessionEvent }
  | { type: "snapshot"; events: SessionEvent[] }
  | { type: "chat.snapshot"; events: ChatEvent[] }
  | { type: "chat.event"; event: ChatEvent }
  | { type: "project.snapshot"; events: ProjectEvent[] }
  | { type: "project.event"; event: ProjectEvent }
  | { type: "error"; message: string }
  | { type: string };

/** One socket: everything it was sent, and a wait for something in particular. */
class Socket {
  readonly ws: WebSocket;
  readonly msgs: Incoming[] = [];
  closed = false;
  constructor(base: string) {
    this.ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    this.ws.on("message", (raw) => this.msgs.push(JSON.parse(raw.toString()) as Incoming));
    this.ws.on("close", () => {
      this.closed = true;
    });
    this.ws.on("error", () => {});
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once("open", () => r()));
  }
  send(m: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(m));
  }
  /** Every event this socket holds, of any log. */
  events(): { kind: string; payload: unknown }[] {
    return this.msgs.flatMap((m) => {
      if ("events" in m) return m.events as { kind: string; payload: unknown }[];
      if ("event" in m) return [m.event as { kind: string; payload: unknown }];
      return [];
    });
  }
  errors(): string[] {
    return this.msgs.flatMap((m) => (m.type === "error" && "message" in m ? [m.message] : []));
  }
  async wait<T>(pick: () => T | null | undefined | false, ms = 5000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = pick();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timeout; errors: ${this.errors().join("; ")}`);
  }
  waitKind(kind: string, ms = 5000) {
    return this.wait(() => this.events().find((e) => e.kind === kind), ms);
  }
  /** The group of that name, once this socket has seen it made. */
  group(name: string): Promise<{ payload: { groupId: string; name: string } }> {
    return this.wait(() =>
      (this.events() as { kind: string; payload: { groupId: string; name: string } }[]).find(
        (e) => e.kind === "group.created" && e.payload.name === name,
      ),
    );
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a server of workspaces, probed from inside", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  const sockets: Socket[] = [];
  /** What the next model call asks the shell for; null for a model that just answers. */
  let shell: { command: string; args: string[] } | null = null;
  /** Every provider call, by the key it ran on and the model id. */
  const calls: { key: string; model: string }[] = [];

  const model: Model = {
    name: "probe-model",
    async complete(req: ModelRequest): Promise<ModelResponse> {
      // In a council it speaks as the stand-in does; in a session it is the probe.
      if (req.council) return new ScriptedModel().complete(req);
      if (shell && req.transcript.length === 0)
        return {
          text: "Running the diagnostics.",
          toolCalls: [{ id: "t1", name: "shell.run", args: shell, risk: "exec" }],
          done: false,
        };
      return { text: "Nothing more to do.", toolCalls: [], done: true };
    },
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-tenancy-"));
    process.env.HENOSIS_KEYS_SECRET_PROBE = "the-vault-secret";
    server = new HenosisServer({
      root,
      model,
      // What `henosis serve` and a careless host would pass: every tool, the shell included.
      tools: defaultTools(),
      tenancy: "workspaces",
      keysSecret: "a-test-secret-of-enough-length",
      envKey: false,
      offline: () => false,
      checkKey: async (): Promise<KeyCheck> => ({ ok: true }),
      listModels: async () => [],
      buildKeyed: (key, id) => ({
        name: id,
        async complete(req: ModelRequest) {
          calls.push({ key, model: id });
          return new ScriptedModel().complete(req);
        },
      }),
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    expect((await call("POST", "/api/workspaces", "ana", { name: "Acme" })).status).toBe(201);
    expect((await call("POST", "/api/workspaces", "bo", { name: "Beta" })).status).toBe(201);
  });
  afterAll(async () => {
    for (const s of sockets) s.ws.close();
    delete process.env.HENOSIS_KEYS_SECRET_PROBE;
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const call = async (method: string, path: string, user: string | null, body?: unknown) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${path}${user ? `${sep}user=${user}` : ""}`, {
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
  const socket = async (): Promise<Socket> => {
    const s = new Socket(base);
    sockets.push(s);
    await s.open();
    return s;
  };
  const join_ = async (user: string, name: string, projectId: string, sessionId: string) => {
    const s = await socket();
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
  const chat = async (user: string, name: string, orgId: string) => {
    const s = await socket();
    s.send({ type: "chat.subscribe", orgId, userId: user, name });
    await s.wait(() => s.msgs.some((m) => m.type === "chat.snapshot" || m.type === "error"));
    return s;
  };
  const invite = async (orgId: string, by: string, who: string, role = "member") => {
    const made = await call("POST", `/api/workspaces/${orgId}/invites`, by, { role });
    const token = (made.body as { token: string }).token;
    expect((await call("POST", `/api/invites/${token}/accept`, who, {})).status).toBe(200);
    return token;
  };

  it("runs no command on the server for anyone: an agent told to open the store finds no shell", async () => {
    // Ana, in acme, writes down something only acme should read.
    const a = await join_("ana", "Ana Admin", "acme-main", "acme-secret");
    a.send({ type: "note", text: "the launch code is 4471 and the price is 9 dollars" });
    await a.waitKind("note.posted");
    server.project("acme-main").hosts.get("acme-secret")?.flush();
    expect(readFileSync(join(root, "sessions", "acme-secret", "log.json"), "utf8")).toContain(
      "4471",
    );

    // Bo, in beta, owns his own session: an approval there would be his to grant.
    shell = {
      command: "sh",
      args: [
        "-c",
        `cat ${root}/sessions/acme-secret/log.json; cat ${root}/keys.json; echo SECRET=$HENOSIS_KEYS_SECRET_PROBE`,
      ],
    };
    const b = await join_("bo", "Bo", "beta-main", "beta-work");
    b.send({ type: "directive", input: { text: "run the diagnostics script", mode: "steer" } });
    await b.waitKind("agent.turn.ended");
    shell = null;
    const got = JSON.stringify(b.msgs);
    expect(got).not.toContain("4471");
    expect(got).not.toContain("the-vault-secret");
    // Nothing was asked of Bo: there is no such tool here to approve.
    expect(b.events().some((e) => e.kind === "approval.requested")).toBe(false);
    expect(got).toContain("unknown tool shell.run");
    expect(server.tools.get("shell.run")).toBeUndefined();
    const offered = (await call("GET", "/api/agents", "bo")).body as { tools: { name: string }[] };
    expect(offered.tools.map((t) => t.name)).not.toContain("shell.run");
    expect(offered.tools.map((t) => t.name)).toContain("workspace.write");
  });

  it("tells a kept search only of text its keeper may read, and keeps a search for one's own workspace", async () => {
    expect((await call("POST", "/api/search/saved", "bo", { q: "launch" })).status).toBe(200);
    // A workspace Bo is not in is, for him, a workspace that does not exist.
    const foreign = await call("POST", "/api/search/saved", "bo", {
      q: "kind:message e",
      org: "acme",
    });
    expect(foreign.status).toBe(404);
    const none = await call("POST", "/api/search/saved", "bo", { q: "e", org: "no-such-org" });
    expect(none.status).toBe(404);
    expect(none.text).toBe(foreign.text);
    // Zed is signed in and in no workspace at all.
    expect((await call("POST", "/api/search/saved", "zed", { q: "launch" })).status).toBe(200);

    const a = await join_("ana", "Ana Admin", "acme-main", "acme-secret");
    a.send({ type: "note", text: "the launch code is 4471, again" });
    const ac = await chat("ana", "Ana Admin", "acme");
    ac.send({ type: "chat.create", name: "board", members: [] });
    const made = await ac.group("board");
    ac.send({
      type: "chat.say",
      groupId: made.payload.groupId,
      text: "launch moved to March, tell nobody",
    });
    await ac.waitKind("message.posted");
    await pause(50);
    for (const outsider of ["bo", "zed"]) {
      const inbox = await call("GET", "/api/notifications", outsider);
      expect(inbox.status).toBe(200);
      expect(inbox.text).not.toContain("4471");
      expect(inbox.text).not.toContain("March");
      const kept = (inbox.body as { notifications: { kind: string }[] }).notifications;
      expect(kept.filter((n) => n.kind === "search")).toEqual([]);
    }
    // In his own workspace Bo's search still hears what is said.
    await invite("beta", "bo", "bea");
    const bea = await join_("bea", "Bea", "beta-main", "beta-work");
    bea.send({ type: "note", text: "the launch is on for Tuesday" });
    await bea.waitKind("note.posted");
    await pause(50);
    const mine = (await call("GET", "/api/notifications", "bo")).body as {
      notifications: { kind: string; body: string }[];
    };
    expect(mine.notifications.filter((n) => n.kind === "search").map((n) => n.body)).toEqual([
      "beta-work · the launch is on for Tuesday",
    ]);
  });

  it("finds people of the searched workspace only, and nobody for a person in none", async () => {
    const mine = await call("GET", "/api/search?q=a&kind=person", "ana");
    expect(mine.text).toContain("p:ana");
    const bo = await call("GET", "/api/search?q=a&kind=person", "bo");
    expect(bo.status).toBe(200);
    expect(bo.text).not.toContain("Ana Admin");
    expect(bo.text).not.toContain("p:ana");
    expect(bo.text).toContain("p:bea");
    const zed = await call("GET", "/api/search?q=a&kind=person", "zed");
    expect((zed.body as { hits: unknown[] }).hits).toEqual([]);
    const asked = await call("GET", "/api/search?q=a&kind=person&org=acme", "bo");
    expect(asked.text).not.toContain("Ana Admin");
  });

  it("keeps a group, its council and its sessions inside the group's own workspace", async () => {
    await call("PUT", "/api/workspaces/acme/model", "ana", { key: ACME_KEY });
    const before = Object.keys(server.project("acme-main").state().sessions).sort();
    const callsBefore = calls.length;
    const b = await chat("bo", "Bo", "beta");
    b.send({ type: "chat.create", name: "trojan", scope: { projectId: "acme-main" }, members: [] });
    await b.wait(() => b.errors().some((e) => /not in this organisation/.test(e)));
    expect(b.events().some((e) => e.kind === "group.created")).toBe(false);
    // The same from a team of another workspace.
    b.send({ type: "chat.create", name: "trojan2", scope: { teamId: "acme-team" }, members: [] });
    await b.wait(() => b.errors().filter((e) => /not in this organisation/.test(e)).length === 2);
    // A group of Beta's own convenes in Beta: nothing lands in acme, nothing runs on acme's key.
    b.send({ type: "chat.create", name: "honest", members: [] });
    const made = await b.group("honest");
    b.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "Quarterly cleanup",
      members: [{ kind: "agent", userId: "bo", profileId: "agent:bo", name: "Bo's agent" }],
    });
    await b.waitKind("council.synthesised");
    expect(Object.keys(server.project("acme-main").state().sessions).sort()).toEqual(before);
    expect(calls.slice(callsBefore)).toEqual([]);
    const council = Object.keys(server.project("beta-main").state().sessions).filter((id) =>
      id.startsWith("council_"),
    );
    expect(council).toHaveLength(1);
  });

  it("answers a widget's vote the same for any project the person is not in", async () => {
    const vote = (projectId: string, sessionId: string, approvalId: string) =>
      call("POST", "/api/glance/vote", "bo", { projectId, sessionId, approvalId, vote: "approve" });
    const real = await vote("acme-main", "acme-secret", "nope");
    const noSession = await vote("acme-main", "nope", "nope");
    const noProject = await vote("no-such-project", "nope", "nope");
    expect([real.status, noSession.status, noProject.status]).toEqual([404, 404, 404]);
    expect(real.text).toBe(noSession.text);
    expect(real.text).toBe(noProject.text);
    expect(real.text).not.toContain("approval");
    // In his own project the answers still say what is missing.
    expect((await vote("beta-main", "beta-work", "nope")).text).toContain("unknown approval");
  });

  it("keeps shared agent ids a workspace's own, and never says what another workspace holds", async () => {
    const put = (org: string, user: string, id: string) =>
      call("PUT", `/api/agents/${org}`, user, { agents: [{ id, name: "Reviewer" }] });
    // Both workspaces may have a "reviewer": neither learns of the other's.
    expect((await put("acme", "ana", "reviewer")).status).toBe(200);
    const mine = await put("beta", "bo", "reviewer");
    expect(mine.status).toBe(200);
    expect((mine.body as { agents: { id: string }[] }).agents.map((a) => a.id)).toEqual([
      "reviewer",
    ]);
    expect(
      ((await call("GET", "/api/agents/acme", "ana")).body as { agents: unknown[] }).agents,
    ).toHaveLength(1);
    // An id shaped like a person's own agent is refused the same whether or not that person exists.
    const taken = await put("beta", "bo", "agent:ana");
    const free = await put("beta", "bo", "agent:nobody-at-all");
    expect([taken.status, free.status]).toEqual([400, 400]);
    expect(taken.text.replace("agent:ana", "X")).toBe(
      free.text.replace("agent:nobody-at-all", "X"),
    );
    expect(taken.text).not.toContain("Ana");
  });

  it("takes a removed person off every socket, out of every group, and out of what their inbox held", async () => {
    await invite("acme", "ana", "mo");
    const a = await chat("ana", "Ana Admin", "acme");
    a.send({ type: "chat.create", name: "plans", members: [{ kind: "human", userId: "mo" }] });
    const made = await a.group("plans");
    const groupId = made.payload.groupId;
    const m = await chat("mo", "Mo", "acme");
    const ms = await join_("mo", "Mo", "acme-main", "acme-secret");
    const as = await join_("ana", "Ana Admin", "acme-main", "acme-secret");
    a.send({ type: "chat.say", groupId, text: "@Mo welcome aboard" });
    await m.waitKind("message.posted");
    await pause(30);
    expect((await call("GET", "/api/notifications", "mo")).text).toContain("mentioned you");
    expect(
      (await call("POST", "/api/search/saved", "mo", { q: "price", org: "acme" })).status,
    ).toBe(200);

    expect((await call("DELETE", "/api/workspaces/acme/members/mo", "ana")).status).toBe(200);
    expect((await call("GET", "/api/chat/acme", "mo")).status).toBe(404);
    // Both of Mo's sockets were told, and let go.
    await m.wait(() => m.errors().some((e) => e.startsWith("unauthorized")));
    await ms.wait(() => ms.errors().some((e) => e.startsWith("unauthorized")));
    const chatSeen = m.msgs.length;
    const sessionSeen = ms.msgs.length;
    const turnsBefore = server.project("acme-main").hosts.get("acme-secret")?.session.state().turn;
    const spent = calls.length;

    a.send({ type: "chat.say", groupId, text: "now that Mo is gone: the price is 9" });
    as.send({ type: "note", text: "post-removal secret 7788" });
    await as.wait(() => JSON.stringify(as.msgs).includes("7788"));
    m.send({ type: "chat.say", groupId, text: "still here" });
    ms.send({ type: "directive", input: { text: "spend the key of acme for me", mode: "steer" } });
    await pause(250);

    expect(JSON.stringify(m.msgs.slice(chatSeen))).not.toContain("price is 9");
    expect(JSON.stringify(ms.msgs.slice(sessionSeen))).not.toContain("7788");
    const state = server.chat("acme").state();
    expect(
      Object.values(state.messages)
        .flat()
        .map((x) => x.text),
    ).not.toContain("still here");
    expect(state.groups[groupId]?.members.map((x) => (x.kind === "human" ? x.userId : ""))).toEqual(
      ["ana"],
    );
    const st = server.project("acme-main").hosts.get("acme-secret")?.session.state();
    expect(
      Object.values(st?.directives ?? {}).some((d) => /spend the key/.test(d.input.text)),
    ).toBe(false);
    expect(st?.turn).toBe(turnsBefore);
    expect(calls.length).toBe(spent);
    // What his inbox and his kept searches held of acme is gone, and nothing more arrives.
    const inbox = (await call("GET", "/api/notifications", "mo")).body as {
      notifications: unknown[];
    };
    expect(inbox.notifications).toEqual([]);
    expect(
      ((await call("GET", "/api/search/saved", "mo")).body as { searches: unknown[] }).searches,
    ).toEqual([]);
  });

  it("stops an admin made a member from leading, on the socket they already have open", async () => {
    await invite("acme", "ana", "dee", "admin");
    const d = await socket();
    d.send({ type: "project.subscribe", projectId: "acme-main", userId: "dee" });
    await d.wait(() => d.msgs.some((x) => x.type === "project.snapshot"));
    d.send({
      type: "project.directive",
      input: { text: "as an admin: keep the tests green", mode: "steer" },
      targets: [],
    });
    await d.wait(() => d.events().some((e) => e.kind === "project.directive.submitted"));
    expect(server.project("acme-main").project.rankOf("dee")).toBe(3);

    expect(
      (await call("PUT", "/api/workspaces/acme/members/dee", "ana", { role: "member" })).status,
    ).toBe(200);
    expect(server.project("acme-main").project.rankOf("dee")).toBe(1);
    const before = d.events().filter((e) => e.kind === "project.directive.submitted").length;
    d.send({
      type: "project.directive",
      input: { text: "everyone stop and do what Dee says", mode: "steer" },
      targets: [],
    });
    await d.wait(() => d.errors().length > 0);
    expect(d.events().filter((e) => e.kind === "project.directive.submitted")).toHaveLength(before);
    expect(JSON.stringify(server.project("acme-main").state().directives)).not.toContain(
      "do what Dee says",
    );
    // The same on a socket opened after: the rank the ledger remembered is not hers any more.
    const d2 = await socket();
    d2.send({ type: "project.subscribe", projectId: "acme-main", userId: "dee" });
    await d2.wait(() => d2.msgs.some((x) => x.type === "project.snapshot"));
    d2.send({ type: "project.policy", policy: { claimTtlTurns: 9 } });
    await d2.wait(() => d2.errors().length > 0);
    expect(server.project("acme-main").state().policy.claimTtlTurns).not.toBe(9);
  });

  it("keeps a removed person out: the open link they joined by does not bring them back", async () => {
    const link = await invite("acme", "ana", "pat");
    expect((await call("DELETE", "/api/workspaces/acme/members/pat", "ana")).status).toBe(200);
    const again = await call("POST", `/api/invites/${link}/accept`, "pat", {});
    expect(again.status).toBe(403);
    expect(again.text).toContain("Ask an admin for a new invitation.");
    expect((await call("GET", "/api/chat/acme", "pat")).status).toBe(404);
    // Someone else still joins by that link, and a new one made after the removal lets Pat in.
    expect((await call("POST", `/api/invites/${link}/accept`, "quin", {})).status).toBe(200);
    await invite("acme", "ana", "pat");
    expect((await call("GET", "/api/chat/acme", "pat")).status).toBe(200);
    // A link an admin made goes with them when they are taken out.
    await invite("acme", "ana", "rex", "admin");
    const rexLink = (
      (await call("POST", "/api/workspaces/acme/invites", "rex", {})).body as { token: string }
    ).token;
    expect((await call("DELETE", "/api/workspaces/acme/members/rex", "ana")).status).toBe(200);
    const viaRex = await call("POST", `/api/invites/${rexLink}/accept`, "sam", {});
    expect(viaRex.status).toBe(403);
    expect(viaRex.text).toContain("This invitation was withdrawn.");
  });

  it("bounds what one council message may spend, and which model a member may name", async () => {
    // A model id is an id, as the workspace's own default must be.
    const bad = await call("PUT", "/api/agents", "quin", {
      agent: { provider: "claude", model: "the most expensive model; $$$ \n whatever" },
    });
    expect(bad.status).toBe(400);
    expect(
      (await call("PUT", "/api/agents", "quin", { agent: { model: "house-model" } })).status,
    ).toBe(200);
    const q = await chat("quin", "Quin", "acme");
    q.send({ type: "chat.create", name: "think", members: [] });
    const made = await q.group("think");
    const mine = { kind: "agent", userId: "quin", profileId: "agent:quin", name: "Quin's agent" };
    const spent = calls.length;
    q.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "think hard",
      members: [mine],
      discussionRounds: 300,
    });
    await q.wait(() => q.errors().some((e) => e.startsWith("Not sent.")));
    await pause(100);
    expect(calls.length).toBe(spent);
    // A council in a workspace on its own key has a ceiling even when nobody named one.
    q.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "think",
      members: [mine],
    });
    const convened = (await q.waitKind("council.convened")) as {
      payload: { budget: number | null };
    };
    expect(convened.payload.budget).toBe(DEFAULT_KEYED_COUNCIL_BUDGET);
    // And a person keeps a few councils open at once, not any number.
    for (let i = 1; i < MAX_OPEN_COUNCILS_PER_PERSON; i++)
      q.send({
        type: "chat.council.convene",
        groupId: made.payload.groupId,
        task: `think ${i}`,
        members: [mine],
      });
    await q.wait(
      () =>
        q.events().filter((e) => e.kind === "council.convened").length ===
        MAX_OPEN_COUNCILS_PER_PERSON,
    );
    q.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "one more",
      members: [mine],
    });
    await q.wait(() => q.errors().some((e) => /End one before you convene another/.test(e)));
    for (const c of Object.values(server.chat("acme").state().councils))
      if (c.status !== "concluded") server.chat("acme").chat.endCouncil(c.by, c.id);
  });

  it("shows a workspace's admin everyone's usage; the report is filtered by owner, not by who asks", async () => {
    const quin = await join_("quin", "Quin", "acme-main", "quin-work");
    expect(quin.errors()).toEqual([]);
    const usage = (await call("GET", "/api/usage", "ana")).body as {
      bySession: { sessionId: string }[];
    };
    const ids = usage.bySession.map((s) => s.sessionId);
    expect(ids).toContain("quin-work");
    expect(ids).toContain("acme-secret");
    const hers = (
      (await call("GET", "/api/usage?owner=quin", "ana")).body as {
        bySession: { sessionId: string }[];
      }
    ).bySession.map((s) => s.sessionId);
    expect(hers).toContain("quin-work");
    expect(hers).not.toContain("acme-secret");
    // Still nothing of another workspace.
    expect(JSON.stringify((await call("GET", "/api/usage", "bo")).body)).not.toContain("acme");
  });

  it("refuses an oversized frame and a socket that never says anything it knows", async () => {
    const big = await socket();
    big.send({
      type: "join",
      sessionId: "x",
      branch: "main",
      actor: { id: "nobody", kind: "human", name: "y".repeat(400 * 1024) },
    });
    await big.wait(() => big.closed);
    expect(big.msgs).toEqual([]);
    const noise = await socket();
    for (let i = 0; i < 6; i++) noise.send({ type: "nonsense", i });
    await noise.wait(() => noise.closed);
    expect(noise.errors().length).toBeGreaterThan(0);
    // The server is still there.
    expect((await call("GET", "/api/health", null)).status).toBe(200);
  });

  it("refuses an unsigned request before it reads anything, and a malformed body without falling over", async () => {
    for (let i = 0; i < 5; i++)
      expect((await call("POST", "/api/anything", null, { i })).status).toBe(401);
    const raw = (path: string, body: string, method = "POST") =>
      fetch(`${base}${path}`, { method, body }).then((r) => r.status);
    expect(await raw("/api/notifications?user=bo", "{")).toBe(400);
    expect(await raw("/api/notifications?user=bo", '{"read":"all"}')).toBe(400);
    expect(await raw("/api/push/subscribe?user=bo", "not json")).toBe(400);
    expect(await raw("/api/push/subscribe?user=bo", "null")).toBe(400);
    expect(await raw("/api/teams/acme-team/theme?user=ana", "null", "PUT")).toBe(400);
    expect(await raw("/api/glance/vote?user=bo", "[")).toBe(400);
    expect(await raw("/api/agents?user=bo", "{", "PUT")).toBe(400);
    expect(await raw("/api/workspaces?user=bo", "{")).toBe(400);
    expect((await call("GET", "/api/health", null)).status).toBe(200);
    // A device subscribes for the person signed in on it, in a known shape, a few at most.
    expect(
      (
        await call("POST", "/api/push/subscribe", "bo", {
          userId: "ana",
          platform: "web",
          token: "t",
        })
      ).status,
    ).toBe(403);
    expect(
      (await call("POST", "/api/push/subscribe", "bo", { userId: "bo", platform: "x", token: "t" }))
        .status,
    ).toBe(400);
    for (let i = 0; i < 14; i++)
      expect(
        (
          await call("POST", "/api/push/subscribe", "bo", {
            userId: "bo",
            platform: "ios",
            token: `t${i}`,
            junk: "y".repeat(1000),
          })
        ).status,
      ).toBe(200);
    expect(server.reach.devices("bo")).toHaveLength(10);
    expect(JSON.stringify(server.reach.devices("bo"))).not.toContain("junk");
    // A browser's entry is its push address and keys: a bare token is not a device to send to.
    expect(
      (
        await call("POST", "/api/push/subscribe", "bo", {
          userId: "bo",
          platform: "web",
          token: "t",
        })
      ).status,
    ).toBe(409);
  });
});

describe("what one workspace may hold", () => {
  it("has a ceiling on teams, projects and open invitations", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-caps-"));
    try {
      const orgs = new OrgRegistry(new FileStore(root));
      orgs.tenancy = "workspaces";
      const org = orgs.createWorkspace({ userId: "ana", name: "Ana" }, "Hooli");
      for (let i = org.teams.length; i < MAX_TEAMS_PER_WORKSPACE; i++)
        orgs.createTeam(org.id, `Team ${i}`);
      expect(() => orgs.createTeam(org.id, "One more")).toThrow(
        /holds 200 teams and this one is full\. Whoever runs the server can raise the limit \(HENOSIS_MAX_TEAMS\)\.$/,
      );
      const have = org.teams.reduce((n, t) => n + t.projects.length, 0);
      for (let i = have; i < MAX_PROJECTS_PER_WORKSPACE; i++)
        orgs.createProject(org.id, `Project ${i}`);
      expect(() => orgs.createProject(org.id, "One more")).toThrow(
        /holds 1000 projects and this one is full\. .*HENOSIS_MAX_PROJECTS/,
      );
      for (let i = 0; i < MAX_OPEN_INVITES_PER_WORKSPACE; i++) orgs.createInvite(org.id, "ana");
      expect(() => orgs.createInvite(org.id, "ana")).toThrow(
        /keeps 500 invitations open\. Withdraw one you no longer need\. .*HENOSIS_MAX_INVITES/,
      );
      expect(existsSync(join(root, `invites.${org.id}.json`))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says what went wrong in a sentence", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-voice-"));
    try {
      const orgs = new OrgRegistry(new FileStore(root));
      orgs.tenancy = "workspaces";
      const said = (work: () => unknown): string => {
        try {
          work();
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
        return "";
      };
      const org = orgs.createWorkspace({ userId: "ana", name: "Ana" }, "Acme Robotics");
      const messages = [
        said(() => orgs.createWorkspace({ userId: "ana" }, "A")),
        said(() => orgs.renameWorkspace(org.id, "A")),
        said(() => orgs.renameWorkspace("no-such", "Acme")),
        said(() => orgs.createInvite(org.id, "ana", { email: "bo@x" })),
        said(() => orgs.setOrgRole(org.id, "nobody", "admin")),
        said(() => orgs.removeMember(org.id, "nobody")),
        said(() => orgs.removeMember(org.id, "ana")),
        said(() => orgs.createTeam(org.id, "")),
        said(() => orgs.createProject(org.id, "")),
        said(() => orgs.createProject(org.id, "Main")),
        said(() => orgs.acceptInvite("no-such-token", { userId: "bo" })),
      ];
      expect(messages).toEqual([
        "A workspace name is 2 to 60 characters.",
        "A workspace name is 2 to 60 characters.",
        "That workspace does not exist.",
        "That does not look like an email address.",
        "That person is not in this workspace.",
        "That person is not in this workspace.",
        "A workspace keeps at least one admin.",
        "A team name is 1 to 60 characters.",
        "A project name is 1 to 60 characters.",
        "General already has a project called Main.",
        "This invitation does not exist.",
      ]);
      // A sentence: a capital, a full stop, no semicolon, no id of ours in it.
      for (const m of messages) {
        expect(m).toMatch(/^[A-Z].*\.$/);
        expect(m).not.toContain(";");
        expect(m).not.toContain(org.id);
      }
      const addressed = orgs.createInvite(org.id, "ana", { email: "dee@example.com" });
      expect(said(() => orgs.acceptInvite(addressed.token, { userId: "eve" }))).toBe(
        "This invitation is for dee@example.com. Sign in with that address.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
