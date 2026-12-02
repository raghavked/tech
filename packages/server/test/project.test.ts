import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWelcomeBrief } from "@henosis/fleet";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_READER, ProjectHost } from "../src/projectHost.js";
import { HenosisServer } from "../src/server.js";

const sessionPolicy = {
  approvals: {
    read: "none",
    write: "none",
    exec: "none",
    external: "none",
    irreversible: "none",
  } as const,
  contention: "block" as const,
  maxTurns: 40,
};

describe("project host", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-proj-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("two engineers' sessions collide on one path: the second is refused, the project records it, and a lead directive reaches both", async () => {
    const host = new ProjectHost({
      root,
      projectId: "billing",
      orgId: "nw",
      teamId: "pay",
      name: "Billing",
      model: new ScriptedModel(),
      tools: defaultTools(),
      sessionPolicy,
    });
    host.project.join("dee", "Dee", "lead");
    const a = host.session("s-ana", { title: "Build a doubling helper", ownerId: "ana" });
    const b = host.session("s-bo", { title: "Build a doubling helper", ownerId: "bo" });
    const events: string[] = [];
    host.subscribe({ userId: "dee", send: (m) => events.push(m.type) });
    a.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
    b.session.join("main", { id: "bo", kind: "human", name: "Bo" }, "owner");
    expect(host.state().members.ana?.role).toBe("member");

    // Same goal => the scripted model writes the same module path in both sessions.
    a.session.directive("main", "ana", { text: "Build a doubling helper" });
    await a.drive("main");
    // Ana's session finished and let go of what it wrote. She keeps the plan for herself by
    // hand, so Bo's session meets a file that is held.
    expect(Object.values(host.state().claims).filter((c) => c.status === "active")).toEqual([]);
    host.claimFor("ana", "s-ana", { type: "path", pattern: "PLAN.md" }, "exclusive", "mine");
    b.session.directive("main", "bo", { text: "Build a doubling helper" });
    await b.drive("main");

    const sa = a.session.state();
    const sb = b.session.state();
    expect(sa.workspace["src/build_a_doubling_helper.mjs"]).toBeDefined();
    expect(sb.blockedWrites.map((w) => w.path)).toContain("PLAN.md");
    expect(sb.blockedWrites.some((w) => w.holderSessionId === "s-ana")).toBe(true);
    const ps = host.state();
    expect(ps.violations.length).toBeGreaterThan(0);
    const anaClaims = Object.values(ps.claims).filter(
      (c) => c.sessionId === "s-ana" && c.status === "active",
    );
    expect(anaClaims.map((c) => (c.resource.type === "path" ? c.resource.pattern : ""))).toContain(
      "PLAN.md",
    );
    expect(ps.sessions["s-ana"]?.report?.status).toBe("idle");
    expect(events).toContain("project.event");
    // The failed write reached Bo's agent as a tool result it could read.
    const failed = sb.turns
      .flatMap((t) => t.toolResults)
      .find((r) => !r.ok && r.output.includes("held by Ana's session"));
    expect(failed).toBeDefined();

    // Lead directive propagates into both sessions above their owners.
    host.project.directive("dee", { text: "schema freeze until Thursday", mode: "constrain" });
    expect(a.session.state().intent.constraints.map((c) => c.text)).toContain(
      "schema freeze until Thursday",
    );
    expect(b.session.state().intent.constraints.map((c) => c.text)).toContain(
      "schema freeze until Thursday",
    );
    const brief = host.brief();
    expect(brief).toContain("Ana's session");
    expect(brief).toContain("schema freeze until Thursday");
    expect(brief).toContain("refused a write");

    // Persistence: a new host reloads the ledger and the sessions of this project.
    host.close();
    const again = new ProjectHost({
      root,
      projectId: "billing",
      orgId: "nw",
      teamId: "pay",
      name: "Billing",
      model: new ScriptedModel(),
      tools: defaultTools(),
      sessionPolicy,
    });
    expect(again.project.ledger.verify()).toEqual({ ok: true });
    expect(again.sessionIds().sort()).toEqual(["s-ana", "s-bo"]);
    // Both sessions are at rest, so neither is hosted until someone comes back to it; the
    // one that is opened then has everything it had.
    expect([...again.hosts.keys()]).toEqual([]);
    expect(
      again.session("s-ana").session.state().workspace["src/build_a_doubling_helper.mjs"],
    ).toBe(sa.workspace["src/build_a_doubling_helper.mjs"]);
    expect([...again.hosts.keys()]).toEqual(["s-ana"]);
    expect(again.state().violations.length).toBe(ps.violations.length);
    again.close();
  });

  it("derives roles from users.json over the websocket front door", async () => {
    const root2 = mkdtempSync(join(tmpdir(), "henosis-srv2-"));
    writeFileSync(
      join(root2, "orgs.json"),
      JSON.stringify({
        orgs: [
          {
            id: "nw",
            name: "Northwind",
            teams: [
              { id: "pay", name: "Payments", projects: [{ id: "billing", name: "Billing" }] },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      join(root2, "users.json"),
      JSON.stringify({
        users: [
          { id: "dee", name: "Dee", teams: [{ teamId: "pay", role: "lead" }] },
          { id: "ana", name: "Ana", projects: [{ projectId: "billing", role: "member" }] },
        ],
      }),
    );
    const server = new HenosisServer({
      root: root2,
      model: new ScriptedModel(),
      tools: defaultTools(),
    });
    const port = await server.listen(0);
    const { default: WebSocket } = await import("ws");
    const open = (userId: string) =>
      new Promise<{ ws: InstanceType<typeof WebSocket>; msgs: Record<string, unknown>[] }>(
        (resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          const msgs: Record<string, unknown>[] = [];
          ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
          ws.on("open", () => {
            ws.send(
              JSON.stringify({
                type: "join",
                sessionId: "s1",
                actor: { id: userId, kind: "human", name: userId },
                branch: "main",
                userId,
                projectId: "billing",
                title: "S1",
              }),
            );
            // Resolve once the snapshot is in (not after a fixed wait, which a busy machine outruns).
            const started = Date.now();
            const poll = setInterval(() => {
              if (msgs.some((m) => m.type === "snapshot") || Date.now() - started > 5000) {
                clearInterval(poll);
                resolve({ ws, msgs });
              }
            }, 20);
          });
        },
      );
    const ana = await open("ana");
    const dee = await open("dee");
    const roles = (m: Record<string, unknown>[]) => {
      const snap = m.find((x) => x.type === "snapshot") as
        | { events: { kind: string; payload: { actor?: { id: string }; role?: string } }[] }
        | undefined;
      return Object.fromEntries(
        (snap?.events ?? [])
          .filter((e) => e.kind === "participant.joined")
          .map((e) => [e.payload.actor?.id, e.payload.role]),
      );
    };
    expect(roles(ana.msgs).ana).toBe("owner"); // she started it
    expect(roles(dee.msgs).dee).toBe("owner"); // lead of the team
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/billing/sessions`);
    const list = (await res.json()) as {
      sessionId: string;
      ownerId: string;
      crew: string | null;
      people: { id: string; role: string; online: boolean; driving: boolean }[];
    }[];
    expect(list.map((s) => [s.sessionId, s.ownerId, s.crew])).toEqual([["s1", "ana", null]]);
    // Both engineers are in the session, so the fleet listing shows it as a team of two.
    expect(list[0]?.people.map((p) => [p.id, p.role, p.online]).sort()).toEqual([
      ["ana", "owner", true],
      ["dee", "owner", true],
    ]);
    const me = (await (await fetch(`http://127.0.0.1:${port}/api/me?user=dee`)).json()) as {
      projects: { projectId: string }[];
    };
    expect(me.projects.map((p) => p.projectId)).toEqual(["billing"]);
    ana.ws.close();
    dee.ws.close();
    await server.close();
    rmSync(root2, { recursive: true, force: true });
  });

  it("a users.json team lead is a lead in the ledger over the front door: their project direction reaches a session", async () => {
    const root3 = mkdtempSync(join(tmpdir(), "henosis-srv3-"));
    writeFileSync(
      join(root3, "orgs.json"),
      JSON.stringify({
        orgs: [
          {
            id: "nw",
            name: "Northwind",
            teams: [
              { id: "pay", name: "Payments", projects: [{ id: "billing", name: "Billing" }] },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      join(root3, "users.json"),
      JSON.stringify({
        users: [{ id: "dee", name: "Dee", teams: [{ teamId: "pay", role: "lead" }] }],
      }),
    );
    const server = new HenosisServer({
      root: root3,
      model: new ScriptedModel(),
      tools: defaultTools(),
    });
    const port = await server.listen(0);
    const { default: WebSocket } = await import("ws");
    const connect = () =>
      new Promise<{ ws: InstanceType<typeof WebSocket>; msgs: Record<string, unknown>[] }>(
        (resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          const msgs: Record<string, unknown>[] = [];
          ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
          ws.on("open", () => resolve({ ws, msgs }));
        },
      );
    const settle = () => new Promise((r) => setTimeout(r, 300));
    // Ana is unknown to users.json: first in, she owns the session as a plain member.
    const ana = await connect();
    ana.ws.send(
      JSON.stringify({
        type: "join",
        sessionId: "s1",
        actor: { id: "ana", kind: "human", name: "Ana" },
        branch: "main",
        userId: "ana",
        projectId: "billing",
        title: "S1",
      }),
    );
    await settle();
    expect(server.project("billing").state().members.ana?.role).toBe("member");
    // Dee only subscribes to the project page, as the web client does; she becomes its lead.
    const dee = await connect();
    dee.ws.send(JSON.stringify({ type: "project.subscribe", projectId: "billing", userId: "dee" }));
    await settle();
    expect(server.project("billing").state().members.dee?.role).toBe("lead");
    dee.ws.send(
      JSON.stringify({
        type: "project.directive",
        input: { text: "no external dependencies", mode: "constrain", scope: "goal" },
        targets: "all",
      }),
    );
    await settle();
    expect(dee.msgs.some((m) => m.type === "error")).toBe(false);
    const applied = ana.msgs.find(
      (m) =>
        m.type === "event" &&
        (m.event as { kind: string; payload: { author: string; input: { text: string } } }).kind ===
          "project.directive.applied",
    ) as { event: { payload: { author: string; input: { text: string } } } } | undefined;
    expect(applied?.event.payload.author).toBe("dee");
    expect(applied?.event.payload.input.text).toBe("no external dependencies");
    expect(
      server
        .project("billing")
        .session("s1")
        .session.state()
        .intent.constraints.map((c) => [c.text, c.origin]),
    ).toEqual([["no external dependencies", "project"]]);
    ana.ws.close();
    dee.ws.close();
    await server.close();
    rmSync(root3, { recursive: true, force: true });
  });

  it("records the welcome brief at registration and reads it back to the agent on turn 0 only", async () => {
    const root4 = mkdtempSync(join(tmpdir(), "henosis-proj-welcome-"));
    const host = new ProjectHost({
      root: root4,
      projectId: "payments",
      orgId: "nw",
      teamId: "pay",
      name: "Payments",
      model: new ScriptedModel(),
      tools: defaultTools(),
      sessionPolicy,
    });
    host.project.join("ana", "Ana", "lead");
    host.project.join("bo", "Bo", "member");
    const a = host.session("s-ana", { title: "Checkout", ownerId: "ana", ownerName: "Ana" });
    a.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");

    // session.briefed, kind `fleet`, at registration: the circle and the manners, in one voice.
    const told = host.state().sessions["s-ana"]?.briefs.find((b) => b.kind === "fleet");
    expect(told?.reader).toBe(AGENT_READER);
    expect(told?.atSeq).toBe(0);
    expect(isWelcomeBrief(told?.brief ?? "")).toBe(true);
    expect(told?.brief).toContain(
      "You join Payments: Ana and Bo. You are Ana's agent on Checkout.",
    );
    expect(told?.brief).toContain("Ana is your owner and the lead.");
    expect(told?.brief).toContain("## Other agents\nno other agents in this project");

    // The runner's context on the agent's first turn is that same text; afterwards the live
    // fleet context, so a second session registered later is seen.
    const guard = (host as unknown as { guardFor(id: string): { context(): string } }).guardFor(
      "s-ana",
    );
    expect(guard.context()).toBe(told?.brief);
    a.session.directive("main", "ana", { text: "Build a doubling helper" });
    await a.drive("main");
    expect(a.session.state().turns.length).toBeGreaterThan(0);
    host.session("s-bo", { title: "Billing page", ownerId: "bo", ownerName: "Bo" });
    expect(isWelcomeBrief(guard.context())).toBe(false);
    expect(guard.context()).toContain("Billing page");
    host.close();
    rmSync(root4, { recursive: true, force: true });
  });
});
