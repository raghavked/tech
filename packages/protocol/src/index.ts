/**
 * Henosis session protocol.
 *
 * Everything in a session is an event in an append-only, hash-chained log. Humans and
 * agents are actors; participants are actors with a role in a session. Directives are how
 * humans steer; approvals gate risky tool calls; checkpoints make forks and merges possible.
 *
 * This package is the single source of truth for the shapes exchanged between the kernel,
 * the runner, the server, the CLI and the web client. It has no runtime dependency except zod.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------------------
// Actors and roles
// ---------------------------------------------------------------------------------------

export const ActorKind = z.enum(["human", "agent", "system"]);
export type ActorKind = z.infer<typeof ActorKind>;

export const Actor = z.object({
  id: z.string().min(1),
  kind: ActorKind,
  name: z.string().min(1),
});
export type Actor = z.infer<typeof Actor>;

/** Authority lattice: observer < contributor < driver < owner. */
export const Role = z.enum(["observer", "contributor", "driver", "owner"]);
export type Role = z.infer<typeof Role>;

export const ROLE_RANK: Record<Role, number> = {
  observer: 0,
  contributor: 1,
  driver: 2,
  owner: 3,
};

/** Rank of a project-level directive from a lead: above every session role. */
export const LEAD_RANK = 4;

export const DirectiveOrigin = z.enum(["session", "project"]);
export type DirectiveOrigin = z.infer<typeof DirectiveOrigin>;

// ---------------------------------------------------------------------------------------
// Directives: how humans steer the agent
// ---------------------------------------------------------------------------------------

/**
 * steer      sets the register for a scope (what to do / how to do it); subject to arbitration
 * constrain  adds a standing constraint; constraints accumulate and never conflict
 * pause      stop at the next safe point; resume continues
 * cancel     stop the current turn and discard pending work for this epoch
 */
export const DirectiveMode = z.enum(["steer", "constrain", "pause", "resume", "cancel"]);
export type DirectiveMode = z.infer<typeof DirectiveMode>;

/** The scope "goal" is the top-level objective; every other scope is free-form (e.g. "api", "tests"). */
export const GOAL_SCOPE = "goal";

/**
 * Offline directives (Decision 4): a disconnected client holds what a person typed
 * (directives, votes, plan ratings, handoff answers) in order and replays it the moment the
 * session is joined again (`apps/web/src/offlineQueue.ts`). The kernel's safe-point rule for
 * a replayed directive is the one it has for a live one: it is appended to the log at once
 * and lands on the agent at the next turn boundary, when the runner re-reads the intent.
 * Nothing is injected into a turn in flight; `interrupt` asks for the next safe point inside
 * the turn, exactly as online. The kernel does not know a directive was replayed.
 */
export const DirectiveInput = z.object({
  text: z.string().min(1).max(20_000),
  mode: DirectiveMode.default("steer"),
  scope: z.string().min(1).max(64).default(GOAL_SCOPE),
  /** Explicit supersession of earlier directives (by id). */
  supersedes: z.array(z.string()).default([]),
  /** Ask the runner to abandon the current turn at the next safe point and re-plan. */
  interrupt: z.boolean().default(false),
  /**
   * What sent the directive, for a host that relays its outcome (a council's step is
   * `council:<id>:<step>`). Never shown: the text is what people and the agent read.
   */
  ref: z.string().min(1).max(160).optional(),
});
export type DirectiveInput = z.infer<typeof DirectiveInput>;

export const DirectiveStatus = z.enum([
  "active",
  "superseded",
  "withdrawn",
  "shadowed",
  "contended",
  "consumed",
]);
export type DirectiveStatus = z.infer<typeof DirectiveStatus>;

// ---------------------------------------------------------------------------------------
// Tools, risk and approvals
// ---------------------------------------------------------------------------------------

export const RiskClass = z.enum(["read", "write", "exec", "external", "irreversible"]);
export type RiskClass = z.infer<typeof RiskClass>;

/** Who must approve a tool call of a given risk class. */
/**
 * A rating is a 1..5 confidence a human attaches to an approval or a plan. A release gate is
 * an approval rule that needs `min` approving raters at `of` or above whose average rating is
 * at least `average`; any deny still denies. This is how the people who consume the code
 * sign off before a push or a deploy.
 */
export const Rating = z.number().int().min(1).max(5);
export type Rating = z.infer<typeof Rating>;

/**
 * The rating a plain Approve carries under a release gate when the person picked none. One
 * value for every surface: the web app's Approve, the Slack adapter's Approve, a widget's App
 * Intent. "4 is the default the app sends" must be true wherever a vote is cast.
 */
export const DEFAULT_RATING: Rating = 4;

export const ApprovalRule = z.union([
  z.literal("none"),
  z.literal("contributor"),
  z.literal("driver"),
  z.literal("owner"),
  z.object({ quorum: z.number().int().min(1), of: Role }),
  z.object({
    ratings: z.object({
      min: z.number().int().min(1),
      average: z.number().min(1).max(5),
      of: Role,
    }),
  }),
]);
export type ApprovalRule = z.infer<typeof ApprovalRule>;

export const ApprovalPolicy = z.record(RiskClass, ApprovalRule);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = {
  read: "none",
  write: "none",
  exec: "contributor",
  external: "driver",
  irreversible: { ratings: { min: 2, average: 4, of: "contributor" } },
};

export const ContentionPolicy = z.enum(["block", "driver-wins", "latest-wins"]);
export type ContentionPolicy = z.infer<typeof ContentionPolicy>;

export const SessionPolicy = z.object({
  approvals: ApprovalPolicy.default(DEFAULT_APPROVAL_POLICY),
  contention: ContentionPolicy.default("block"),
  /** Maximum agent turns per branch before the runner stops and asks for direction. */
  maxTurns: z.number().int().min(1).default(200),
  /**
   * Plan first: before any write, exec, external or irreversible tool, the agent proposes a
   * plan (steps with token estimates) and the people in the session rate it; it proceeds
   * once `planApproval` is met. Token optimisation starts here: the plan is the budget.
   */
  planFirst: z.boolean().default(false),
  planApproval: z
    .object({
      min: z.number().int().min(1).default(1),
      average: z.number().min(1).max(5).default(3),
    })
    .default({ min: 1, average: 3 }),
  /** Soft token budget for the session (input + output); null means none. */
  tokenBudget: z.number().int().min(1).nullable().default(null),
});
export type SessionPolicy = z.infer<typeof SessionPolicy>;
export const DEFAULT_SESSION_POLICY: SessionPolicy = SessionPolicy.parse({});
/** What a client may set when it starts a session; the host fills the rest from its default. */
export const SessionPolicyPatch = SessionPolicy.partial();
export type SessionPolicyPatch = z.infer<typeof SessionPolicyPatch>;

/** Model token usage for one call. Counted by the model provider; synthesised offline. */
export const Usage = z.object({
  input: z.number().int().min(0).default(0),
  output: z.number().int().min(0).default(0),
  cacheRead: z.number().int().min(0).default(0),
  cacheWrite: z.number().int().min(0).default(0),
  /**
   * How many times the provider ran code in its own sandbox during the call, as the provider
   * counted it. Absent when it ran none, so older logs and other providers read the same.
   */
  codeRuns: z.number().int().min(0).optional(),
});
export type Usage = z.infer<typeof Usage>;
export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export function addUsage(a: Usage, b: Partial<Usage> | undefined): Usage {
  if (!b) return a;
  return {
    input: a.input + (b.input ?? 0),
    output: a.output + (b.output ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
    // Kept off a sum that ran no code, so sums made before the count existed compare equal.
    ...((a.codeRuns ?? 0) + (b.codeRuns ?? 0) > 0
      ? { codeRuns: (a.codeRuns ?? 0) + (b.codeRuns ?? 0) }
      : {}),
  };
}
/** What a budget counts: input plus output. Cache reads and writes are reported, not budgeted. */
export function usageTotal(u: Partial<Usage> | undefined): number {
  return (u?.input ?? 0) + (u?.output ?? 0);
}

// ---------------------------------------------------------------------------------------
// Usage report: GET /api/usage on the server, `api.usage()` in the web client
// ---------------------------------------------------------------------------------------

export interface UsageQuery {
  org?: string;
  team?: string;
  project?: string;
  /** The session owner's user id. */
  user?: string;
  /** A seq on the logical clock: events after it count. An ISO time is accepted and ignored. */
  since?: string;
  /** Count only the last N agent turns of every session (the range control's honest unit). */
  turns?: string;
}

export interface UsageSessionRow {
  projectId: string;
  sessionId: string;
  title: string;
  ownerId: string;
  usage: Usage;
  /** Turns ended in the counted range. */
  turns: number;
  /** The session policy's soft budget, when it has one. */
  budget: number | null;
}

export interface UsageUserRow {
  userId: string;
  name: string;
  usage: Usage;
  /** The person's spend by provider, largest first; absent on older servers. */
  providers?: { provider: string; usage: Usage }[];
}

/**
 * Spend through one provider's API. `provider` is `anthropic`, `openai`, `google` or `custom`
 * (a workspace's own endpoint) as the log recorded it with each call; `demo` for the scripted
 * stand-in, which costs nothing real; `unrecorded` for calls whose log names neither a
 * provider nor a model that tells (older logs, a session whose log is gone).
 */
export interface UsageProviderRow {
  provider: string;
  usage: Usage;
  /** Model calls counted. */
  calls: number;
  /** The same spend by the model id called, largest first. */
  models: { model: string; usage: Usage; calls: number }[];
  /**
   * The same spend by the person it is attributed to (a session's owner, a model's owner),
   * largest first. A page: `usersTotal` says how many people there are (absent on older servers).
   */
  users: { userId: string; name: string; usage: Usage }[];
  usersTotal?: number;
}

export interface UsageProjectRow {
  projectId: string;
  name: string;
  usage: Usage;
  /**
   * The project's soft budget (Decision 8): a number a lead set on the ledger policy, else
   * the sum of its open sessions' budgets, else null. `budgetSource` says which.
   */
  budget: number | null;
  budgetSource: "project" | "sessions" | null;
}

/**
 * The pace read against a budget. The store keeps a logical clock, so the pace is tokens per
 * agent turn over the counted range, and the forecast says how many turns are left before the
 * budget's 80 % line and its end, never a date. Nothing stops at 100 %.
 */
export interface UsageForecast {
  /** The budget the pace is read against: the project's, or the sum of the projects' in scope. */
  budget: number | null;
  /**
   * Input + output spent so far in the counted range by what `budget` covers: the projects
   * that carry a budget, or everything in scope when none does.
   */
  spent: number;
  /** Agent turns that ended in the counted range, in the same projects as `spent`. */
  turns: number;
  /** Tokens per turn (`spent` over `turns`); 0 before the first turn. */
  perTurn: number;
  /** Turns at this pace until 80 % of the budget; 0 when already past; null without a budget or a pace. */
  turnsToWarn: number | null;
  /** Turns at this pace until the budget; 0 when already over; null without a budget or a pace. */
  turnsToBudget: number | null;
  /** The method, in words, for the page foot. */
  method: string;
}

/** Cache tokens, reported beside the budget and never counted against it. */
export interface UsageCache {
  read: number;
  write: number;
  /** Cache reads as a share of all input the model saw (input + cache read), 0..1. */
  shareOfInput: number;
}

/**
 * What a person's member models spent speaking in councils (docs/19_council.md): every
 * `council.said` of a model they own, and of a shared team agent in a council they convened.
 * The work a council assigns runs in ordinary sessions and is counted in `bySession`.
 */
export interface UsageCouncilRow {
  userId: string;
  name: string;
  /** Councils the person's models spoke in. */
  councils: number;
  usage: Usage;
}

/** Usage spent in agent turns `from`..`to` (inclusive) across the sessions in the report. */
export interface UsageTurnBucket {
  from: number;
  to: number;
  usage: Usage;
  /** Model calls in the bucket. */
  calls: number;
}

export interface UsageReport {
  totals: Usage;
  /** A page of the sessions in scope, heaviest first; `sessionsTotal` says how many there are. */
  bySession: UsageSessionRow[];
  /** Per person: their sessions' spend plus what their models said in councils. A page, heaviest first. */
  byUser: UsageUserRow[];
  /** How many sessions and people the whole lists held, and the agent turns counted in all (absent on older servers). */
  sessionsTotal?: number;
  usersTotal?: number;
  turnsCounted?: number;
  /** Per project: the sessions' spend; council deliberation is in `byCouncil`. */
  byProject: UsageProjectRow[];
  /** Per person, the council deliberation spend alone; a row only for those whose models spoke. */
  byCouncil: UsageCouncilRow[];
  /** Per provider, with the models called and the people it is attributed to; sums to `totals`. */
  byProvider: UsageProviderRow[];
  /**
   * The time series. The store keeps a logical clock only (no wall-clock time on any event),
   * so usage is grouped by the agent turn it was spent in rather than by day.
   */
  byTurnBucket: UsageTurnBucket[];
  /** Cache reads and writes in the counted range; outside every budget. */
  cache: UsageCache;
  /** The pace against the budget in scope. */
  forecast: UsageForecast;
  /** The seq the report counts from, or null for everything. */
  since: number | null;
  /** Only the last N agent turns of every session were counted, when `turns` was asked for. */
  turns: number | null;
  clock: "logical";
  /** Query parts that could not be applied, in words. */
  warnings: string[];
}

// ---------------------------------------------------------------------------------------
// Glance: GET /api/glance?user= on the server; the one needs-you number for a phone tab, a
// widget, a menu-bar panel and the push badge (mobile-rail, widgets)
// ---------------------------------------------------------------------------------------

/** The top gate a glance shows: the one approval the person should look at first. */
export interface GlanceGate {
  projectId: string;
  sessionId: string;
  title: string;
  /** The session owner's name: "in Ana's session". */
  owner: string;
  approvalId: string;
  /**
   * The held call. `what` is the act in words, as the inbox says it ("run node --test
   * test/a.test.mjs"), and `code` the part of it set in mono; both are absent from an older
   * server, where `name` (the tool's own, "shell.run") is all there is.
   */
  call: { name: string; risk: RiskClass; what?: string; code?: string };
  /** The rule in words, as `describeRule` says it. */
  rule: string;
  /** A release gate: the approve carries a 1..5 rating. */
  ratings: boolean;
  /** Approving ballots from eligible voters so far, and how many the rule needs. */
  votes: number;
  needed: number;
  /** Under a release gate: the average rating so far and the bar; null otherwise. */
  average: number | null;
  bar: number | null;
}

export interface GlanceReport {
  user: { id: string; name: string } | null;
  /**
   * The one needs-you number: approvals this person can still vote on plus handoffs offered
   * to them. Never mentions. The same figure rides in every push payload as `needsYou`.
   */
  needsYou: number;
  approvals: number;
  handoffs: number;
  topGate: GlanceGate | null;
  /**
   * The sessions in the person's projects. `open`: every session that was not closed or
   * deleted. `live`: the open ones whose agent is working or that wait on a person; a session
   * at rest (finished, cancelled, never started) is open and not live. The other three count
   * live sessions by status. `live` is absent from a server older than the field.
   */
  agents: {
    open: number;
    live?: number;
    running: number;
    awaitingApproval: number;
    blocked: number;
  };
  /**
   * Tokens the person's sessions spent today (UTC calendar day). The logs keep a logical clock,
   * so the server counts model calls as they land and keeps the day totals beside the store.
   */
  tokensToday: Usage;
  day: string;
}

/**
 * `POST /api/glance/vote?user=<id>`: Approve or Deny from a widget, the App Intent's server
 * half. It is the same vote as in the session: a plain approve under a release gate sends
 * `DEFAULT_RATING`; under any other rule it carries no rating, as the app's does not. A deny
 * never carries one.
 */
export const GlanceVote = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  approvalId: z.string().min(1),
  vote: z.enum(["approve", "deny"]),
  rating: Rating.optional(),
  note: z.string().max(2000).default(""),
});
export type GlanceVote = z.infer<typeof GlanceVote>;
/** The body a widget sends: `note` may be left out. */
export type GlanceVoteInput = z.input<typeof GlanceVote>;

export interface GlanceVoteResult {
  /** What the ballot did: the gate granted or denied on this vote, or it still waits. */
  outcome: "granted" | "denied" | "pending";
  /** The rating the ballot carried (`DEFAULT_RATING` for a plain approve under a release gate), or null. */
  rating: Rating | null;
  /** The gate after the vote: approving ballots that count, and how many the rule needs. */
  votes: number;
  needed: number;
  /** The glance after the vote, so a widget redraws from one answer. */
  glance: GlanceReport;
}

/** One step of a plan the agent proposes before it acts. */
export const PlanStep = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string().default(""),
  estTokens: z.number().int().min(0).default(0),
  risk: RiskClass.default("write"),
});
export type PlanStep = z.infer<typeof PlanStep>;
export const PlanStatus = z.enum(["proposed", "approved", "revise", "rejected", "done"]);
export type PlanStatus = z.infer<typeof PlanStatus>;

export const ToolCall = z.object({
  id: z.string(),
  name: z.string(),
  args: z.record(z.unknown()),
  risk: RiskClass,
});
export type ToolCall = z.infer<typeof ToolCall>;

/**
 * A connector a result came from or a model call drew on (docs/24_connectors.md). `owner` is
 * the person whose own access a personal connector is; null for a workspace connector, which
 * every member may use. `label` names it as a person would ("Ana's Mailbox").
 */
export const ConnectorRef = z.object({
  id: z.string().max(80),
  owner: z.string().max(128).nullable(),
  label: z.string().max(200),
});
export type ConnectorRef = z.infer<typeof ConnectorRef>;

/**
 * A document a connector's result carried (docs/23_work_panel.md, "A connected document"): its
 * title, where the connector says it lives, and the hash its text is kept under in the
 * session's blobs, as a file's content is. `cut` says the text was longer than is kept; `at`
 * is the wall-clock time the connector answered. The text itself is never in the event.
 */
export const ConnectedDocument = z.object({
  title: z.string().max(200),
  /** The source link as the connector gave it; empty when it gave none. */
  uri: z.string().max(2000),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  chars: z.number().int().min(0),
  cut: z.boolean(),
  at: z.string().max(40),
});
export type ConnectedDocument = z.infer<typeof ConnectedDocument>;

/**
 * What a connector's call gave back, by name and never by content (docs/26_governance.md):
 * how many items, and the identifiers the result carried (resource addresses, titles, ids).
 */
export const ReturnedItems = z.object({
  count: z.number().int().min(0),
  ids: z.array(z.string().max(200)).max(20),
});
export type ReturnedItems = z.infer<typeof ReturnedItems>;

export const ToolResult = z.object({
  callId: z.string(),
  ok: z.boolean(),
  output: z.string(),
  /** The connector the result came from; a personal one is sent only to people it is shared with. */
  connector: ConnectorRef.optional(),
  /**
   * Set by the server on the copy of a result it sends to a person the connector is not shared
   * with: the label of the connector. `output` is then the sentence that says so, never the content.
   */
  withheld: z.string().max(200).optional(),
  /**
   * The guard's taint (docs/21_network_and_guard.md). `private`: the result holds data that
   * belongs to a person, named as a person would name the source ("Ana's private memory").
   * `untrusted`: the result holds text from outside the team (a web page), named by where it
   * came from. A tool declares both; the kernel keeps them per branch.
   */
  private: z.array(z.string().max(200)).max(20).optional(),
  untrusted: z.array(z.string().max(200)).max(20).optional(),
  /** A connector's call: the identifiers of what came back and a count, never the content. */
  returned: ReturnedItems.optional(),
  /** A connector's call: the documents the result carried, each kept in the session's blobs. */
  documents: z.array(ConnectedDocument).max(8).optional(),
  /**
   * Code the model provider ran in its own sandbox (docs/21_network_and_guard.md, "Code at the
   * provider"): the provider's result block as JSON, for a result that is not plain output (a
   * file operation, an error), so the turn can be sent back to the provider as it was given.
   */
  raw: z.string().max(24_000).optional(),
});
export type ToolResult = z.infer<typeof ToolResult>;

/**
 * Why the guard held a call for a person (docs/21_network_and_guard.md): the sentence that
 * names both ends, whether the always-on rules or the workspace's model screen raised it, and
 * the two ends themselves. `screen` is the model's one line when the screen also asked.
 */
export const GuardNote = z.object({
  reason: z.string().max(400),
  by: z.enum(["rules", "model"]),
  sources: z.array(z.string().max(200)).max(20).default([]),
  destination: z.string().max(200).default(""),
  screen: z.string().max(400).optional(),
});
export type GuardNote = z.infer<typeof GuardNote>;

/** Why the workspace firewall refused an outbound call (packages/runner/src/egress.ts). */
export const EgressRefusalCode = z.enum([
  "not_allowed",
  "address",
  "scheme",
  "credentials",
  "port",
  "url",
  "redirects",
  // The guard held a call and the session asks nobody: there was no person to hold it for.
  "guard",
]);
export type EgressRefusalCode = z.infer<typeof EgressRefusalCode>;

// ---------------------------------------------------------------------------------------
// Events: the only way state changes
// ---------------------------------------------------------------------------------------

const base = <K extends string, P extends z.ZodTypeAny>(kind: K, payload: P) =>
  z.object({ kind: z.literal(kind), payload });

export const EventBody = z.discriminatedUnion("kind", [
  base(
    "session.created",
    z.object({
      sessionId: z.string(),
      title: z.string(),
      policy: SessionPolicy,
      /** Project this session belongs to; "default" when the fleet layer is not used. */
      projectId: z.string().default("default"),
      /** User id of the human who started the session, when identity is known. */
      ownerId: z.string().nullable().default(null),
    }),
  ),
  base("participant.joined", z.object({ actor: Actor, role: Role })),
  base("participant.left", z.object({ actorId: z.string() })),
  base("role.changed", z.object({ actorId: z.string(), role: Role, by: z.string() })),

  base("directive.submitted", z.object({ directiveId: z.string(), input: DirectiveInput })),
  base("directive.withdrawn", z.object({ directiveId: z.string() })),

  base(
    "contention.resolved",
    z.object({
      contentionId: z.string(),
      /** Which directive wins; the others become superseded. Null = resolver wrote a new one. */
      winner: z.string().nullable(),
      replacementDirectiveId: z.string().nullable(),
    }),
  ),

  base("agent.turn.started", z.object({ turn: z.number().int(), epoch: z.number().int() })),
  base(
    "agent.model.completed",
    z.object({
      turn: z.number().int(),
      text: z.string(),
      toolCalls: z.array(ToolCall),
      /** Opaque model identity for the record; never used to reproduce output. */
      model: z.string(),
      usage: Usage.optional(),
      /** Whose API answered (`anthropic`, `openai`, `google`, `custom`); absent for the stand-in and in older logs. */
      provider: z.string().max(40).optional(),
      /**
       * The personal connectors whose results this call could read (docs/24_connectors.md):
       * what it wrote is sent only to people every one of them is shared with. Absent when none.
       */
      sources: z.array(ConnectorRef).max(20).optional(),
    }),
  ),
  base("agent.tool.requested", z.object({ turn: z.number().int(), call: ToolCall })),
  base("agent.tool.completed", z.object({ turn: z.number().int(), result: ToolResult })),
  base(
    "agent.turn.ended",
    z.object({
      turn: z.number().int(),
      reason: z.enum(["done", "interrupted", "paused", "cancelled", "blocked", "error"]),
      summary: z.string(),
    }),
  ),

  base(
    "approval.requested",
    z.object({
      approvalId: z.string(),
      call: ToolCall,
      /** Plan first: the plan step the call belongs to, so a gate notice names the step it waits at. */
      planId: z.string().optional(),
      stepIndex: z.number().int().min(0).optional(),
      /** Set when the guard raised the call to a person: the notice says why. */
      guard: GuardNote.optional(),
    }),
  ),
  base(
    "approval.voted",
    z.object({
      approvalId: z.string(),
      vote: z.enum(["approve", "deny"]),
      rating: Rating.optional(),
      note: z.string().default(""),
      /** Decision 3: an owner decided alone, logged in their name. */
      override: z.boolean().optional(),
    }),
  ),

  /**
   * Nobody answered within the workspace's lifetime for things that wait (docs/26_governance.md):
   * the request is over and nothing was approved. Asking again makes a new request.
   */
  base("approval.expired", z.object({ approvalId: z.string(), hours: z.number().min(0) })),

  /** Plan first: the agent proposes, people rate, the kernel decides against the policy. */
  base(
    "plan.proposed",
    z.object({
      planId: z.string(),
      turn: z.number().int(),
      goal: z.string(),
      steps: z.array(PlanStep),
      estTokens: z.number().int().min(0),
      rationale: z.string().default(""),
    }),
  ),
  base(
    "plan.rated",
    z.object({ planId: z.string(), rating: Rating, note: z.string().default("") }),
  ),
  base(
    "plan.decided",
    z.object({
      planId: z.string(),
      status: z.enum(["approved", "revise", "rejected"]),
      note: z.string().default(""),
      /** "policy" when the ratings met the policy; otherwise the deciding actor's id. */
      by: z.string(),
    }),
  ),
  /** Nobody rated or decided the plan within the workspace's lifetime: it is over, not approved. */
  base("plan.expired", z.object({ planId: z.string(), hours: z.number().min(0) })),
  base(
    "plan.step.started",
    z.object({ planId: z.string(), stepId: z.string(), turn: z.number().int() }),
  ),
  base(
    "plan.step.completed",
    z.object({
      planId: z.string(),
      stepId: z.string(),
      turn: z.number().int(),
      tokens: z.number().int().min(0),
      note: z.string().default(""),
    }),
  ),

  base("handoff.requested", z.object({ handoffId: z.string(), to: z.string() })),
  base("handoff.accepted", z.object({ handoffId: z.string() })),
  base("handoff.declined", z.object({ handoffId: z.string() })),

  base(
    "checkpoint.created",
    z.object({
      checkpointId: z.string(),
      /** Content hash of the workspace tree manifest. */
      tree: z.string(),
      label: z.string(),
    }),
  ),
  base(
    "workspace.changed",
    z.object({
      /** path -> blob hash, or null for deletion. */
      changes: z.record(z.string().nullable()),
    }),
  ),

  base(
    "branch.created",
    z.object({ branch: z.string(), fromCheckpoint: z.string(), fromBranch: z.string() }),
  ),
  base(
    "branch.merged",
    z.object({
      source: z.string(),
      base: z.string(),
      /** path -> blob hash after merge, or null for deletion. */
      tree: z.record(z.string().nullable()),
      conflicts: z.array(z.string()),
      /** Directives re-entered from the source branch, with their original authors and ranks. */
      carried: z.array(
        z.object({
          id: z.string(),
          author: z.string(),
          rank: z.number().int(),
          input: DirectiveInput,
        }),
      ),
    }),
  ),

  base("note.posted", z.object({ text: z.string() })),

  // ---- fleet layer: events a project host writes into a session -------------------------
  base(
    "project.directive.applied",
    z.object({
      directiveId: z.string(),
      projectDirectiveId: z.string(),
      projectId: z.string(),
      /** User id of the lead who issued it on the project. */
      author: z.string(),
      input: DirectiveInput,
    }),
  ),
  base("project.directive.withdrawn", z.object({ directiveId: z.string() })),
  base(
    "workspace.blocked",
    z.object({ path: z.string(), holderSessionId: z.string(), claimId: z.string() }),
  ),
  // ---- the workspace firewall: what the agent's tools reached and were refused -----------
  base(
    "egress.refused",
    z.object({
      /** The tool call that asked; the stream words its step as refused. */
      callId: z.string(),
      host: z.string().max(260),
      code: EgressRefusalCode,
      /** The sentence a person can act on. */
      reason: z.string().max(400),
    }),
  ),
  /** The first time a branch reaches a host; the Details drawer lists them. */
  base("egress.reached", z.object({ host: z.string().max(260) })),
  // ---- connectors: which personal connectors are set aside for who is present ------------
  base(
    "connectors.changed",
    z.object({
      /** Every personal connector set aside after this change, with the people it is not shared with. */
      aside: z
        .array(z.object({ connector: ConnectorRef, because: z.array(z.string().max(120)).max(20) }))
        .max(50),
      /** The sentence the stream shows once ("Bo joined. Ana's Mailbox is set aside while he is here."). */
      text: z.string().max(600),
    }),
  ),
  base(
    "fleet.contention.mirrored",
    z.object({
      contentionId: z.string(),
      kind: z.enum(["claim", "path-overlap", "merge-conflict"]),
      sessionIds: z.array(z.string()),
      resource: z.string(),
      resolved: z.boolean(),
    }),
  ),
]);
export type EventBody = z.infer<typeof EventBody>;
export type EventKind = EventBody["kind"];

/** A committed log entry. `id` is sha256 over (prev, branch, seq, actor, ts, body). */
export const SessionEvent = z
  .object({
    id: z.string(),
    prev: z.string().nullable(),
    seq: z.number().int().min(0),
    branch: z.string(),
    /** Lamport-style logical clock, monotonic per branch. */
    ts: z.number().int().min(0),
    actor: z.string(),
  })
  .and(EventBody);
export type SessionEvent = z.infer<typeof SessionEvent>;

export const MAIN_BRANCH = "main";

// ---------------------------------------------------------------------------------------
// Wire protocol (websocket)
// ---------------------------------------------------------------------------------------

export const ClientMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("join"),
    sessionId: z.string(),
    actor: Actor,
    /** Phase-0 auth: a shared token checked by the server. */
    token: z.string().optional(),
    branch: z.string().default(MAIN_BRANCH),
    /** Identity in users.json; roles derive from memberships when present. */
    userId: z.string().optional(),
    /** Project to create the session in when it does not exist yet. */
    projectId: z.string().optional(),
    title: z.string().optional(),
    /**
     * Resume: the seq of the last event this client already holds on `branch`. The snapshot
     * then carries only the events after it; folding them onto the client's state gives the
     * same state as folding the full history. Omit (or send a seq the branch does not have)
     * for the full history.
     */
    sinceSeq: z.number().int().min(0).optional(),
    /**
     * Reconnect: how many dials this socket took (0 or absent on a first connection). Echoed
     * in the snapshot's `reconnect` so the views can say "back after 3 tries".
     */
    attempt: z.number().int().min(0).optional(),
    /**
     * How this client wants to be told who is here. `delta`: the whole list once, in answer to
     * this join, then `presence.delta` messages that carry only who changed and who left.
     * Absent (or `full`): the whole list every time anyone's presence changes, as before.
     */
    presence: z.enum(["full", "delta"]).optional(),
    /**
     * The creator's choices (plan first, a token budget) for a session this join creates.
     * A session that already exists keeps the policy it was made with. The page that opens a
     * new session sends them here as well as in `session.create`, so whichever of the two
     * reaches a busy server first makes the session as the person asked.
     */
    policy: SessionPolicyPatch.optional(),
  }),
  z.object({ type: z.literal("directive"), input: DirectiveInput }),
  z.object({ type: z.literal("withdraw"), directiveId: z.string() }),
  z.object({
    type: z.literal("resolve"),
    contentionId: z.string(),
    winner: z.string().nullable(),
    replacement: DirectiveInput.optional(),
  }),
  z.object({
    type: z.literal("vote"),
    approvalId: z.string(),
    vote: z.enum(["approve", "deny"]),
    rating: Rating.optional(),
    note: z.string().default(""),
    /** Decision 3: an owner decides alone ("Approve for Cy · logged in your name"). */
    override: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("plan.rate"),
    planId: z.string(),
    rating: Rating,
    note: z.string().default(""),
  }),
  z.object({
    type: z.literal("plan.decide"),
    planId: z.string(),
    status: z.enum(["approved", "revise", "rejected"]),
    note: z.string().default(""),
  }),
  z.object({ type: z.literal("handoff.request"), to: z.string() }),
  z.object({ type: z.literal("handoff.accept"), handoffId: z.string() }),
  z.object({ type: z.literal("handoff.decline"), handoffId: z.string() }),
  z.object({ type: z.literal("role"), actorId: z.string(), role: Role }),
  z.object({ type: z.literal("checkpoint"), label: z.string().default("manual") }),
  z.object({ type: z.literal("fork"), branch: z.string(), fromCheckpoint: z.string().optional() }),
  z.object({ type: z.literal("merge"), source: z.string() }),
  z.object({ type: z.literal("switch"), branch: z.string() }),
  z.object({ type: z.literal("note"), text: z.string() }),
  /**
   * A person writes a file of the workspace on the branch they are on (the Work panel's
   * edit). Recorded as their `workspace.changed`; a contributor or above may, subject to the
   * project's claims as the agent's write is. `base` is the blob hash the edit started from
   * (null: a new file); a file that moved on since is refused, never overwritten.
   */
  z.object({
    type: z.literal("write"),
    path: z.string().min(1).max(240),
    content: z.string().max(120_000),
    base: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal("presence"), status: z.string().max(200) }),
  z.object({ type: z.literal("brief") }),
  z.object({ type: z.literal("leave") }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const PresenceEntry = z.object({
  actor: Actor,
  role: Role,
  branch: z.string(),
  status: z.string(),
  online: z.boolean(),
});
export type PresenceEntry = z.infer<typeof PresenceEntry>;

/** Backoff for a dropped socket: 0.5s, 1s, 2s, 4s … capped at 15s. Clients add their own jitter. */
export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 15_000;
export function reconnectBackoffMs(attempt: number): number {
  return Math.min(RECONNECT_BASE_MS * 2 ** Math.max(0, Math.floor(attempt)), RECONNECT_MAX_MS);
}

/**
 * What a snapshot says about the dial that produced it: the attempt the client reported, the
 * delay the server asks it to wait before dialling again should this socket drop (one backoff
 * policy for a fleet of tabs), and whether the snapshot resumed a held history (a delta after
 * `sinceSeq`) or replaced it.
 */
export const ReconnectInfo = z.object({
  attempt: z.number().int().min(0),
  delayMs: z.number().int().min(0),
  resumed: z.boolean(),
});
export type ReconnectInfo = z.infer<typeof ReconnectInfo>;

export const ServerMessage = z.discriminatedUnion("type", [
  /**
   * Full event history of a branch (or the events after `sinceSeq`); the client folds it with
   * the same reducer as the server. `reconnect` is absent on a branch switch.
   */
  z.object({
    type: z.literal("snapshot"),
    branch: z.string(),
    events: z.array(SessionEvent),
    reconnect: ReconnectInfo.optional(),
  }),
  z.object({ type: z.literal("event"), event: SessionEvent }),
  z.object({ type: z.literal("presence"), entries: z.array(PresenceEntry) }),
  /**
   * Presence as a change, for a client that joined with `presence: "delta"`: the entries that
   * are new or different, and the ids of the people no longer listed. Applied to the list the
   * last `presence` message gave, it yields the list a `presence` message would carry now.
   */
  z.object({
    type: z.literal("presence.delta"),
    upsert: z.array(PresenceEntry),
    remove: z.array(z.string()),
  }),
  z.object({ type: z.literal("brief"), markdown: z.string() }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("joined"), sessionId: z.string(), branch: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

export const PROTOCOL_VERSION = 1;
