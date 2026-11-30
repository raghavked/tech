/**
 * A private session at every place a session leaves the server (docs/07, "Private sessions").
 * Cy owns it. Bo is a member of the same project and not on its list: he must get nothing.
 * Ana is the workspace's admin and so a lead: she learns that it exists and what it spends,
 * never its title or its contents. Dee is brought onto the list. Zed is in another workspace.
 */
import { type Model, type ModelRequest, type ModelResponse, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PRIVATE_TITLE } from "../src/privacy.js";
import { type Harness, harness, pause } from "./harness.js";

const SECRET = "ZEBRA-77";
const TITLE = "Salary review";
const P = "acme-main";
const S = "cy-secret";

/** Writes a file and a memory entry that hold the secret, says it, and asks to deploy when told to. */
const model: Model = {
  name: "probe-model",
  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.council) return new ScriptedModel().complete(req);
    const goal = req.intent.goal?.text ?? "";
    const usage = { input: 400, output: 60, cacheRead: 0, cacheWrite: 0 };
    if (req.transcript.length === 0 && /salary/i.test(goal))
      return {
        text: `Writing the ${SECRET} band down.`,
        toolCalls: [
          {
            id: `w${req.turn}`,
            name: "workspace.write",
            args: { path: "notes/salary.md", content: `The band is ${SECRET}.` },
            risk: "write",
          },
          {
            id: `m${req.turn}`,
            name: "memory.remember",
            args: { key: "salary.band", content: `The salary band code is ${SECRET}` },
            risk: "write",
          },
          ...(/deploy/i.test(goal)
            ? [
                {
                  id: `d${req.turn}`,
                  name: "deploy",
                  args: { env: "prod" },
                  risk: "irreversible" as const,
                },
              ]
            : []),
        ],
        done: false,
        usage,
      };
    return {
      text: /salary/i.test(goal) ? `The band is ${SECRET}.` : "Hello.",
      toolCalls: [],
      done: true,
      usage,
    };
  },
};

describe("a private session, at every exit", () => {
  let h: Harness;
  const privacy = (user: string, body?: unknown, session = S) =>
    h.call(body ? "PUT" : "GET", `/api/projects/${P}/sessions/${session}/privacy`, user, body);

  beforeAll(async () => {
    h = await harness(model);
    await h.workspace("Acme", "ana", ["bo", "cy", "dee"]);
    await h.workspace("Zeta", "zed");
    // Cy chooses private on the new-session control: the id is hers before the session exists.
    expect((await privacy("cy", { private: true })).status).toBe(200);
    const cy = await h.join("cy", "Cy", P, S, TITLE);
    expect(cy.errors()).toEqual([]);
    cy.send({ type: "note", text: `the raise follows band ${SECRET}` });
    cy.send({
      type: "directive",
      input: { text: "Write the salary band down and deploy it", mode: "steer" },
    });
    // The deploy waits at its release gate: something in the session needs a person.
    await cy.waitKind("approval.requested");
    await pause(80);
  });
  afterAll(async () => {
    await h.close();
  });

  it("is in the ledger for its owner, a redacted row for a lead, and absent for a member", async () => {
    const bo = await h.subscribe("bo", P);
    expect(bo.text()).not.toContain(S);
    expect(bo.text()).not.toContain(TITLE);
    expect(bo.text()).not.toContain(SECRET);
    const ana = await h.subscribe("ana", P);
    const registered = ana.events().find((e) => e.kind === "session.registered");
    expect(registered?.payload).toMatchObject({ sessionId: S, title: PRIVATE_TITLE });
    const report = ana
      .events()
      .filter((e) => e.kind === "session.status.reported")
      .pop();
    expect(report?.payload).toMatchObject({
      sessionId: S,
      goal: null,
      summary: "",
      activePaths: [],
    });
    // The spend is the workspace's money: a lead reads it.
    const spent = report?.payload.usage as { input: number } | undefined;
    expect(spent?.input ?? 0).toBeGreaterThan(0);
    expect(ana.text()).not.toContain(TITLE);
    expect(ana.text()).not.toContain(SECRET);
    expect(ana.text()).not.toContain("notes/salary.md");
    const cy = await h.subscribe("cy", P);
    expect(cy.text()).toContain(TITLE);

    // What happens next reaches the same people the same way.
    const own = await h.join("cy", "Cy", P, S);
    own.send({ type: "note", text: "one more private line" });
    await own.waitKind("note.posted");
    await pause(60);
    expect(bo.text()).not.toContain(S);
    expect(ana.text()).not.toContain(TITLE);
  });

  it("refuses a join, a claim and a crew from anyone off its list, a lead included", async () => {
    for (const [who, name] of [
      ["bo", "Bo"],
      ["ana", "Ana"],
      ["zed", "Zed"],
    ] as const) {
      const s = await h.join(who, name, P, S);
      expect(s.msgs.some((m) => m.type === "snapshot")).toBe(false);
      expect(s.errors().join(" ")).toMatch(/unknown (session|project)/);
      expect(s.text()).not.toContain(SECRET);
    }
    const bo = await h.subscribe("bo", P);
    bo.send({ type: "project.crew", sessionId: S, crew: "mine" });
    bo.send({
      type: "claim",
      sessionId: S,
      resource: { type: "path", pattern: "notes/" },
      mode: "exclusive",
      reason: "probe",
    });
    await bo.wait(() => bo.errors().length >= 2);
    expect(bo.errors().every((e) => /unknown session/.test(e))).toBe(true);
  });

  it("answers every HTTP read of it as a session that does not exist", async () => {
    const st = h.server.project(P).hosts.get(S)?.session.state();
    const hash = st?.workspace["notes/salary.md"];
    expect(hash).toBeTruthy();
    const under = [
      `/api/projects/${P}/sessions/${S}/file?path=notes/salary.md`,
      `/api/projects/${P}/sessions/${S}/compare?a=main&b=main`,
      `/api/projects/${P}/sessions/${S}/blobs?h=${hash}`,
      `/api/projects/${P}/sessions/${S}/privacy`,
      `/api/sessions/${S}/export.md`,
      `/api/skills/acme/session/${S}`,
    ];
    for (const path of under) {
      for (const who of ["bo", "ana", "zed"]) {
        const res = await h.call("GET", path, who);
        expect(`${who} ${path} ${res.status}`).toBe(`${who} ${path} 404`);
        expect(res.text).not.toContain(SECRET);
      }
      expect((await h.call("GET", path, "cy")).status).toBe(200);
    }
    for (const path of [
      `/api/projects/${P}`,
      `/api/projects/${P}/sessions`,
      `/api/projects/${P}/brief`,
      `/api/projects/${P}/work`,
      "/api/chat/acme/directory",
      "/api/memory/acme",
      "/api/glance",
      "/api/notifications",
    ]) {
      const bo = await h.call("GET", path, "bo");
      expect(bo.status).toBe(200);
      expect(bo.text).not.toContain(S);
      expect(bo.text).not.toContain(TITLE);
      expect(bo.text).not.toContain(SECRET);
      expect(bo.text).not.toContain("salary");
      const ana = await h.call("GET", path, "ana");
      expect(ana.text).not.toContain(TITLE);
      expect(ana.text).not.toContain(SECRET);
      expect(ana.text).not.toContain("salary.md");
    }
    // A lead's board has the redacted row; the owner's has the session.
    const rows = (await h.call("GET", `/api/projects/${P}/sessions`, "ana")).body as {
      sessionId: string;
      title: string;
      people: unknown[];
    }[];
    expect(rows.find((r) => r.sessionId === S)).toMatchObject({ title: PRIVATE_TITLE, people: [] });
    expect((await h.call("GET", `/api/projects/${P}/sessions`, "cy")).text).toContain(TITLE);
    expect((await h.call("GET", `/api/projects/${P}/work`, "cy")).text).toContain(
      "notes/salary.md",
    );
    expect((await h.call("GET", "/api/chat/acme/directory", "cy")).text).toContain(TITLE);
  });

  it("is not found by search, and its agent's memory is its owner's alone", async () => {
    for (const q of ["ZEBRA", "salary", "Salary review", "band"]) {
      for (const who of ["bo", "ana"]) {
        const res = await h.call("GET", `/api/search?q=${encodeURIComponent(q)}&org=acme`, who);
        expect(res.text).not.toContain(SECRET);
        expect(res.text).not.toContain(S);
      }
    }
    const mine = await h.call("GET", "/api/search?q=ZEBRA&org=acme", "cy");
    expect(mine.text).toContain(S);
    // What the private session's agent remembered is Cy's private memory.
    expect((await h.call("GET", "/api/memory/acme", "cy")).text).toContain(SECRET);
    // Another session's agent is not told of it either: neither in its context nor on recall.
    const bo = await h.join("bo", "Bo", P, "bo-open", "Bo's work");
    bo.send({ type: "directive", input: { text: "say hello", mode: "steer" } });
    await bo.waitKind("agent.turn.ended");
    expect(bo.text()).not.toContain(SECRET);
    expect(bo.text()).not.toContain(TITLE);
    expect(h.server.project(P).welcomeFor("bo-open")).not.toMatch(/salary/i);
    // The desk answers Bo from what Bo may read.
    const desk = await h.call("POST", "/api/desk/acme/ask", "bo", {
      question: "What is the salary band code?",
    });
    expect(desk.status).toBe(200);
    expect(desk.text).not.toContain(SECRET);
    expect(desk.text).not.toContain(TITLE);
  });

  it("counts its spend for the workspace, names it for nobody off its list", async () => {
    type Usage = { bySession: { sessionId: string; title: string; usage: { input: number } }[] };
    const ana = (await h.call("GET", "/api/usage?org=acme", "ana")).body as Usage;
    const row = ana.bySession.find((r) => r.sessionId === S);
    expect(row?.title).toBe(PRIVATE_TITLE);
    expect(row?.usage.input).toBeGreaterThan(0);
    const bo = await h.call("GET", "/api/usage?org=acme", "bo");
    expect(bo.text).not.toContain(S);
    expect(bo.text).not.toContain(TITLE);
    const cy = (await h.call("GET", "/api/usage?org=acme", "cy")).body as Usage;
    expect(cy.bySession.find((r) => r.sessionId === S)?.title).toBe(TITLE);
  });

  it("asks nobody off its list to vote, and takes no vote from them", async () => {
    type Glance = { needsYou: number; topGate: { sessionId: string } | null };
    expect(((await h.call("GET", "/api/glance", "cy")).body as Glance).topGate?.sessionId).toBe(S);
    for (const who of ["ana", "bo"]) {
      const g = (await h.call("GET", "/api/glance", who)).body as Glance;
      expect(g.topGate).toBeNull();
      expect(g.needsYou).toBe(0);
    }
    const st = h.server.project(P).hosts.get(S)?.session.state();
    const approvalId = Object.keys(st?.approvals ?? {})[0];
    const vote = await h.call("POST", "/api/glance/vote", "ana", {
      projectId: P,
      sessionId: S,
      approvalId,
      vote: "approve",
    });
    expect(vote.status).toBe(404);
    // The desk's follow-ups remind the owner, and tell no lead of a private thing.
    h.server.desk.setFollowups("acme", { workingHours: false });
    h.server.desk.sweepOrg("acme", Date.now() + 100 * 3_600_000);
    expect((await h.call("GET", "/api/notifications", "cy")).text).toContain("followup");
    for (const who of ["ana", "bo"]) {
      const inbox = await h.call("GET", "/api/notifications", who);
      expect(inbox.text).not.toContain(S);
      expect(inbox.text).not.toContain(TITLE);
    }
    expect((await h.call("GET", "/api/desk/acme/followups", "ana")).text).not.toContain(S);
  });

  it("lets nobody off its list bring its agent into a group or reach it by a mention", async () => {
    const bo = await h.chat("bo", "Bo", "acme");
    bo.send({
      type: "chat.create",
      name: "probe",
      members: [{ kind: "agent", projectId: P, sessionId: S }],
    });
    await bo.wait(() => bo.errors().length > 0);
    expect(bo.errors().join(" ")).toMatch(/unknown session/);
    // Cy brings her agent into a group; Bo, in that group, mentions it and is not relayed.
    const cy = await h.chat("cy", "Cy", "acme");
    cy.send({
      type: "chat.create",
      name: "pay",
      members: [
        { kind: "human", userId: "bo" },
        { kind: "agent", projectId: P, sessionId: S, title: "Pay agent" },
      ],
    });
    const made = await cy.wait(() =>
      cy.events().find((e) => e.kind === "group.created" && e.payload.name === "pay"),
    );
    const before = h.server.project(P).hosts.get(S)?.session.events().length ?? 0;
    bo.send({
      type: "chat.say",
      groupId: made.payload.groupId,
      text: "@Pay agent what is the band?",
    });
    await pause(150);
    expect(h.server.project(P).hosts.get(S)?.session.events().length).toBe(before);
  });

  it("is its owner's to share and to open: a person on the list reads it, nobody else flips it", async () => {
    expect((await privacy("ana", { private: false })).status).toBe(404);
    expect((await privacy("bo", { shared: ["bo"] })).status).toBe(404);
    expect((await privacy("cy", { shared: ["nobody-here"] })).status).toBe(400);
    const shared = await privacy("cy", { shared: ["dee"] });
    expect(shared.status).toBe(200);
    expect((shared.body as { shared: { id: string }[] }).shared.map((p) => p.id)).toEqual(["dee"]);
    // Dee is on the list: she joins, searches and reads; she does not own the switch.
    const dee = await h.join("dee", "Dee", P, S);
    expect(dee.msgs.some((m) => m.type === "snapshot")).toBe(true);
    expect((await h.call("GET", "/api/search?q=ZEBRA&org=acme", "dee")).text).toContain(S);
    expect((await privacy("dee")).body).toMatchObject({ private: true, canChange: false });
    expect((await privacy("dee", { private: false })).status).toBe(403);
    expect((await h.join("bo", "Bo", P, S)).msgs.some((m) => m.type === "snapshot")).toBe(false);
  });

  it("closes over the people reading an open session when its owner makes it private, and opens again", async () => {
    const cy = await h.join("cy", "Cy", P, "cy-plan", "Reorg plan");
    const bo = await h.join("bo", "Bo", P, "cy-plan");
    expect(bo.msgs.some((m) => m.type === "snapshot")).toBe(true);
    const board = await h.subscribe("bo", P);
    expect(board.text()).toContain("Reorg plan");
    // Bo does not own it: the switch is not his.
    expect((await privacy("bo", { private: true }, "cy-plan")).status).toBe(403);
    expect((await privacy("cy", { private: true }, "cy-plan")).status).toBe(200);
    await bo.wait(() => bo.errors().some((e) => /private now/.test(e)));
    const snapshots = board.msgs.filter((m) => m.type === "project.snapshot");
    // The board is sent again, without it.
    expect(snapshots.length).toBe(2);
    expect(JSON.stringify(snapshots[1])).not.toContain("Reorg plan");
    const seen = bo.events().length;
    cy.send({ type: "note", text: "said after the door closed" });
    await cy.waitKind("note.posted");
    bo.send({ type: "note", text: "am I still here" });
    await bo.wait(() => bo.errors().some((e) => /join first/.test(e)));
    expect(bo.events().length).toBe(seen);
    expect(bo.text()).not.toContain("after the door closed");
    // Opening it again is the owner's choice too.
    expect((await privacy("cy", { private: false }, "cy-plan")).status).toBe(200);
    const again = await h.join("bo", "Bo", P, "cy-plan");
    expect(again.msgs.some((m) => m.type === "snapshot")).toBe(true);
  });

  it("is nothing at all to a person of another workspace", async () => {
    expect((await privacy("zed")).status).toBe(404);
    expect((await privacy("zed", { private: false })).status).toBe(404);
    expect((await privacy("zed", { private: true }, "zed-plants-a-flag")).status).toBe(404);
    expect(h.server.privacy.isPrivate(S)).toBe(true);
    expect(h.server.privacy.isPrivate("zed-plants-a-flag")).toBe(false);
  });
});
