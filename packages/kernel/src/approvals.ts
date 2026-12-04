/**
 * Approval gating for risky tool calls. Only humans vote. A deny by any eligible voter denies.
 */
import type {
  ApprovalPolicy,
  ApprovalRule,
  GuardNote,
  RiskClass,
  Role,
  ToolCall,
} from "@henosis/protocol";
import { ROLE_RANK } from "@henosis/protocol";

export type Vote = "approve" | "deny";
export interface VoteRecord {
  vote: Vote;
  rating: number | null;
  note: string;
  /** Decision 3: an owner decided alone, logged in their name; the rule's count is set aside. */
  override?: boolean;
}

export interface ApprovalRecord {
  id: string;
  call: ToolCall;
  /** Why the guard held the call for a person, when it was the guard that did. */
  guard?: GuardNote;
  votes: Record<string, Vote>;
  /** The same votes with their ratings and notes; `votes` stays for older readers. */
  ballots: Record<string, VoteRecord>;
  status: "pending" | "granted" | "denied";
  /**
   * Set when nobody answered in time (`approval.expired`): the request is `denied`, since
   * nothing is approved by default, and this says it was time that ended it and not a person.
   */
  expired?: Expiry;
  requestedSeq: number;
  turn: number;
  /**
   * Plan first: the plan and the zero-based step that was running when the call was made, so a
   * gate notice can say "step 4 of 4 · Migrate stored invoices" and the plan's row can point at
   * the gate. Null when no plan step was running.
   */
  planId: string | null;
  stepIndex: number | null;
}

/** The actor an expiry is written under, and who a plan it ended was "decided by": time, nobody. */
export const EXPIRY = "system";

/** When a thing that waited on people ran out of time: the event's seq and the lifetime it had. */
export interface Expiry {
  seq: number;
  hours: number;
}

/** "72 hours", "1 hour", "90 minutes": a lifetime as a sentence says it. */
export function lifetimeText(hours: number): string {
  if (hours < 1) {
    const minutes = Math.max(1, Math.round(hours * 60));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const whole = Math.round(hours * 10) / 10;
  return `${whole} hour${whole === 1 ? "" : "s"}`;
}

/**
 * What a session is told when a thing that waited on people expired: what it was, that
 * nothing was approved, and that asking again starts a new one.
 */
export function expiredSentence(what: "approval" | "plan", hours: number): string {
  return what === "approval"
    ? `This approval request expired after ${lifetimeText(hours)} with no answer. Nothing was approved. Asking again starts a new request.`
    : `This plan expired after ${lifetimeText(hours)} with no answer. It was not approved. Proposing a plan again starts a new one.`;
}

export function ruleFor(policy: ApprovalPolicy, risk: RiskClass): ApprovalRule {
  return policy[risk] ?? "owner";
}

export function requiresApproval(policy: ApprovalPolicy, risk: RiskClass): boolean {
  return ruleFor(policy, risk) !== "none";
}

/**
 * The risk class a call the guard raised is decided under. A call whose own class already asks
 * keeps it. One the policy would have let through is decided as an outbound write (`external`),
 * or as `irreversible` where the session set `external` to none. Null when the session asks
 * nobody for either: there is then no person to ask, and the runner refuses the call.
 */
export function guardedRisk(policy: ApprovalPolicy, risk: RiskClass): RiskClass | null {
  if (requiresApproval(policy, risk)) return risk;
  if (requiresApproval(policy, "external")) return "external";
  if (requiresApproval(policy, "irreversible")) return "irreversible";
  return null;
}

export function minimumRank(rule: ApprovalRule): number {
  if (rule === "none") return -1;
  if (typeof rule === "string") return ROLE_RANK[rule];
  if ("ratings" in rule) return ROLE_RANK[rule.ratings.of];
  return ROLE_RANK[rule.of];
}

export function requiredVotes(rule: ApprovalRule): number {
  if (rule === "none") return 0;
  if (typeof rule === "string") return 1;
  if ("ratings" in rule) return rule.ratings.min;
  return rule.quorum;
}

/** True for a release gate: approvals must carry ratings and their average must clear a bar. */
export function isRatingsRule(
  rule: ApprovalRule,
): rule is { ratings: { min: number; average: number; of: Role } } {
  return typeof rule === "object" && "ratings" in rule;
}

/**
 * Evaluate votes against a rule. `rankOf` gives the effective rank of a voter; voters below the
 * minimum rank are ignored entirely.
 */
export function evaluate(
  rule: ApprovalRule,
  votes: Record<string, Vote | VoteRecord>,
  rankOf: (actorId: string) => number,
): "pending" | "granted" | "denied" {
  if (rule === "none") return "granted";
  const min = minimumRank(rule);
  const eligible = Object.entries(votes)
    .filter(([actor]) => rankOf(actor) >= min)
    .map(
      ([actor, v]) =>
        [actor, typeof v === "string" ? { vote: v, rating: null, note: "" } : v] as const,
    );
  if (eligible.some(([, v]) => v.vote === "deny")) return "denied";
  const approvals = eligible.filter(([, v]) => v.vote === "approve");
  // Decision 3: an owner who decided alone grants the call whatever the count still wants.
  if (approvals.some(([actor, v]) => v.override === true && canOverride(rankOf(actor))))
    return "granted";
  if (isRatingsRule(rule)) {
    // Only rated approvals count toward a release gate; an unrated approve is a voice, not a vote.
    const rated = approvals.filter(([, v]) => v.rating !== null);
    if (rated.length < rule.ratings.min) return "pending";
    const avg = rated.reduce((n, [, v]) => n + (v.rating ?? 0), 0) / rated.length;
    return avg >= rule.ratings.average ? "granted" : "pending";
  }
  return approvals.length >= requiredVotes(rule) ? "granted" : "pending";
}

/**
 * Decision 3 (settled): an owner may approve any risk class. The override exists where one
 * owner's plain vote would not already grant the call: a quorum above one, or a release gate
 * that needs more than one rater. Under a single-role rule the owner outranks it and needs no
 * override, so the queue must not offer one there.
 */
export interface OwnerOverride {
  risk: RiskClass;
  rule: ApprovalRule;
  /** What the rule asks for, so the button can say what the override sets aside. */
  requires: string;
}

export function ownerOverride(policy: ApprovalPolicy, risk: RiskClass): OwnerOverride | null {
  const rule = ruleFor(policy, risk);
  if (rule === "none" || typeof rule === "string") return null;
  if (requiredVotes(rule) <= 1) return null;
  return { risk, rule, requires: describeRule(rule) };
}

/** True when a voter of this rank may decide alone under Decision 3. */
export function canOverride(rank: number): boolean {
  return rank >= ROLE_RANK.owner;
}

export function describeRule(rule: ApprovalRule): string {
  if (rule === "none") return "no approval needed";
  if (typeof rule === "string") return `one ${rule} or above`;
  if (isRatingsRule(rule))
    return `${rule.ratings.min} ${rule.ratings.of}s or above rating it ${rule.ratings.average}+ of 5 on average`;
  return `${rule.quorum} distinct ${rule.of}s or above`;
}
