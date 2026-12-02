/**
 * The project ledger's fold is linear and deterministic: a ledger folded in one pass, one
 * event at a time or in two halves gives the same state; a state handed out earlier is not
 * changed by a later event; an event copies only what it touches; and the ledger is never
 * written to (a policy that arrived in an event is copied before it is changed).
 */
import { describe, expect, it } from "vitest";
import type { ProjectEvent } from "../src/events.js";
import { Project } from "../src/project.js";
import {
  foldProject,
  initialProjectState,
  type ProjectState,
  reduceProject,
} from "../src/state.js";

const report = (sessionId: string, turn: number) => ({
  sessionId,
  status: "working",
  goal: "Ship invoices",
  turn,
  summary: `turn ${turn}`,
  activePaths: ["src/billing/pdf.ts"],
  pendingApprovals: 0,
});

/** A ledger that uses every kind of project event at least once. */
function variedLedger(): ProjectEvent[] {
  const p = Project.create("billing", "northwind", "payments", "Billing page", {
    autoClaimOnWrite: true,
    claimTtlTurns: 0,
  });
  p.join("dee", "Dee", "admin");
  p.join("ana", "Ana", "member");
  p.join("bo", "Bo", "member");
  p.setRole("dee", "bo", "lead");
  p.setPolicy("dee", { claimTtlTurns: 2, tokenBudget: 50_000 });
  p.registerSession("s-ana", "ana", "Invoice PDF");
  p.registerSession("s-bo", "bo", "Tax lines");
  p.crew("ana", "s-ana", "Invoice rollout");
  p.briefed("s-ana", "agent", "fleet", 3, "Bo's session holds the tax lines.");
  const a = p.claim("s-ana", { type: "path", pattern: "src/billing/" }, "exclusive", "invoices");
  const b = p.claim("s-bo", { type: "path", pattern: "src/billing/tax.ts" }, "exclusive", "tax");
  p.recordViolation("s-bo", "src/billing/tax.ts", a.claimId);
  const open = Object.values(p.state().contentions).find((c) => !c.resolved);
  if (open) p.resolveContention("dee", open.id, "s-bo", "Bo owns tax this week");
  p.claim("s-bo", { type: "path", pattern: "src/billing/tax.ts" }, "exclusive", "tax");
  const own = p.claim("s-ana", { type: "path", pattern: "docs/" }, "exclusive", "docs");
  p.release("s-ana", own.claimId);
  p.claim("s-ana", { type: "path", pattern: "src/pdf/" }, "exclusive", "pdf");
  const d = p.directive("dee", { text: "Freeze the schema" });
  if (d.kind === "project.directive.submitted") p.withdrawDirective("dee", d.payload.directiveId);
  p.note("dee", "Standup at ten");
  for (let turn = 1; turn <= 4; turn++) {
    p.reportStatus(report("s-ana", turn));
    p.reportStatus(report("s-bo", turn + 3));
    p.expireStale();
  }
  p.closeSession("s-bo");
  p.leave("bo");
  expect(b.granted).toBe(false);
  return p.events();
}

describe("the project ledger's fold", () => {
  it("gives the same state in one pass, one event at a time and in two halves", () => {
    const events = variedLedger();
    expect(new Set(events.map((e) => e.kind)).size).toBeGreaterThanOrEqual(19);
    const once = foldProject(events);
    let stepped = initialProjectState();
    for (const e of events) stepped = reduceProject(stepped, e);
    const mid = Math.floor(events.length / 2);
    const halves = foldProject(events.slice(mid), foldProject(events.slice(0, mid)));
    let byChunk = initialProjectState();
    for (let at = 0; at < events.length; at += 3)
      byChunk = foldProject(events.slice(at, at + 3), byChunk);
    for (const s of [stepped, halves, byChunk]) {
      expect(s).toEqual(once);
      expect(JSON.stringify(s)).toBe(JSON.stringify(once));
    }
  });

  it("leaves a state handed out earlier as it was, and never writes to the ledger", () => {
    const events = variedLedger();
    const ledger = JSON.stringify(events);
    const kept: { state: ProjectState; was: string }[] = [];
    let s = initialProjectState();
    for (const e of events) {
      s = reduceProject(s, e);
      kept.push({ state: s, was: JSON.stringify(s) });
    }
    for (const k of kept) expect(JSON.stringify(k.state)).toBe(k.was);
    const mid = Math.floor(events.length / 2);
    const from = foldProject(events.slice(0, mid));
    const was = JSON.stringify(from);
    foldProject(events.slice(mid), from);
    expect(JSON.stringify(from)).toBe(was);
    // The policy the project was created with is still what its first event says, though a
    // later event changed the policy in the state.
    expect(JSON.stringify(events)).toBe(ledger);
    expect(foldProject(events).policy.claimTtlTurns).toBe(2);
    const created = events[0];
    expect(created?.kind === "project.created" && created.payload.policy.claimTtlTurns).toBe(0);
  });

  it("an event copies what it touches and shares the rest", () => {
    const events = variedLedger();
    const p = Project.fromSerialized({
      version: 1,
      branches: [{ name: "main", parent: null, forkPoint: null, createdSeq: 0 }],
      events: { main: events },
    });
    const before = p.state();
    p.note("dee", "One more");
    const after = p.state();
    expect(after).not.toBe(before);
    expect(after.notes).toHaveLength(before.notes.length + 1);
    expect(after.notes).not.toBe(before.notes);
    expect(after.sessions).toBe(before.sessions);
    expect(after.claims).toBe(before.claims);
    expect(after.members).toBe(before.members);
  });

  it("folds a long ledger in time that grows with the ledger, not with its square", () => {
    const p = Project.create("billing", "northwind", "payments", "Billing page", {
      autoClaimOnWrite: true,
      claimTtlTurns: 0,
    });
    p.join("ana", "Ana", "member");
    const N = 600;
    for (let i = 0; i < N; i++) {
      const id = `s-${i}`;
      p.registerSession(id, "ana", `Task ${i}`);
      p.briefed(id, "agent", "fleet", 1, `brief for task ${i}`);
      p.claim(id, { type: "path", pattern: `plans/task_${i}.md` }, "exclusive", "plan");
      for (let turn = 1; turn <= 4; turn++) p.reportStatus(report(id, turn));
      p.note("ana", `task ${i} done`);
    }
    const events = p.events();
    const t0 = performance.now();
    const state = foldProject(events);
    const ms = performance.now() - t0;
    expect(Object.keys(state.sessions)).toHaveLength(N);
    // Copying the whole state per event took about half a minute at this size; this takes
    // well under a second, and the bound leaves room for a busy machine.
    expect(ms).toBeLessThan(4000);
  }, 60_000);
});
