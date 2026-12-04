/**
 * The stream's own line for what expired (apps/web/src/stream/blocks.ts): an approval or a
 * plan that waited its workspace's lifetime with no answer is said where it happened, once,
 * in a sentence that names what was asked and how long it waited.
 */
import { Session } from "@henosis/kernel";
import {
  type Actor,
  DEFAULT_SESSION_POLICY,
  MAIN_BRANCH,
  type SessionPolicy,
} from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.js";
import { BlockFolder, blocksOf } from "../src/stream/blocks.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
const M = MAIN_BRANCH;
const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: { ...DEFAULT_SESSION_POLICY.approvals, exec: "contributor", write: "contributor" },
  planFirst: true,
  planApproval: { min: 1, average: 3 },
};

function setup() {
  const s = Session.create("s1", "Waits", policy);
  s.join(M, bot, "contributor");
  s.join(M, ana, "owner");
  s.directive(M, "ana", { text: "Build a doubling helper" });
  s.turnStarted(M, "agent");
  return s;
}
const dividers = (s: Session) =>
  blocksOf(s.log.eventsOf(M), s.state(), "ana").flatMap((b) =>
    b.kind === "divider" ? [b.text] : [],
  );

describe("what the stream says when something expired", () => {
  it("says an approval nobody answered expired, with what was asked and how long it waited", () => {
    const s = setup();
    const asked = s.requestApproval(M, "agent", {
      id: "c1",
      name: "shell.run",
      args: { command: "pnpm", args: ["test"] },
      risk: "exec",
    }) as string;
    expect(dividers(s).join("\n")).not.toContain("expired");
    s.expireApproval(M, asked, 72);
    const line =
      "The request to run pnpm test expired after 72 hours with no answer. Nothing was approved. Asking again starts a new request.";
    expect(dividers(s)).toContain(line);
    expect(copy.loose.approvalExpired("run pnpm test", "72 hours")).toBe(line);
    // Said once: an expiry that changed nothing (the request was already settled) is not a line.
    const answered = s.requestApproval(M, "agent", {
      id: "c2",
      name: "shell.run",
      args: { command: "pnpm", args: ["build"] },
      risk: "exec",
    }) as string;
    s.vote(M, "ana", answered, "approve");
    expect(s.expireApproval(M, answered, 72)).toBeNull();
    expect(dividers(s).filter((t) => t.includes("expired"))).toEqual([line]);
  });

  it("says a plan nobody rated expired, in hours or in minutes as the lifetime was", () => {
    const s = setup();
    s.proposePlan(M, "agent", {
      steps: [{ title: "Write it", estTokens: 100, risk: "write" }],
      rationale: "One step.",
    });
    const planId = s.state().activePlanId as string;
    s.expirePlan(M, planId, 0.5);
    expect(dividers(s)).toContain(
      'The plan for "Build a doubling helper" expired after 30 minutes with no answer. It was not approved. Proposing a plan again starts a new one.',
    );
    expect(copy.loose.planExpired("", "1 hour")).toBe(
      "The plan expired after 1 hour with no answer. It was not approved. Proposing a plan again starts a new one.",
    );
  });

  it("is the same line whether the log arrives whole or an event at a time", () => {
    const s = setup();
    const asked = s.requestApproval(M, "agent", {
      id: "c1",
      name: "deploy",
      args: { env: "production" },
      risk: "irreversible",
    }) as string;
    const before = s.log.eventsOf(M).length;
    const folder = new BlockFolder();
    folder.sync(s.log.eventsOf(M), s.state(), "ana");
    s.expireApproval(M, asked, 1);
    const live = folder.sync(s.log.eventsOf(M), s.state(), "ana");
    expect(s.log.eventsOf(M).length).toBe(before + 1);
    const text = (bs: ReturnType<typeof blocksOf>) =>
      bs.flatMap((b) => (b.kind === "divider" ? [b.text] : []));
    expect(text(live)).toEqual(dividers(s));
    expect(text(live).at(-1)).toBe(
      "The request to deploy to production expired after 1 hour with no answer. Nothing was approved. Asking again starts a new request.",
    );
  });
});
