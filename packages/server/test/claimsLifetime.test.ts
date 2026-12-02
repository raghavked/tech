/**
 * A session holds files only while it is live (projectHost.ts): a session that comes to rest
 * releases what it held, a claim expires when its session says nothing for the claim's
 * lifetime, a contention is closed when nothing is left to decide in it, and sessions that
 * were refused the same file do not open a contention with each other.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionPolicy } from "@henosis/protocol";
import { DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import type { Model, ModelRequest, ModelResponse } from "@henosis/runner";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAIM_IDLE_MS,
  ProjectHost,
  type ProjectHostOptions,
  SETTLED_NOTE,
} from "../src/projectHost.js";

const free: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: { read: "none", write: "none", exec: "none", external: "none", irreversible: "none" },
  maxTurns: 200,
};
const gated: SessionPolicy = { ...free, approvals: { ...free.approvals, exec: "contributor" } };
const planFirst: SessionPolicy = {
  ...free,
  planFirst: true,
  planApproval: { min: 1, average: 4 },
};

const active = (host: ProjectHost) =>
  Object.values(host.state().claims).filter((c) => c.status === "active");
const openContentions = (host: ProjectHost) =>
  Object.values(host.state().contentions).filter((c) => !c.resolved);
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
};

/** The scripted model, counting the calls made of it. */
function counted(): { model: Model; calls: () => number } {
  const inner = new ScriptedModel();
  let n = 0;
  return {
    calls: () => n,
    model: {
      name: inner.name,
      provider: inner.provider,
      complete: (req: ModelRequest): Promise<ModelResponse> => {
        n += 1;
        return inner.complete(req);
      },
    },
  };
}

describe("claims last as long as the work", () => {
  let root: string;
  let clock: number;
  const open = (extra: Partial<ProjectHostOptions> = {}) =>
    new ProjectHost({
      root,
      projectId: "billing",
      orgId: "nw",
      teamId: "pay",
      name: "Billing",
      model: new ScriptedModel(),
      tools: defaultTools(),
      sessionPolicy: free,
      now: () => clock,
      ...extra,
    });
  const start = (host: ProjectHost, id: string, owner: string, policy?: SessionPolicy) => {
    const sh = host.session(id, {
      title: "Build a doubling helper",
      ownerId: owner,
      ...(policy ? { policy } : {}),
    });
    sh.session.join("main", { id: owner, kind: "human", name: owner }, "owner");
    sh.session.directive("main", owner, { text: "Build a doubling helper" });
    return sh;
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-claims-"));
    clock = 5_000_000;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("a session that finished holds nothing, so the next one writes the same files", async () => {
    const host = open();
    const a = start(host, "s-ana", "ana");
    await a.drive();
    expect(a.session.state().turns.at(-1)?.summary.startsWith("DONE")).toBe(true);
    // It claimed what it wrote while it worked, and let go when it came to rest.
    const mine = Object.values(host.state().claims).filter((c) => c.sessionId === "s-ana");
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((c) => c.status === "released")).toBe(true);
    // The second session used to be refused PLAN.md for ever.
    const b = start(host, "s-bo", "bo");
    await b.drive();
    expect(b.session.state().blockedWrites).toEqual([]);
    expect(host.state().violations).toEqual([]);
    expect(b.session.state().turns.at(-1)?.summary.startsWith("DONE")).toBe(true);
    expect(active(host)).toEqual([]);
    expect(openContentions(host)).toEqual([]);
    host.close();
  });

  it("sessions refused the same file do not contend with each other, and what is open closes when the holder rests", async () => {
    const host = open({ sessionPolicy: gated });
    // Ana's session waits on an approval while it holds the files it wrote.
    const a = start(host, "s-ana", "ana");
    void a.drive();
    await until(() => a.session.state().status === "awaiting_approval");
    expect(active(host).length).toBeGreaterThan(0);
    // Six more sessions want the same files and are refused.
    const others = [];
    for (let i = 0; i < 6; i++) {
      const sh = start(host, `s-${i}`, `u${i}`, free);
      await sh.drive();
      expect(sh.session.state().blockedWrites.length).toBeGreaterThan(0);
      others.push(sh);
    }
    // It was one contention for every pair of them: 15 for six. A refused write is no write.
    expect(openContentions(host).filter((c) => c.kind === "path-overlap")).toEqual([]);
    expect(openContentions(host).length).toBeLessThanOrEqual(6);
    // One of them asks for the file by name: that is a contention with the holder.
    const verdict = host.project.claim(
      "s-0",
      { type: "path", pattern: "PLAN.md" },
      "exclusive",
      "need it",
    );
    expect(verdict.granted).toBe(false);
    expect(openContentions(host).map((c) => c.kind)).toContain("claim");
    // Ana's session is approved, finishes, and lets go: nothing is left to decide.
    const pending = Object.values(a.session.state().approvals).find((x) => x.status === "pending");
    a.session.vote("main", "ana", pending?.id ?? "", "approve", 5);
    await until(() => a.atRest());
    expect(active(host).filter((c) => c.sessionId === "s-ana")).toEqual([]);
    expect(openContentions(host)).toEqual([]);
    const closed = Object.values(host.state().contentions).find((c) => c.kind === "claim");
    expect(closed?.note).toBe(SETTLED_NOTE);
    expect(closed?.winnerSessionId).toBeNull();
    // The summary a list reads says the same.
    expect(host.summary().contentions).toBe(0);
    host.close();
  });

  it("a blocked session takes no model turn until the file is let go, then takes one and gets on", async () => {
    const { model, calls } = counted();
    const host = open({ sessionPolicy: gated, model });
    const a = start(host, "s-ana", "ana");
    void a.drive();
    await until(() => a.session.state().status === "awaiting_approval");
    // Bo's plan-first session: the plan is approved, then its first write is refused.
    const b = start(host, "s-bo", "bo", planFirst);
    b.session.onEvent((e) => {
      if (e.kind === "plan.proposed")
        queueMicrotask(() => b.session.ratePlan("main", "bo", e.payload.planId, 5, ""));
    });
    await b.drive();
    await until(() => b.session.state().turns.at(-1)?.reason === "blocked" && !b.busy);
    const st = b.session.state();
    expect(st.blockedWrites.length).toBeGreaterThan(0);
    // It used to run to maxTurns: 200 turns and 598 model calls. Now it waits.
    expect(st.turns.length).toBeLessThanOrEqual(3);
    const waitingAt = calls();
    await b.drive();
    await b.drive();
    expect(calls()).toBe(waitingAt);
    expect(b.session.state().turns.length).toBe(st.turns.length);
    // Ana's session finishes and lets go: Bo's is woken, once, and does its work.
    const pending = Object.values(a.session.state().approvals).find((x) => x.status === "pending");
    a.session.vote("main", "ana", pending?.id ?? "", "approve", 5);
    await until(() => b.session.state().turns.at(-1)?.summary.startsWith("DONE") === true);
    const done = b.session.state();
    expect(done.turns.at(-1)?.summary.startsWith("DONE")).toBe(true);
    expect(done.turns.length).toBeLessThanOrEqual(st.turns.length + 3);
    expect(calls()).toBeLessThan(60);
    host.close();
  });

  it("a claim expires after its lifetime of silence, and a claim made by hand lasts as long", async () => {
    const host = open({ sessionPolicy: gated });
    const a = start(host, "s-ana", "ana");
    void a.drive();
    await until(() => a.session.state().status === "awaiting_approval");
    const held = active(host).length;
    expect(held).toBeGreaterThan(0);
    // A person holds a file for a session that has not started.
    host.session("s-cy", { title: "Later", ownerId: "cy" });
    host.claimFor("cy", "s-cy", { type: "path", pattern: "docs/later.md" }, "exclusive", "soon");
    clock += CLAIM_IDLE_MS - 1000;
    expect(host.sweep()).toMatchObject({ expired: 0, released: 0 });
    expect(active(host).length).toBe(held + 1);
    // An hour with nothing said: the claims are gone, and the ledger says they expired.
    clock += 2000;
    expect(host.sweep().expired).toBe(held + 1);
    expect(active(host)).toEqual([]);
    expect(Object.values(host.state().claims).every((c) => c.status === "expired")).toBe(true);
    host.close();
  });

  it("claims left by sessions that finished before a restart are let go", async () => {
    // A ledger as the old server left it: a finished session still holding its files.
    const first = open();
    const a = start(first, "s-ana", "ana");
    await a.drive();
    first.project.claim("s-ana", { type: "path", pattern: "PLAN.md" }, "exclusive", "left over");
    expect(active(first).length).toBe(1);
    first.close();
    const host = open();
    expect(active(host).length).toBe(1);
    // A write that meets the left-over claim is not refused: the claim is let go on the spot.
    const b = start(host, "s-bo", "bo");
    await b.drive();
    expect(b.session.state().blockedWrites).toEqual([]);
    expect(active(host)).toEqual([]);
    host.close();
  });
});
