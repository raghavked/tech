/**
 * A lifetime for what waits on people (lifetime.ts): off unless an admin turns it on; when it
 * passes, the log says the request expired, nothing is approved, the agent is told in a
 * sentence, and the people it waited on are told once.
 */
import { DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Notification } from "../src/notify.js";
import { waitsOn } from "../src/reachRules.js";
import { FileStore } from "../src/store/index.js";
import { type Harness, harness, pause, type Socket } from "./harness.js";

const HOUR = 3_600_000;
const L = (org: string) => `/api/governance/${org}/lifetime`;
const gated = {
  ...DEFAULT_SESSION_POLICY,
  approvals: {
    read: "none",
    write: "contributor",
    exec: "contributor",
    external: "contributor",
    irreversible: "contributor",
  },
};

describe("a lifetime for what waits", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  let project: string;
  const inbox = async (user: string) =>
    ((await h.call("GET", "/api/notifications", user)).body as { notifications: Notification[] })
      .notifications;

  /** A session whose agent asks to run a command and waits for an approval. */
  async function waiting(
    sessionId: string,
    owner = "bo",
    others: string[] = [],
  ): Promise<{ s: Socket; id: string }> {
    const s = await h.socket();
    s.send({
      type: "join",
      sessionId,
      projectId: project,
      branch: "main",
      title: `Build ${sessionId}`,
      actor: { id: owner, kind: "human", name: owner },
      policy: gated,
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot"));
    for (const who of others) await h.join(who, who, project, sessionId);
    s.send({
      type: "directive",
      input: {
        text: "Build a greeter",
        mode: "steer",
        scope: "goal",
        supersedes: [],
        interrupt: false,
      },
    });
    const asked = await s.waitKind("approval.requested");
    return { s, id: String(asked.payload.approvalId) };
  }

  /** Deny whatever else the turn asks for, until it ends. */
  async function denyRest(s: Socket, skip: string[] = []): Promise<void> {
    const answered = new Set(skip);
    await s.wait(() => {
      for (const e of s.events()) {
        const id = String(e.payload.approvalId ?? "");
        if (e.kind !== "approval.requested" || answered.has(id)) continue;
        answered.add(id);
        s.send({ type: "vote", approvalId: id, vote: "deny" });
      }
      return s.events().some((e) => e.kind === "agent.turn.ended");
    }, 15000);
  }

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), { now: () => clock });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
    project = h.server.orgs.projectsFor("ana")[0]?.projectId as string;
  });
  afterAll(async () => {
    await h.close();
  });

  it("is off until an admin turns it on, and only an admin sets it", async () => {
    const start = await h.call("GET", L("acme"), "bo");
    expect(start.status).toBe(200);
    expect(start.body).toEqual({
      lifetime: { hours: null },
      canManage: false,
      defaultHours: 72,
    });
    // A member cannot set it; a person outside the workspace is told nothing; nobody unsigned.
    expect((await h.call("PUT", L("acme"), "bo", { hours: 72 })).status).toBe(403);
    expect((await h.call("GET", L("acme"), "zed")).status).toBe(404);
    expect((await h.call("PUT", L("acme"), "zed", { hours: 1 })).status).toBe(404);
    expect((await h.call("GET", L("acme"), null)).status).toBe(401);
    expect((await h.call("PUT", L("acme"), null, { hours: 1 })).status).toBe(401);
    // What is not a lifetime is refused with a sentence.
    for (const bad of [{ hours: 0 }, { hours: 1.5 }, { hours: 9000 }, { hours: "72" }, {}]) {
      const res = await h.call("PUT", L("acme"), "ana", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((res.body as { error: string }).error).toMatch(
        /whole number of hours from 1 to 8,760/,
      );
    }
    const odd = await h.call("PUT", L("acme"), "ana", { days: 3 });
    expect(odd.status).toBe(400);
    expect((odd.body as { error: string }).error).toMatch(/"days" is not part of the lifetime/);
    expect(h.server.lifetime.policy("acme")).toEqual({ hours: null });
  });

  it("lets a request wait for ever while it is off", async () => {
    const { s, id } = await waiting("life-off");
    clock += 1000 * HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    await pause(50);
    expect(s.events().some((e) => e.kind === "approval.expired")).toBe(false);
    // Answered by a person, as before.
    expect(id).toBeTruthy();
    await denyRest(s);
  });

  it("expires a request nobody answered: the log says so, nothing runs, the people are told once", async () => {
    // On with no number is 72 hours; the act is a row of the audit trail.
    const on = await h.call("PUT", L("acme"), "ana", { on: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ lifetime: { hours: 72 }, canManage: true });
    const rows = (
      (await h.call("GET", "/api/governance/acme/audit?agent=admin", "ana")).body as {
        rows: { outcome: string; note: string }[];
      }
    ).rows;
    expect(rows.find((r) => r.outcome === "lifetime set")?.note).toBe(
      "Lifetime set: an approval or a plan nobody answers expires after 72 hours",
    );

    // Cy is in the session too and could have answered; Ana (not in it) was never asked.
    const { s, id } = await waiting("life-on", "bo", ["cy"]);
    const second = await waiting("life-answered");
    expect((await inbox("bo")).some((n) => n.tag === `approval:${id}` && !n.read)).toBe(true);

    // Not yet: an hour short of its lifetime nothing expires.
    clock += 71 * HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    // The second is answered in time.
    await denyRest(second.s);

    clock += 2 * HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(1);
    const expired = await s.waitKind("approval.expired");
    expect(expired.actor).toBe("system");
    expect(expired.payload).toEqual({ approvalId: id, hours: 72 });
    // The agent's step came back refused with the sentence, and the turn ended: the command
    // was not run and nothing was approved.
    const done = await s.wait(() =>
      s
        .events()
        .find(
          (e) =>
            e.kind === "agent.tool.completed" &&
            /expired after 72 hours/.test(
              String((e.payload.result as { output?: string })?.output),
            ),
        ),
    );
    const result = done.payload.result as { ok: boolean; output: string };
    expect(result.ok).toBe(false);
    expect(result.output).toContain(
      "This approval request expired after 72 hours with no answer. Nothing was approved. Asking again starts a new request.",
    );
    expect(
      s.events().filter((e) => e.kind === "approval.voted" && e.payload.approvalId === id),
    ).toEqual([]);
    // What the turn asks for next is a new request with its own id; Bo answers those.
    await denyRest(s, [id]);
    const st = h.server.projects.get(project)?.peekState("life-on");
    expect(st?.approvals[id]?.status).toBe("denied");
    expect(st?.approvals[id]?.expired?.hours).toBe(72);

    // The people it waited on are told once, as news: the item that waited is read, and the
    // new one waits on nobody (nothing is sent to a closed app for it).
    for (const who of ["bo", "cy"]) {
      const items = await inbox(who);
      expect(items.find((n) => n.tag === `approval:${id}`)?.read, who).toBe(true);
      const told = items.filter((n) => n.tag === `expired:approval:${id}`);
      expect(told, who).toHaveLength(1);
      expect(told[0]?.title).toMatch(/request expired after 72 hours with no answer\.$/);
      expect(told[0]?.body).toMatch(/nothing was approved; asking again starts a new one$/);
      expect(waitsOn(told[0] as Notification)).toBe(false);
    }
    expect((await inbox("ana")).some((n) => n.tag.startsWith("expired:"))).toBe(false);
    expect((await inbox("zed")).length).toBe(0);
    // The one answered in time did not expire, then or later.
    clock += 500 * HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    expect(second.s.events().some((e) => e.kind === "approval.expired")).toBe(false);
    expect((await inbox("bo")).filter((n) => n.tag.startsWith("expired:"))).toHaveLength(1);
  });

  it("counts from when it was turned on for what already waited, and keeps its clock across a restart", async () => {
    await h.call("PUT", L("acme"), "ana", { hours: null });
    const { s, id } = await waiting("life-late");
    clock += 300 * HOUR;
    // Turned on now, for 2 hours: the request that has waited 300 hours is given 2 from the
    // first look, not expired on the spot.
    expect((await h.call("PUT", L("acme"), "ana", { hours: 2 })).status).toBe(200);
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    clock += HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    // The setting and the clock are a document of the store, one per workspace.
    const doc = new FileStore(h.root).readDoc("lifetime.acme") as {
      hours: number;
      since: Record<string, number>;
    };
    expect(doc.hours).toBe(2);
    expect(Object.keys(doc.since).some((k) => k.includes(`|a|${id}`))).toBe(true);
    expect(new FileStore(h.root).readDoc("lifetime.beta")).toBeNull();
    clock += HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(1);
    const expired = await s.waitKind("approval.expired");
    expect(expired.payload).toEqual({ approvalId: id, hours: 2 });
    await denyRest(s, [id]);
    await h.call("PUT", L("acme"), "ana", { on: false });
    expect(h.server.lifetime.policy("acme")).toEqual({ hours: null });
  });

  it("expires a plan nobody rated: it is not approved, and the people asked to rate it are told once", async () => {
    expect((await h.call("PUT", L("acme"), "ana", { hours: 2 })).status).toBe(200);
    const s = await h.socket();
    s.send({
      type: "join",
      sessionId: "life-plan",
      projectId: project,
      branch: "main",
      title: "Plan first",
      actor: { id: "bo", kind: "human", name: "bo" },
      policy: { ...gated, planFirst: true, planApproval: { min: 1, average: 3 } },
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot"));
    s.send({
      type: "directive",
      input: {
        text: "Build a greeter",
        mode: "steer",
        scope: "goal",
        supersedes: [],
        interrupt: false,
      },
    });
    const proposed = await s.waitKind("plan.proposed");
    const planId = String(proposed.payload.planId);
    expect((await inbox("bo")).some((n) => n.tag === `plan:${planId}` && !n.read)).toBe(true);
    clock += HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    clock += HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(1);
    const expired = await s.waitKind("plan.expired");
    expect(expired.payload).toEqual({ planId, hours: 2 });
    const plan = h.server.projects.get(project)?.peekState("life-plan")?.plans[planId];
    expect(plan?.status).toBe("rejected");
    expect(plan?.note).toBe(
      "This plan expired after 2 hours with no answer. It was not approved. Proposing a plan again starts a new one.",
    );
    const items = await inbox("bo");
    expect(items.find((n) => n.tag === `plan:${planId}`)?.read).toBe(true);
    const told = items.filter((n) => n.tag === `expired:plan:${planId}`);
    expect(told).toHaveLength(1);
    expect(told[0]?.title).toMatch(/plan expired after 2 hours with no answer\.$/);
    expect(waitsOn(told[0] as Notification)).toBe(false);
    // Nothing more expires, and nothing of the plan ran.
    clock += 10 * HOUR;
    expect(h.server.lifetime.sweep(clock, true)).toBe(0);
    expect(s.events().some((e) => e.kind === "plan.step.started")).toBe(false);
    await h.call("PUT", L("acme"), "ana", { hours: null });
  });
});
