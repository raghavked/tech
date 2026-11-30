/**
 * The one-org server (`henosis serve`) under the things that went wrong before launch: a plain
 * kill, a second socket of someone already in the room, a board that showed a waiting session
 * as it was a turn ago, a notice that called a refused run finished, a group read by someone
 * outside it, and a request body that is not what a route expects.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEvent } from "@henosis/chat";
import type { SessionEvent } from "@henosis/protocol";
import { defaultTools, escapesWorkspace, ScriptedModel, shellEnv } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { finishedWhat } from "../src/notify.js";
import { HenosisServer } from "../src/server.js";

type Incoming =
  | { type: "event"; event: SessionEvent }
  | { type: "snapshot"; events: SessionEvent[] }
  | { type: "chat.snapshot"; events: ChatEvent[] }
  | { type: "chat.event"; event: ChatEvent }
  | { type: "error"; message: string }
  | { type: string };

class Socket {
  readonly ws: WebSocket;
  readonly msgs: Incoming[] = [];
  closed = false;
  constructor(url: string) {
    this.ws = new WebSocket(url);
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
  /** The session events this socket holds: the snapshot's, then each one after. */
  session(): SessionEvent[] {
    return this.msgs.flatMap((m) => {
      if (m.type === "snapshot" && "events" in m) return m.events as SessionEvent[];
      if (m.type === "event" && "event" in m) return [m.event as SessionEvent];
      return [];
    });
  }
  /** The chat events of the last snapshot this socket was sent, then each one after it. */
  chat(): ChatEvent[] {
    const last = this.msgs.map((m) => m.type).lastIndexOf("chat.snapshot");
    return this.msgs.slice(Math.max(0, last)).flatMap((m) => {
      if (m.type === "chat.snapshot" && "events" in m) return m.events as ChatEvent[];
      if (m.type === "chat.event" && "event" in m) return [m.event as ChatEvent];
      return [];
    });
  }
  errors(): string[] {
    return this.msgs.flatMap((m) => (m.type === "error" && "message" in m ? [m.message] : []));
  }
  async wait<T>(pick: () => T | null | undefined | false, ms = 6000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = pick();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timeout; errors: ${this.errors().join("; ")}`);
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a plain stop", () => {
  it("ends every open socket, frees the port, and does not wait on a client that stays", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-stop-"));
    const server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    const port = await server.listen(0);
    try {
      const ana = new Socket(`ws://127.0.0.1:${port}/ws`);
      await ana.open();
      ana.send({
        type: "join",
        sessionId: "stays",
        branch: "main",
        actor: { id: "ana", kind: "human", name: "Ana" },
      });
      await ana.wait(() => ana.msgs.some((m) => m.type === "snapshot"));
      // A keep-alive HTTP connection is held open as well, as a browser holds one.
      const keep = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { connection: "keep-alive" },
      });
      expect(keep.status).toBe(200);
      const t0 = Date.now();
      await server.close();
      // The client did nothing: the server ended the socket, so the app says "Reconnecting".
      expect(Date.now() - t0).toBeLessThan(1500);
      await ana.wait(() => ana.closed, 2000);
      // The port is free the moment close resolves: the next server binds it.
      await new Promise<void>((resolve, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
      });
      await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the one-org server", () => {
  let root: string;
  let server: HenosisServer;
  let port: number;
  const sockets: Socket[] = [];
  const url = () => `ws://127.0.0.1:${port}/ws`;
  const http = () => `http://127.0.0.1:${port}`;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-hardening-"));
    server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    port = await server.listen(0);
  });
  afterAll(async () => {
    for (const s of sockets) s.ws.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const socket = async (): Promise<Socket> => {
    const s = new Socket(url());
    sockets.push(s);
    await s.open();
    return s;
  };
  const join_ = async (id: string, name: string, sessionId: string, title?: string) => {
    const s = await socket();
    s.send({
      type: "join",
      sessionId,
      projectId: "default",
      branch: "main",
      ...(title ? { title } : {}),
      actor: { id, kind: "human", name },
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot"));
    return s;
  };
  const chat = async (id: string, name: string) => {
    const s = await socket();
    s.send({ type: "chat.subscribe", orgId: "default", userId: id, name });
    await s.wait(() => s.msgs.some((m) => m.type === "chat.snapshot"));
    return s;
  };
  const stateOf = (sessionId: string) => {
    const h = server.project("default").hosts.get(sessionId);
    if (!h) throw new Error(`no session ${sessionId}`);
    return h.session.state();
  };

  it("seats the agent once, as the session is made, under the name the stream gives it", async () => {
    const ana = await join_("ana", "Ana", "seat", "Checkout");
    const joins = () =>
      ana.session().flatMap((e) => (e.kind === "participant.joined" ? [e.payload.actor] : []));
    // Before anyone does anything: the agent is in, as "Ana's agent", then Ana.
    expect(joins().map((a) => `${a.kind}:${a.name}`)).toEqual(["agent:Ana's agent", "human:Ana"]);
    // A note to the team is never sent to the agent, and nothing "joins" because of it.
    ana.send({ type: "note", text: "for the team only" });
    await ana.wait(() => ana.session().some((e) => e.kind === "note.posted"));
    await pause(60);
    expect(joins()).toHaveLength(2);
    expect(JSON.stringify(ana.session())).not.toContain('"name":"Agent"');
    const md = await (await fetch(`${http()}/api/sessions/seat/export.md`)).text();
    expect(md).not.toContain("Agent as contributor");
    expect(md).toContain("Ana's agent");
  });

  it("joins a person once per arrival: a second socket of theirs is not a second join", async () => {
    const ana = await join_("ana", "Ana", "toast");
    const bo = await join_("bo", "Bo", "toast");
    await ana.wait(() => ana.session().filter((e) => e.kind === "participant.joined").length === 3);
    ana.send({ type: "handoff.request", to: "bo" });
    const offered = await bo.wait(() => bo.session().find((e) => e.kind === "handoff.requested"));
    // Bo takes the baton from a toast: the inbox opens its own socket to the session to do it.
    const toast = await join_("bo", "Bo", "toast");
    toast.send({
      type: "handoff.accept",
      handoffId: offered.kind === "handoff.requested" ? offered.payload.handoffId : "",
    });
    await ana.wait(() => ana.session().some((e) => e.kind === "handoff.accepted"));
    const joined = ana
      .session()
      .flatMap((e) => (e.kind === "participant.joined" ? [e.payload.actor.id] : []));
    expect(joined).toEqual(["agent", "ana", "bo"]);
    expect(stateOf("toast").driver).toBe("bo");
    // Nobody is told Bo joined a second time.
    const told = server.notifier.list("ana").filter((n) => n.kind === "joined" && n.who === "Bo");
    expect(told).toHaveLength(1);
    // The toast's socket goes; Bo is still here on his first one, so nobody "left".
    toast.ws.close();
    await pause(80);
    expect(ana.session().some((e) => e.kind === "participant.left")).toBe(false);
    expect(stateOf("toast").participants.bo?.present).toBe(true);
    // When his last socket goes he leaves, and coming back is a new arrival.
    bo.ws.close();
    await ana.wait(() => ana.session().some((e) => e.kind === "participant.left"));
    await join_("bo", "Bo", "toast");
    await ana.wait(() => ana.session().filter((e) => e.kind === "participant.joined").length === 4);
  });

  it("keeps the board's report of a session current while it waits, not as it was a turn ago", async () => {
    const ana = await join_("ana", "Ana", "waits", "Billing page");
    const report = () => server.project("default").state().sessions.waits?.report ?? null;
    expect(report()).toBeNull();
    ana.send({ type: "directive", input: { text: "Build a billing page", mode: "steer" } });
    const asked = await ana.wait(() => ana.session().find((e) => e.kind === "approval.requested"));
    // The first turn has not ended: it waits on the test run. The ledger already says so.
    expect(stateOf("waits").currentTurn).not.toBeNull();
    const waiting = report();
    expect(waiting).not.toBeNull();
    expect(waiting?.pendingApprovals).toBe(1);
    expect(waiting?.status).toBe(stateOf("waits").status);
    expect(waiting?.usage).toEqual(stateOf("waits").usage);
    expect((waiting?.usage.input ?? 0) + (waiting?.usage.output ?? 0)).toBeGreaterThan(0);
    // No summary of a turn that is over rides on a turn that is open.
    expect(waiting?.summary).toBe("");
    const rows = (await (await fetch(`${http()}/api/projects/default/sessions`)).json()) as {
      sessionId: string;
      report: { pendingApprovals: number } | null;
    }[];
    expect(rows.find((r) => r.sessionId === "waits")?.report?.pendingApprovals).toBe(1);
    // Denied: the count falls at once, and the turn ends stopped, not done.
    ana.send({
      type: "vote",
      approvalId: asked.kind === "approval.requested" ? asked.payload.approvalId : "",
      vote: "deny",
    });
    const ended = await ana.wait(() => ana.session().find((e) => e.kind === "agent.turn.ended"));
    expect(report()?.pendingApprovals).toBe(0);
    expect(ended.kind === "agent.turn.ended" && ended.payload).toMatchObject({
      reason: "blocked",
      summary: "The test run did not go ahead. Stopping here until the team decides.",
    });
    // It does not ask again by itself, and nobody is told it finished.
    await pause(150);
    expect(ana.session().filter((e) => e.kind === "approval.requested")).toHaveLength(1);
    const inbox = server.notifier.list("ana").filter((n) => n.link.endsWith("/s/waits"));
    expect(inbox.filter((n) => n.kind === "done")).toEqual([]);
    const stopped = inbox.find((n) => n.verb === "stopped:");
    expect(stopped).toMatchObject({
      kind: "blocked",
      title: "Ana's agent stopped: The test run did not go ahead.",
      body: "Billing page · it waits for your word",
    });
  });

  it("says what a finished turn finished: no marker, no second full stop", async () => {
    const ana = await join_("ana", "Ana", "done", "Tax lines");
    ana.send({ type: "directive", input: { text: "Add the tax lines", mode: "steer" } });
    const asked = await ana.wait(() => ana.session().find((e) => e.kind === "approval.requested"));
    ana.send({
      type: "vote",
      approvalId: asked.kind === "approval.requested" ? asked.payload.approvalId : "",
      vote: "approve",
    });
    const ended = await ana.wait(() => ana.session().find((e) => e.kind === "agent.turn.ended"));
    expect(ended.kind === "agent.turn.ended" && ended.payload.summary).toMatch(/^DONE Done: plan /);
    const done = server.notifier
      .list("ana")
      .find((n) => n.kind === "done" && n.link.endsWith("/s/done"));
    expect(done?.title).toMatch(
      /^Ana's agent finished plan [0-9a-f]+, module, tests [0-9a-f]+ complete\.$/,
    );
    expect(done?.title).not.toContain("..");
    expect(done?.title).not.toMatch(/finished Done/i);
    expect(finishedWhat("DONE Done: plan c8, module, tests c8 complete.")).toBe(
      "plan c8, module, tests c8 complete.",
    );
    expect(finishedWhat("DONE")).toBe("what it was asked.");
    expect(finishedWhat("DONE Shipped the page")).toBe("Shipped the page.");
  });

  it("sends a group to its own people: an outsider's socket holds no message, read mark or private word", async () => {
    const ana = await chat("ana", "Ana");
    const bo = await chat("bo", "Bo");
    const cy = await chat("cy", "Cy");
    ana.send({
      type: "chat.create",
      name: "Rollout",
      scope: { projectId: "default" },
      members: [{ kind: "human", userId: "bo" }],
    });
    const made = await bo.wait(() =>
      bo.chat().find((e) => e.kind === "group.created" && e.payload.name === "Rollout"),
    );
    const groupId = made.kind === "group.created" ? made.payload.groupId : "";
    bo.send({ type: "chat.say", groupId, text: "the launch code is 4471" });
    bo.send({ type: "chat.read", groupId });
    await ana.wait(() => ana.chat().some((e) => e.kind === "message.posted"));
    ana.send({
      type: "chat.council.convene",
      groupId,
      task: "Pick the rollout",
      members: [
        { kind: "agent", userId: "ana", profileId: "agent:ana", name: "Ana's agent" },
        { kind: "agent", userId: "bo", profileId: "agent:bo", name: "Bo's agent" },
      ],
      chair: { kind: "agent", userId: "ana", profileId: "agent:ana", name: "Ana's agent" },
      discussionRounds: 0,
    });
    const convened = await bo.wait(() => bo.chat().find((e) => e.kind === "council.convened"));
    const councilId = convened.kind === "council.convened" ? convened.payload.councilId : "";
    bo.send({
      type: "chat.council.instruct",
      councilId,
      profileId: "agent:bo",
      text: "Prefer the smallest rollout",
    });
    await ana.wait(() => ana.chat().some((e) => e.kind === "council.instructed"));
    await pause(80);

    // Cy is in the organisation and was never added: what her socket holds says a group of the
    // project exists and who is in it, and nothing that was said in it.
    const held = JSON.stringify(cy.msgs);
    expect(held).not.toContain("4471");
    expect(held).not.toContain("Prefer the smallest rollout");
    expect(held).not.toContain("Pick the rollout");
    expect(cy.chat().map((e) => e.kind)).toEqual([
      "chat.created",
      "group.created",
      "group.member.added",
      "group.member.added",
    ]);
    // A fresh socket of hers, a bare subscribe by anyone who types her id, gets the same.
    const again = await chat("cy", "Cy");
    expect(JSON.stringify(again.msgs)).not.toContain("4471");
    expect(
      again.chat().some((e) => e.kind.startsWith("council.") || e.kind.startsWith("message.")),
    ).toBe(false);
    // She does not let herself in, and what she posts is refused.
    cy.send({ type: "chat.add", groupId, member: { kind: "human", userId: "cy" } });
    cy.send({ type: "chat.say", groupId, text: "Cy let herself in." });
    await cy.wait(() => cy.errors().length === 2);
    expect(cy.errors()[0]).toMatch(/creator, a host or a lead/);
    expect(JSON.stringify(server.chat("default").state().messages)).not.toContain("let herself in");
    // Over HTTP her state and her search say the same.
    const state = await (await fetch(`${http()}/api/chat/default?user=cy`)).text();
    expect(state).toContain("Rollout");
    expect(state).not.toContain("4471");
    expect(state).not.toContain("Prefer the smallest");
    const found = await (await fetch(`${http()}/api/search?q=4471&user=cy`)).text();
    expect(found).not.toContain("launch code");
    expect((await fetch(`${http()}/api/chat/default/councils/${councilId}?user=cy`)).status).toBe(
      404,
    );
    // Bo wrote the private word and Ana owns the chair: both hold it. They hold the message too.
    expect(JSON.stringify(bo.msgs)).toContain("Prefer the smallest rollout");
    expect(JSON.stringify(ana.msgs)).toContain("Prefer the smallest rollout");
    expect(JSON.stringify(ana.msgs)).toContain("4471");
    // Added by its creator, Cy is sent the whole of it; taken out, she is sent the log without it.
    ana.send({ type: "chat.add", groupId, member: { kind: "human", userId: "cy" } });
    await cy.wait(() => JSON.stringify(cy.chat()).includes("4471"));
    ana.send({ type: "chat.say", groupId, text: "welcome Cy" });
    await cy.wait(() => JSON.stringify(cy.chat()).includes("welcome Cy"));
    ana.send({ type: "chat.remove", groupId, member: { kind: "human", userId: "cy" } });
    await cy.wait(() => !JSON.stringify(cy.chat()).includes("4471"));
    ana.send({ type: "chat.say", groupId, text: "after Cy left" });
    await bo.wait(() => JSON.stringify(bo.chat()).includes("after Cy left"));
    await pause(60);
    expect(JSON.stringify(cy.chat())).not.toContain("after Cy left");
    server.chat("default").chat.endCouncil("ana", councilId);
  });

  it("answers a request body that is not what the route expects, and stays up", async () => {
    const raw = (path: string, body: string, method = "POST") =>
      fetch(`${http()}${path}`, { method, body }).then((r) => r.status);
    // Nobody needs to be signed in here: these used to end the process.
    expect(await raw("/api/notifications?user=stranger", "{")).toBe(400);
    expect(await raw("/api/notifications?user=stranger", "[]")).toBe(400);
    expect(await raw("/api/push/subscribe", "not json")).toBe(400);
    expect(await raw("/api/push/subscribe", "null")).toBe(400);
    expect(await raw("/api/push/subscribe", "{}")).toBe(400);
    expect(await raw("/api/search/saved?user=ana", "{")).toBe(400);
    expect(await raw("/api/memory/default/keep?user=ana", "[1]")).toBe(400);
    expect(await raw("/api/agents?user=ana", "null", "PUT")).toBe(400);
    expect(await raw("/api/notifications?user=ana", "x".repeat(70 * 1024))).toBe(413);
    await pause(30);
    const health = (await (await fetch(`${http()}/api/health`)).json()) as { ok: boolean };
    expect(health.ok).toBe(true);
    // A well-formed one still works.
    expect(await raw("/api/notifications?user=ana", JSON.stringify({ read: ["n1"] }))).toBe(200);
  });
});

describe("a one-org server behind a shared token", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-token-"));
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [
          {
            id: "ana",
            name: "Ana",
            email: "ana@acme.com",
            orgs: [{ orgId: "default", role: "admin" }],
          },
          {
            id: "bo",
            name: "Bo",
            email: "bo@acme.com",
            orgs: [{ orgId: "default", role: "member" }],
          },
        ],
      }),
    );
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      token: "s3cret",
      keysSecret: "a-test-secret-of-enough-length",
      offline: () => true,
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    const put = await fetch(`${base}/api/workspaces/default/model?user=ana`, {
      method: "PUT",
      headers: { authorization: "Bearer s3cret", "content-type": "application/json" },
      body: JSON.stringify({ key: "sk-ant-api03-GOODGOODGOODGOODGOODGOODGOODGOOD-good" }),
    });
    expect(put.status).toBe(200);
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const get = async (path: string, token?: string) => {
    const res = await fetch(`${base}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, text: await res.text() };
  };

  it("asks for the token before it names people's addresses or the key", async () => {
    for (const path of [
      "/api/workspaces/default/members?user=nobody",
      "/api/workspaces/default/model?user=nobody",
      "/api/workspaces/default/models?user=nobody",
    ]) {
      const open = await get(path);
      expect(open.status).toBe(401);
      expect(open.text).not.toContain("acme.com");
      expect(open.text).not.toContain("good");
    }
    // With the token: a person the server has not placed sees who is here, not their addresses,
    // and that a key is connected, not which or by whom.
    const members = await get("/api/workspaces/default/members?user=nobody", "s3cret");
    expect(members.status).toBe(200);
    expect(members.text).toContain("Ana");
    expect(members.text).not.toContain("acme.com");
    const model = await get("/api/workspaces/default/model?user=nobody", "s3cret");
    expect(JSON.parse(model.text).model).toMatchObject({
      connected: true,
      last4: null,
      addedBy: null,
      addedByName: null,
    });
    // A member reads addresses; only an admin reads which key it is.
    expect((await get("/api/workspaces/default/members?user=bo", "s3cret")).text).toContain(
      "ana@acme.com",
    );
    const asBo = JSON.parse((await get("/api/workspaces/default/model?user=bo", "s3cret")).text);
    expect(asBo.model).toMatchObject({ connected: true, last4: null, addedBy: null });
    const asAna = JSON.parse((await get("/api/workspaces/default/model?user=ana", "s3cret")).text);
    expect(asAna.model).toMatchObject({ connected: true, last4: "good", addedBy: "ana" });
    // The list of workspaces carries the same view of the key.
    const list = await get("/api/workspaces?user=nobody", "s3cret");
    expect(list.text).not.toContain('"last4":"good"');
  });
});

describe("the shell of a server a person runs for themselves", () => {
  it("passes none of the server's environment to a command, and no path outside the workspace", () => {
    const env = shellEnv("/tmp/ws", {
      PATH: "/usr/bin",
      HENOSIS_KEYS_SECRET: "the-vault-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      HENOSIS_DATABASE_URL: "postgres://secret",
    });
    expect(env).toEqual({ HOME: "/tmp/ws", TMPDIR: "/tmp/ws", PATH: "/usr/bin" });
    for (const arg of [
      "/etc/passwd",
      "../store/keys.json",
      "src/../../keys.json",
      "~/.ssh/id_rsa",
      "--file=/etc/passwd",
      "-f/etc/passwd",
      "--output=../x",
      "C:\\Windows\\win.ini",
    ])
      expect(escapesWorkspace(arg)).toBe(true);
    for (const arg of ["--test", "tests/a.test.js", "-n", "5", "src", "-rn", "--count=3", "a..b"])
      expect(escapesWorkspace(arg)).toBe(false);
    const tools = defaultTools();
    expect(tools.get("shell.run")?.host).toBe(true);
    expect(tools.withoutHostTools().get("shell.run")).toBeUndefined();
    // The tools that start a process on the host, and no other, are dropped: the shell, and
    // the browser where one is installed (runner/browser.ts).
    const hosted = tools.specs().filter((t) => tools.get(t.name)?.host);
    expect(hosted.map((t) => t.name).filter((n) => n !== "browser.read")).toEqual(["shell.run"]);
    expect(tools.withoutHostTools().specs().length).toBe(tools.specs().length - hosted.length);
    expect(tools.withoutHostTools().get("browser.read")).toBeUndefined();
  });

  it("refuses sh, and an argument that points outside, before anything runs", async () => {
    const shell = defaultTools().get("shell.run");
    if (!shell) throw new Error("no shell tool");
    const ctx = { session: null as never, branch: "main", agentId: "agent" };
    await expect(shell.run({ command: "sh", args: ["-c", "id"] }, ctx)).rejects.toThrow(
      /command not allowed: sh/,
    );
    await expect(shell.run({ command: "cat", args: ["/etc/passwd"] }, ctx)).rejects.toThrow(
      /outside the workspace/,
    );
  });
});
