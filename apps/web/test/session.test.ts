/**
 * The session view's words and small rules, where a wrong one misleads: a step that did not
 * happen never reads as done, a tally never counts past its total, a refusal is a sentence, a
 * branch name is checked before it is sent, and a row outside the window can still be reached.
 */
import { PLAN_NOT_APPROVED, Session } from "@henosis/kernel";
import { type Actor, DEFAULT_APPROVAL_POLICY, MAIN_BRANCH, type ToolCall } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { copy, countOf } from "../src/copy.js";
import { paperModel } from "../src/print.js";
import {
  type AgentBlock,
  BlockFolder,
  blocksOf,
  type Step,
  stepLine,
} from "../src/stream/blocks.js";
import { forkRefusal } from "../src/stream/Drawer.js";
import { centreOf, layoutOf, rangeOf } from "../src/stream/window.js";

const M = MAIN_BRANCH;
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bo: Actor = { id: "bo", kind: "human", name: "Bo" };
const agent: Actor = { id: "agent", kind: "agent", name: "s1 agent" };
const policy = {
  approvals: DEFAULT_APPROVAL_POLICY,
  contention: "block" as const,
  maxTurns: 50,
  planFirst: false,
  planApproval: { min: 1, average: 3 },
  tokenBudget: null,
};

const deploy: ToolCall = {
  id: "c-deploy",
  name: "deploy",
  args: { env: "production" },
  risk: "irreversible",
};
const write = (id: string, path: string): ToolCall => ({
  id,
  name: "workspace.write",
  args: { path, content: "x" },
  risk: "write",
});

function open(): Session {
  const s = Session.create("s1", "Doubler", policy, { ownerId: "ana" });
  s.join(M, ana, "owner");
  s.join(M, agent, "contributor");
  s.join(M, bo, "contributor");
  s.directive(M, "ana", { text: "Build a doubler and deploy it" });
  s.turnStarted(M, "agent");
  return s;
}

/** The steps of the stream's agent rows, by call id. */
function stepsOf(s: Session): Record<string, Step> {
  const rows = blocksOf(s.events(), s.state(), "ana").filter(
    (b): b is AgentBlock => b.kind === "agent",
  );
  return Object.fromEntries(rows.flatMap((b) => b.steps).map((st) => [st.id, st]));
}

describe("a step that did not happen", () => {
  it("a denied deploy reads 'Deploy to production · denied', never 'Deployed'", () => {
    const s = open();
    s.toolRequested(M, "agent", deploy);
    const approvalId = s.requestApproval(M, "agent", deploy) ?? "";
    s.vote(M, "bo", approvalId, "deny");
    s.toolCompleted(M, "agent", {
      callId: deploy.id,
      ok: false,
      output: "deploy denied by the team",
    });
    const step = stepsOf(s)[deploy.id];
    expect(step?.ok).toBe(false);
    expect(step?.why).toBe("denied");
    expect(stepLine(step as Step)).toBe("Deploy to production");
    expect(step?.result).toBe("denied");
    expect(`${stepLine(step as Step)} · ${step?.result}`).not.toMatch(/Deployed|failed/);
    // Paper prints the same line.
    const paper = paperModel(s.state(), s.events(), {
      door: "session",
      exportedBy: "Ana",
      exportedById: "ana",
      exportedAt: 0,
      agentName: "Ana's agent",
    });
    const printed = paper.rows.flatMap((r) => (r.kind === "agent" ? r.steps : []));
    expect(printed.map((st) => `${st.text} · ${st.result}`)).toEqual([
      "Deploy to production · denied",
    ]);
  });

  it("a write another session holds, or one the plan gate turns away, reads 'Write … · refused'", () => {
    const s = open();
    const held = write("c-held", "PLAN.md");
    s.toolRequested(M, "agent", held);
    s.recordBlockedWrite(M, "agent", "PLAN.md", "other-session", "claim-1");
    s.toolCompleted(M, "agent", {
      callId: held.id,
      ok: false,
      output: "PLAN.md is held by Bo's session (claim claim-1); claim it with fleet.claim",
    });
    const early = write("c-early", "src/doubler.mjs");
    s.toolRequested(M, "agent", early);
    s.toolCompleted(M, "agent", { callId: early.id, ok: false, output: PLAN_NOT_APPROVED });
    const steps = stepsOf(s);
    expect(stepLine(steps[held.id] as Step)).toBe("Write PLAN.md");
    expect(steps[held.id]?.result).toBe("refused");
    expect(stepLine(steps[early.id] as Step)).toBe("Write src/doubler.mjs");
    expect(steps[early.id]?.result).toBe("refused");
  });

  it("a tool's own failure says failed, and a step that ran keeps its past tense", () => {
    const s = open();
    const broke = write("c-broke", "src/a.mjs");
    s.toolRequested(M, "agent", broke);
    s.toolCompleted(M, "agent", { callId: broke.id, ok: false, output: "disk full" });
    const ran = write("c-ran", "src/b.mjs");
    s.toolRequested(M, "agent", ran);
    s.toolCompleted(M, "agent", { callId: ran.id, ok: true, output: "wrote src/b.mjs" });
    const steps = stepsOf(s);
    expect(`${stepLine(steps[broke.id] as Step)} · ${steps[broke.id]?.result}`).toBe(
      "Write src/a.mjs · failed",
    );
    expect(`${stepLine(steps[ran.id] as Step)} · ${steps[ran.id]?.result}`).toBe(
      "Wrote src/b.mjs · written",
    );
    // A refusal belongs to the call it met: the next call starts clean.
    expect(steps[ran.id]?.why).toBeNull();
  });

  it("folds the same whether the log arrives whole or one event at a time", () => {
    const s = open();
    s.toolRequested(M, "agent", deploy);
    const approvalId = s.requestApproval(M, "agent", deploy) ?? "";
    s.vote(M, "bo", approvalId, "deny");
    s.toolCompleted(M, "agent", { callId: deploy.id, ok: false, output: "deploy denied" });
    const events = s.events();
    const live = new BlockFolder();
    for (let i = 1; i <= events.length; i++) live.sync(events.slice(0, i), s.state(), "ana");
    expect(live.blocks).toEqual(blocksOf(events, s.state(), "ana"));
  });
});

describe("the words of a tally", () => {
  it("never counts past its total: a second rater on a one-rating bar is '2 ratings'", () => {
    expect(countOf(0, 1)).toBe("0 of 1");
    expect(countOf(1, 1)).toBe("1 of 1");
    expect(countOf(2, 1)).toBe("2");
    expect(copy.plan.progress(1, 1, 5, "approved")).toBe("1 of 1 ratings · 5 average · approved");
    expect(copy.plan.progress(2, 1, 3.5, "approved")).toBe("2 ratings · 3.5 average · approved");
    expect(copy.rating.reads(2, 1, 3.5, 3)).toBe(
      "2 ratings are in at 3.5 on average. The bar is 3.",
    );
    expect(copy.rating.reads(1, 2, 3, 4)).toBe(
      "1 of 2 ratings are in at 3 on average. The bar is 4.",
    );
    expect(copy.approval.progress(1, 2, 3)).toBe("1 of 2 raters · 3 average");
    expect(copy.approval.progress(3, 2, 3.3)).toBe("3 raters · 3.3 average");
  });

  it("stays on the 1 to 5 scale, counts one checkpoint as one, and names the session's state", () => {
    expect(copy.approval.lowestOpens(5)).toBe("A 5 opens it; a 4 holds it.");
    expect(copy.approval.lowestOpens(4)).toBe("A 4 or above opens it; a 3 holds it.");
    expect(copy.approval.lowestOpens(1)).toBe("Any rating opens it; only a deny holds it.");
    expect(copy.details.checkpoints(1)).toBe(" · 1 checkpoint");
    expect(copy.details.checkpoints(2)).toBe(" · 2 checkpoints");
    expect(copy.details.control("Awaiting approval", false, false, 1)).toBe(
      "awaiting approval · turn 1",
    );
    expect(copy.details.control("Idle", true, true, 3)).toBe("paused · interrupt pending · turn 3");
    expect(copy.usage.turnInProgress(1)).toBe("Turn 1 in progress.");
  });

  it("keeps the note typed with a decision on the line the stream prints", () => {
    expect(copy.stream.planDecided("Ana", "revise", " split the deploy out ")).toBe(
      "Ana asked for a revised plan: split the deploy out",
    );
    expect(copy.stream.planDecided("Ana", "approved")).toBe("Ana approved the plan");
  });
});

describe("a refusal", () => {
  it("is said as a sentence: ours where the kernel's words are not one", () => {
    expect(copy.refusal.say("merging requires the driver or an owner")).toBe(
      "Uniting needs the driver or an owner.",
    );
    expect(copy.refusal.say("plan is already approved")).toBe("Plan is already approved.");
    expect(copy.refusal.say("Already a sentence.")).toBe("Already a sentence.");
    expect(copy.refusal.say("  ")).toBe("");
  });

  it("meets a branch name before it is sent, by the kernel's rule", () => {
    const branches = ["main", "try/idea"];
    expect(forkRefusal("Bad Name!", branches)).toBe(copy.details.branchInvalid);
    expect(forkRefusal("-leading", branches)).toBe(copy.details.branchInvalid);
    expect(forkRefusal("try/idea", branches)).toBe(copy.details.branchTaken("try/idea"));
    expect(forkRefusal("try/other_idea-2.0", branches)).toBeNull();
    // What passes here passes the kernel, and what the kernel refuses is refused here.
    const s = open();
    expect(() => s.fork(M, "ana", "Bad Name!")).toThrow(/branch names/);
    expect(s.fork(M, "ana", "try/other_idea-2.0").kind).toBe("branch.created");
  });
});

describe("a row outside the window", () => {
  it("is brought to the middle of the viewport from its place in the layout", () => {
    // 200 rows of 100 px; the gate is row 20, some 16,000 px above the end.
    const layout = layoutOf(200, () => 100);
    const view = 800;
    const top = centreOf(layout, 20, view);
    expect(top).toBe(2000 - (view - 100) / 2);
    const mounted = rangeOf(layout, top, view, 600);
    expect(mounted.start).toBeLessThanOrEqual(20);
    expect(mounted.end).toBeGreaterThan(20);
    // A row taller than the viewport sits at its top; the first row never scrolls negative.
    const tall = layoutOf(3, (i) => (i === 1 ? 2000 : 100));
    expect(centreOf(tall, 1, view)).toBe(100);
    expect(centreOf(layout, 0, view)).toBe(0);
    expect(
      centreOf(
        layoutOf(0, () => 0),
        5,
        view,
      ),
    ).toBe(0);
  });
});
