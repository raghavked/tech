/**
 * A turn that ends in an error (the model could not be called: a key the provider refused, a
 * spend limit that was reached) is not tried again by itself. It waits for a person, also in
 * a plan-first session whose approved plan still has steps to do.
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
import type { Model, ModelRequest } from "../src/model.js";
import { Runner } from "../src/runner.js";
import { ScriptedModel } from "../src/scripted.js";
import { defaultTools } from "../src/tools.js";

const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: DEFAULT_APPROVAL_POLICY,
  maxTurns: 40,
};
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
const M = MAIN_BRANCH;
const LIMIT = "Ana has reached today's limit of 2M tokens.";

/** The scripted model until `refuse` is set; then every call throws, as a refused call does. */
function setup(p: SessionPolicy) {
  const state = { refuse: false, calls: 0 };
  const inner = new ScriptedModel();
  const model: Model = {
    name: inner.name,
    async complete(req: ModelRequest) {
      state.calls++;
      if (state.refuse) throw new Error(LIMIT);
      return inner.complete(req);
    },
  };
  const s = Session.create("s", "Guide", p);
  s.join(M, ana, "owner");
  const r = new Runner(s, M, bot, model, defaultTools());
  return { s, r, state };
}

describe("a turn that ends in an error", () => {
  it("is not run again by itself", async () => {
    const { s, r, state } = setup(policy);
    state.refuse = true;
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    expect(s.state().turns.map((t) => [t.reason, t.summary])).toEqual([["error", LIMIT]]);
    expect(state.calls).toBe(1);
    await r.drive();
    expect(s.state().turns).toHaveLength(1);
  });

  it("waits for a person in a plan-first session with an approved plan too", async () => {
    const { s, r, state } = setup({
      ...policy,
      planFirst: true,
      planApproval: { min: 1, average: 3 },
    });
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    const plan = Object.values(s.state().plans)[0];
    s.ratePlan(M, "ana", plan?.id ?? "", 5);
    expect(Object.values(s.state().plans)[0]?.status).toBe("approved");
    const before = s.state().turns.length;
    state.refuse = true;
    await r.drive();
    // One stopped turn with the sentence, not a turn per try until the session's last.
    expect(s.state().turns.length).toBe(before + 1);
    expect(s.state().turns.at(-1)).toMatchObject({ reason: "error", summary: LIMIT });
    // A person says to go on, the limit is lifted, and the plan is carried out.
    state.refuse = false;
    s.directive(M, "ana", { text: "Carry on with the guide", scope: "pace" });
    await r.drive();
    expect(Object.values(s.state().plans)[0]?.status).toBe("done");
  });
});
