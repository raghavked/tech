/**
 * A blocked turn waits. A plan-first session whose approved step is refused (a host it may not
 * read, a file another session holds) used to start the next turn at once, and the next, up to
 * `maxTurns`: hundreds of model calls that could only say the same thing. Now a turn that ended
 * blocked is not followed by another until what it waits on changes: a word from a person, the
 * plan's rating, or the file being let go.
 */
import { Session } from "@henosis/kernel";
import {
  type Actor,
  DEFAULT_APPROVAL_POLICY,
  DEFAULT_SESSION_POLICY,
  MAIN_BRANCH,
  type SessionPolicy,
} from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import type { Model, ModelRequest, ModelResponse } from "../src/model.js";
import { Runner } from "../src/runner.js";
import { ScriptedModel } from "../src/scripted.js";
import { defaultTools, type WorkspaceGuard } from "../src/tools.js";

const M = MAIN_BRANCH;
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
const planFirst: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: DEFAULT_APPROVAL_POLICY,
  planFirst: true,
  planApproval: { min: 1, average: 4 },
  maxTurns: 200,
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

/** Approve the plan as soon as it is proposed, as a teammate who is watching would. */
function rateWhenProposed(s: Session): void {
  s.onEvent((e) => {
    if (e.kind !== "plan.proposed") return;
    queueMicrotask(() => s.ratePlan(M, "ana", e.payload.planId, 5, ""));
  });
}

describe("a blocked plan-first turn", () => {
  it("does not start another turn until something it waits on changes", async () => {
    const s = Session.create("s", "Billing", planFirst);
    s.join(M, ana, "owner");
    rateWhenProposed(s);
    const { model, calls } = counted();
    // No firewall: the read of the spec is refused, and the scripted model stops on it.
    const r = new Runner(s, M, bot, model, defaultTools());
    s.directive(M, "ana", {
      text: "Build a billing page and deploy it. Read https://example.com/spec first",
    });
    await r.drive();
    await r.drive();
    const st = s.state();
    const last = st.turns[st.turns.length - 1];
    expect(last?.reason).toBe("blocked");
    expect(last?.summary).toContain("could not be read");
    // The plan, then the one attempt that was refused. It used to be 200 turns and 598 calls.
    expect(st.turns.length).toBeLessThanOrEqual(3);
    expect(calls()).toBeLessThanOrEqual(8);
    expect(r.shouldTurn()).toBe(false);
    // A word from a person is what it waits for: one more turn, and it waits again.
    const before = calls();
    s.directive(M, "ana", { text: "Try once more", mode: "steer", scope: "retry" });
    await r.drive();
    expect(s.state().turns.length).toBe(st.turns.length + 1);
    expect(calls() - before).toBeLessThanOrEqual(4);
    expect(r.shouldTurn()).toBe(false);
  });

  it("starts again when the file it was refused is let go, once", async () => {
    const s = Session.create("s", "Notes", { ...planFirst, planFirst: false });
    s.join(M, ana, "owner");
    let held = true;
    const guard: WorkspaceGuard = {
      checkWrite: () =>
        held
          ? { ok: false, holderSessionId: "other", holderOwner: "Bo", claimId: "clm_1" }
          : { ok: true },
      claim: () => ({ granted: true, claimId: "clm_2", detail: "" }),
      release: () => "released",
      context: () => "",
      reportStatus: () => {},
      holds: (claimId) => claimId === "clm_1" && held,
    };
    const { model, calls } = counted();
    const r = new Runner(s, M, bot, model, defaultTools(), { guard });
    s.onEvent((e) => {
      if (e.kind !== "approval.requested") return;
      queueMicrotask(() => s.vote(M, "ana", e.payload.approvalId, "approve", 5));
    });
    s.directive(M, "ana", { text: "Build a doubling helper" });
    await r.drive();
    let st = s.state();
    expect(st.turns[st.turns.length - 1]?.reason).toBe("blocked");
    expect(st.blockedWrites.length).toBeGreaterThan(0);
    const turns = st.turns.length;
    const after = calls();
    // Still held: it waits, however often it is asked.
    await r.drive();
    await r.drive();
    expect(s.state().turns.length).toBe(turns);
    expect(calls()).toBe(after);
    // Let go: it takes the turn it was waiting for and gets on with the work.
    held = false;
    expect(r.shouldTurn()).toBe(true);
    await r.drive();
    st = s.state();
    expect(st.turns.length).toBeGreaterThan(turns);
    expect(Object.keys(st.workspace).length).toBeGreaterThan(0);
    expect(st.turns[st.turns.length - 1]?.reason).toBe("done");
  });
});
