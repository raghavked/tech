/**
 * A thing that waits on people can run out of time (`approval.expired`, `plan.expired`):
 * the fold ends it as not approved, the same on every replica, however the log is cut.
 */
import {
  type Actor,
  DEFAULT_SESSION_POLICY,
  MAIN_BRANCH,
  type SessionPolicy,
} from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { expiredSentence, lifetimeText } from "../src/approvals.js";
import { activePlan, planWaiting } from "../src/plans.js";
import { checkReplay, stateHash } from "../src/replay.js";
import { Session } from "../src/session.js";
import { fold, initialState, reduce } from "../src/state.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bo: Actor = { id: "bo", kind: "human", name: "Bo" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
const M = MAIN_BRANCH;

const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: { ...DEFAULT_SESSION_POLICY.approvals, exec: "contributor", write: "contributor" },
  planFirst: true,
  planApproval: { min: 1, average: 3 },
};

const call = (id: string, risk: "exec" | "write" = "exec") => ({
  id,
  name: risk === "exec" ? "shell.run" : "workspace.write",
  args: { command: "pnpm test" },
  risk,
});

function setup() {
  const s = Session.create("s1", "Waits", policy);
  s.join(M, bot, "contributor");
  s.join(M, ana, "owner");
  s.join(M, bo, "contributor");
  s.directive(M, "ana", { text: "Build a thing" });
  return s;
}

describe("a request nobody answers", () => {
  it("expires as not approved, once, and says so in the state", () => {
    const s = setup();
    s.turnStarted(M, "agent");
    const first = s.requestApproval(M, "agent", call("c1")) as string;
    const second = s.requestApproval(M, "agent", call("c2", "write")) as string;
    // Bo answers the second in time; the first runs out.
    s.vote(M, "bo", second, "approve");
    const expired = s.expireApproval(M, first, 72);
    expect(expired?.kind).toBe("approval.expired");
    expect(expired?.actor).toBe("system");
    const st = s.state();
    expect(st.approvals[first]?.status).toBe("denied");
    expect(st.approvals[first]?.expired).toEqual({ seq: expired?.seq, hours: 72 });
    expect(st.approvals[second]?.status).toBe("granted");
    expect(st.approvals[second]?.expired).toBeUndefined();
    // Nothing was approved by default, and nothing changes it after: a late vote is refused,
    // a second expiry is not written, one of a request somebody answered is not either.
    expect(() => s.vote(M, "ana", first, "approve")).toThrow();
    expect(s.expireApproval(M, first, 72)).toBeNull();
    expect(s.expireApproval(M, second, 72)).toBeNull();
    expect(s.expireApproval(M, "nope", 72)).toBeNull();
    expect(s.state().approvals[first]?.status).toBe("denied");
    // Asking again is a new request with its own id.
    const again = s.requestApproval(M, "agent", call("c1")) as string;
    expect(again).not.toBe(first);
    expect(s.state().approvals[again]?.status).toBe("pending");
  });

  it("ends a plan nobody rated as rejected by time, with the sentence the session is told", () => {
    const s = setup();
    s.turnStarted(M, "agent");
    s.proposePlan(M, "agent", {
      steps: [{ title: "Write it", estTokens: 100, risk: "write" }],
      rationale: "One step.",
    });
    const planId = s.state().activePlanId as string;
    expect(planWaiting(s.state())).toBe(true);
    const e = s.expirePlan(M, planId, 72);
    expect(e?.kind).toBe("plan.expired");
    const p = activePlan(s.state());
    expect(p?.status).toBe("rejected");
    expect(p?.decidedBy).toBe("system");
    expect(p?.expired).toEqual({ seq: e?.seq, hours: 72 });
    expect(p?.note).toBe(expiredSentence("plan", 72));
    expect(p?.note).toBe(
      "This plan expired after 72 hours with no answer. It was not approved. Proposing a plan again starts a new one.",
    );
    expect(planWaiting(s.state())).toBe(false);
    // A rating after it changes nothing, and it does not expire twice.
    expect(() => s.ratePlan(M, "ana", planId, 5)).toThrow();
    expect(s.expirePlan(M, planId, 72)).toBeNull();
    // A plan the team approved in time is never ended by time.
    s.proposePlan(M, "agent", { steps: [{ title: "Again", estTokens: 50, risk: "write" }] });
    const next = s.state().activePlanId as string;
    s.ratePlan(M, "ana", next, 5);
    expect(s.state().plans[next]?.status).toBe("approved");
    expect(s.expirePlan(M, next, 72)).toBeNull();
  });

  it("says a lifetime in words", () => {
    expect(lifetimeText(72)).toBe("72 hours");
    expect(lifetimeText(1)).toBe("1 hour");
    expect(lifetimeText(0.5)).toBe("30 minutes");
    expect(expiredSentence("approval", 72)).toBe(
      "This approval request expired after 72 hours with no answer. Nothing was approved. Asking again starts a new request.",
    );
  });

  it("folds the same however the log is cut, and leaves an earlier state as it was", () => {
    const s = setup();
    s.turnStarted(M, "agent");
    const a1 = s.requestApproval(M, "agent", call("c1")) as string;
    s.proposePlan(M, "agent", { steps: [{ title: "Write it", estTokens: 100, risk: "write" }] });
    const planId = s.state().activePlanId as string;
    s.expireApproval(M, a1, 72);
    s.expirePlan(M, planId, 48);
    const a2 = s.requestApproval(M, "agent", call("c2")) as string;
    s.vote(M, "ana", a2, "deny");
    s.note(M, "ana", "we will look tomorrow");
    const events = s.log.eventsOf(M);

    // One pass, event by event, in halves and in chunks: one state.
    const whole = fold(events);
    let stepwise = initialState(M);
    for (const e of events) stepwise = reduce(stepwise, e);
    expect(stepwise).toEqual(whole);
    for (const size of [1, 2, 3, 5, 7]) {
      let st = initialState(M);
      for (let i = 0; i < events.length; i += size) st = fold(events.slice(i, i + size), st);
      expect(stateHash(st)).toBe(stateHash(whole));
    }
    const half = Math.floor(events.length / 2);
    expect(stateHash(fold(events.slice(half), fold(events.slice(0, half))))).toBe(stateHash(whole));

    // The state before the expiry is not changed by folding the expiry onto it.
    const at = events.findIndex((e) => e.kind === "approval.expired");
    const before = fold(events.slice(0, at));
    const kept = structuredClone(before);
    const after = fold(events.slice(at), before);
    expect(before).toEqual(kept);
    expect(before.approvals[a1]?.status).toBe("pending");
    expect(after.approvals[a1]?.status).toBe("denied");
    expect(after.plans[planId]?.expired?.hours).toBe(48);

    // The chain verifies and a resume from the middle is a full replay.
    expect(checkReplay(s.log, M).ok).toBe(true);
    // A second replica that reads the log from its store agrees.
    const copy = Session.fromSerialized(s.log.serialize());
    expect(stateHash(copy.state())).toBe(stateHash(s.state()));
  });
});
