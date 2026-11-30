/**
 * Team skills, captured from what worked (docs/22_skills.md). The server watches a session
 * for a correction that ended well, using signals the log already holds:
 *
 *   plan    a plan sent back for revision, rejected or rated under the bar, and a plan for the
 *           same goal approved afterwards
 *   step    a step or gate denied, or rated under the gate's bar, and the same call granted
 *           afterwards
 *   steer   a person steering while a turn was in flight (or interrupting), after which a turn
 *           ended done
 *   asked   a person saying "remember how to do this" or "make this a skill"
 *
 * When the session next comes to rest, a skill is drafted from that span: by the workspace's
 * own model when the workspace runs on its own key (a bounded prompt, through the model
 * factory, never on a key of the server's), and otherwise assembled from the same pieces
 * without any model. The draft is saved as `proposed`; a person keeps it. Nothing is drafted
 * twice from one span, and nothing is drafted where a skill already covers the directive.
 *
 * It also says when a prompt worked first time (`promptOffer`): approved at the first attempt
 * with a high rating and no correction, so the session can offer to keep it for the others.
 */
import {
  isRatingsRule,
  planWaiting,
  ratingSummary,
  ruleFor,
  type Session,
  type SessionState,
} from "@henosis/kernel";
import { GOAL_SCOPE, type SessionEvent, type ToolCall, usageTotal } from "@henosis/protocol";
import { type Model, type ModelRequest, skillWords } from "@henosis/runner";
import { describeCall } from "./notify.js";
import {
  cleanSkillName,
  parseSkillMarkdown,
  type Skill,
  type SkillCorrection,
  type SkillRegistry,
} from "./skills.js";

export type SpanSignal = "plan" | "step" | "steer" | "asked";

/** A stretch of a session's log in which a person corrected the agent, or asked for a skill. */
export interface CaptureSpan {
  /** Stable for the span, on every branch that inherits it: nothing is drafted twice from one. */
  key: string;
  signal: SpanSignal;
  /** The goal the session was on when the correction was made. */
  directive: string;
  corrections: SkillCorrection[];
  /**
   * The seq at which the correction was answered (the plan approved, the call granted), or
   * for a steer or an ask the seq it was made at. The span has ended well once a turn ends
   * done after it.
   */
  settledSeq: number;
}

/** "remember how to do this", "make this a skill", "save this as a skill", "turn this into a skill". */
export const ASK_PATTERN =
  /\b(?:remember how to do (?:this|that)|make (?:this|that|it) (?:into )?a skill|save (?:this|that|it) as a skill|turn (?:this|that|it) into a skill)\b/i;

/** A rating at or above this is a high one. */
export const HIGH_RATING = 4;

const oneLine = (text: string, max: number): string => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** A call's identity across attempts: the same tool on the same path, command or environment. */
function callSignature(call: ToolCall): string {
  const a = call.args as Record<string, unknown>;
  const args = Array.isArray(a.args) ? ` ${(a.args as unknown[]).map(String).join(" ")}` : "";
  const what = a.path ?? a.command ?? a.env;
  return `${call.name}:${typeof what === "string" ? `${what}${args}` : JSON.stringify(a)}`;
}

/**
 * Every span of a branch's log that holds a correction. A plan or step span is listed only
 * once it was answered (approved, granted); a steer or an ask at once. Whether the session
 * has since ended well is for the caller (`readySpans`).
 */
export function findSpans(events: readonly SessionEvent[], state: SessionState): CaptureSpan[] {
  const human = (id: string) => state.participants[id]?.actor.kind === "human";
  const nameOf = (id: string) => state.participants[id]?.actor.name ?? id;
  const spans: CaptureSpan[] = [];
  const planBar = state.policy.planApproval.average;
  let goal: string | null = null;
  let openTurn: number | null = null;
  let turn = 0;
  /** What people said to the agent since the goal was set, for a skill someone asks for. */
  let sinceGoal: SkillCorrection[] = [];
  const goalAtApproval = new Map<string, string>();
  const voteSeq = new Map<string, number>();
  const lastVote = new Map<string, number>();
  const lastPlanWord = new Map<string, number>();
  const planBad = new Map<string, (SkillCorrection & { planId: string })[]>();

  for (const e of events) {
    switch (e.kind) {
      case "agent.turn.started":
        openTurn = e.payload.turn;
        turn = e.payload.turn;
        break;
      case "agent.turn.ended":
        openTurn = null;
        break;
      case "directive.submitted":
      case "note.posted": {
        if (!human(e.actor)) break;
        const said = e.kind === "note.posted" ? e.payload.text : e.payload.input.text;
        if (ASK_PATTERN.test(said)) {
          if (goal)
            spans.push({
              key: `asked:${e.id}`,
              signal: "asked",
              directive: goal,
              corrections: [
                ...sinceGoal,
                {
                  kind: "asked",
                  by: e.actor,
                  byName: nameOf(e.actor),
                  text: said,
                  about: "",
                  turn,
                  seq: e.seq,
                },
              ],
              settledSeq: e.seq,
            });
          break;
        }
        if (e.kind === "note.posted") break;
        const input = e.payload.input;
        // A council's step and a relayed order are a host's words, not a person's correction.
        if (input.ref || (input.mode !== "steer" && input.mode !== "constrain")) break;
        const correction: SkillCorrection = {
          kind: "steered",
          by: e.actor,
          byName: nameOf(e.actor),
          text: input.text,
          about: input.scope === GOAL_SCOPE ? "" : input.scope,
          turn: openTurn ?? turn,
          seq: e.seq,
        };
        const midTurn = openTurn !== null || input.interrupt;
        if (midTurn && goal)
          spans.push({
            key: `steer:${e.payload.directiveId}`,
            signal: "steer",
            directive: goal,
            corrections: [correction],
            settledSeq: e.seq,
          });
        if (input.mode === "steer" && input.scope === GOAL_SCOPE) {
          const first = goal === null;
          goal = input.text;
          // A new goal between turns starts over; one set mid-turn corrected the goal before it.
          if (first || !midTurn) sinceGoal = [];
          else sinceGoal.push(correction);
        } else sinceGoal.push(correction);
        break;
      }
      case "approval.requested":
        goalAtApproval.set(e.payload.approvalId, goal ?? "");
        break;
      case "approval.voted":
        voteSeq.set(`${e.payload.approvalId}:${e.actor}`, e.seq);
        lastVote.set(e.payload.approvalId, e.seq);
        break;
      case "plan.rated":
      case "plan.decided": {
        const planId = e.payload.planId;
        lastPlanWord.set(planId, e.seq);
        const plan = state.plans[planId];
        if (!plan || !human(e.actor)) break;
        const bad =
          e.kind === "plan.decided" ? e.payload.status !== "approved" : e.payload.rating < planBar;
        if (!bad) break;
        const list = planBad.get(plan.goal) ?? [];
        list.push({
          kind: e.kind === "plan.decided" ? "plan.revised" : "plan.rated",
          by: e.actor,
          byName: nameOf(e.actor),
          text: e.payload.note ?? "",
          about:
            e.kind === "plan.decided"
              ? e.payload.status === "rejected"
                ? "rejected the plan"
                : "sent the plan back"
              : `rated the plan ${e.payload.rating}`,
          turn: plan.turn,
          seq: e.seq,
          planId,
        });
        planBad.set(plan.goal, list);
        break;
      }
      default:
        break;
    }
  }

  // A plan sent back or rated under the bar, and a plan for the same goal approved afterwards.
  for (const [planGoal, bad] of planBad) {
    const first = bad[0];
    if (!first) continue;
    const approved = Object.values(state.plans)
      .filter((p) => p.goal === planGoal && (p.status === "approved" || p.status === "done"))
      .sort((a, b) => b.proposedSeq - a.proposedSeq)[0];
    if (!approved) continue;
    const settledSeq = lastPlanWord.get(approved.id) ?? approved.proposedSeq;
    if (settledSeq <= first.seq) continue;
    spans.push({
      key: `plan:${first.planId}`,
      signal: "plan",
      directive: planGoal,
      corrections: bad.filter((c) => c.seq < settledSeq).map(({ planId: _planId, ...c }) => c),
      settledSeq,
    });
  }

  // A step or gate denied or rated under its bar, and the same call granted afterwards.
  const approvals = Object.values(state.approvals).sort((a, b) => a.requestedSeq - b.requestedSeq);
  for (const a of approvals) {
    const rule = ruleFor(state.policy.approvals, a.call.risk);
    const bar = isRatingsRule(rule) ? rule.ratings.average : null;
    const bad = Object.entries(a.ballots).filter(
      ([, b]) => b.vote === "deny" || (bar !== null && b.rating !== null && b.rating < bar),
    );
    if (bad.length === 0) continue;
    const sig = callSignature(a.call);
    const granted = approvals.find(
      (g) =>
        g.status === "granted" &&
        callSignature(g.call) === sig &&
        (g.id === a.id || g.requestedSeq > a.requestedSeq),
    );
    if (!granted) continue;
    const what = describeCall(a.call).what;
    spans.push({
      key: `step:${a.id}`,
      signal: "step",
      directive: goalAtApproval.get(a.id) || goal || "",
      corrections: bad.map(([actor, b]) => ({
        kind: b.vote === "deny" ? ("step.denied" as const) : ("step.rated" as const),
        by: actor,
        byName: nameOf(actor),
        text: b.note,
        about: b.vote === "deny" ? `denied ${what}` : `rated ${what} ${b.rating}`,
        turn: a.turn,
        seq: voteSeq.get(`${a.id}:${actor}`) ?? a.requestedSeq,
      })),
      settledSeq: lastVote.get(granted.id) ?? granted.requestedSeq,
    });
  }
  return spans.filter((s) => s.directive.trim().length > 0);
}

/** Whether the session is at rest: no turn in flight, nothing waiting on a vote or a rating. */
export function atRest(state: SessionState): boolean {
  if (state.currentTurn) return false;
  if (planWaiting(state)) return false;
  return !Object.values(state.approvals).some((a) => a.status === "pending");
}

/** The last turn ended done with the goal called complete, and nothing in it was denied. */
function endedWell(state: SessionState): { seq: number; turn: number; summary: string } | null {
  const last = state.turns[state.turns.length - 1];
  if (!last || last.endedSeq === null) return null;
  if (last.reason !== "done" || !last.summary.startsWith("DONE")) return null;
  const denied = Object.values(state.approvals).some(
    (a) => a.status === "denied" && a.turn === last.turn,
  );
  return denied ? null : { seq: last.endedSeq, turn: last.turn, summary: last.summary };
}

/** The spans a skill can be drafted from now: the session is at rest and the correction ended well. */
export function readySpans(events: readonly SessionEvent[], state: SessionState): CaptureSpan[] {
  if (!atRest(state)) return [];
  const last = state.turns[state.turns.length - 1];
  if (!last) return [];
  const well = endedWell(state);
  return findSpans(events, state).filter((s) =>
    s.signal === "asked"
      ? last.reason !== "error" && last.reason !== "cancelled"
      : well !== null && well.seq > s.settledSeq,
  );
}

// ---- the draft ------------------------------------------------------------------------------

/** What a draft is written from: the directive, the corrections, and what finally passed. */
export interface DraftMaterial {
  directive: string;
  corrections: SkillCorrection[];
  /** The steps of the plan that was approved, when the session planned first. */
  plan: string[];
  /** How the last turn ended, in the agent's words. */
  summary: string;
  /** The files in the workspace at the end. */
  files: string[];
  sessionTitle: string;
}

const MAX_CORRECTIONS = 12;

/** What passed, read from the state at rest. */
export function materialOf(
  state: SessionState,
  directive: string,
  corrections: SkillCorrection[],
): DraftMaterial {
  const plan = Object.values(state.plans)
    .filter((p) => p.goal === directive && (p.status === "approved" || p.status === "done"))
    .sort((a, b) => b.proposedSeq - a.proposedSeq)[0];
  const last = state.turns[state.turns.length - 1];
  const seen = new Set<string>();
  return {
    directive,
    corrections: corrections
      .sort((a, b) => a.seq - b.seq)
      .filter((c) => {
        const k = `${c.kind}:${c.by}:${c.seq}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, MAX_CORRECTIONS),
    plan: (plan?.steps ?? []).slice(0, 12).map((s) => oneLine(s.title, 200)),
    summary: oneLine((last?.summary ?? "").replace(/^DONE\b:?\s*/, ""), 600),
    files: Object.keys(state.workspace).sort().slice(0, 30),
    sessionTitle: state.title,
  };
}

/** A correction as one sentence: who, what they did, and what they said. */
export function correctionLine(c: SkillCorrection): string {
  const who = c.byName || c.by;
  const said = c.text.trim() ? `: “${oneLine(c.text, 400)}”` : ".";
  switch (c.kind) {
    case "plan.revised":
    case "plan.rated":
    case "step.denied":
    case "step.rated":
      return `${who} ${c.about || "corrected it"}${said}`;
    case "steered":
      return `${who} steered mid-turn${said}`;
    case "asked":
      return `${who} asked for this to be kept as a skill.`;
  }
}

/**
 * The draft without a model: the same pieces, laid out. What people told the agent becomes
 * the steps (their own words), then the plan that passed, what was corrected, and how it ended.
 */
export function assembleDraft(m: DraftMaterial): {
  name: string;
  description: string;
  body: string;
} {
  const words = skillWords(m.directive).slice(0, 4);
  const name =
    cleanSkillName(words.join("-")) || cleanSkillName(m.sessionTitle) || "session-recipe";
  const title = name.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
  const told = [
    ...new Set(
      m.corrections
        .filter((c) => c.kind !== "asked" && c.text.trim())
        .map((c) => oneLine(c.text, 400)),
    ),
  ];
  const steps = told.length
    ? told
    : m.plan.length
      ? m.plan
      : [`Work the way the session this was drawn from did: ${m.summary || "see its log"}`];
  const lines = [
    `# ${title}`,
    "",
    "## When to use",
    `A task like: ${oneLine(m.directive, 600)}`,
    "",
    "## Do this",
    ...steps.map((s, i) => `${i + 1}. ${s}`),
  ];
  if (told.length && m.plan.length)
    lines.push("", "## The plan that passed", ...m.plan.map((s, i) => `${i + 1}. ${s}`));
  lines.push(
    "",
    "## What the team corrected",
    ...m.corrections.map((c) => `- ${correctionLine(c)}`),
  );
  if (m.summary) lines.push("", "## How it ended", m.summary);
  return {
    name,
    description: `Use this for a task like “${oneLine(m.directive, 180)}”. It keeps what the team corrected in the session it was drawn from, and what passed.`,
    body: `${lines.join("\n")}\n`,
  };
}

/** The system prompt the workspace's model drafts a skill under. */
export const SKILL_DRAFT_SYSTEM = `You write one reusable skill for a team's agents from one working session.
A skill is a saved recipe for a kind of task: future agents are told its name and description, and load its body when it applies.
You are given the directive the session worked on, what people corrected along the way, and what finally passed.
Answer with exactly one SKILL.md and nothing else: YAML front matter between two --- lines with
  name: lowercase letters, digits and hyphens, at most 64 characters
  description: one paragraph that says when to use the skill
then a Markdown body of instructions, at most 400 words, written to the agent that will follow it.
Write only what the session supports. Turn each correction into an instruction. Name no person. Include no secret, key or token.`;

/** The bounded question the workspace's model is asked. */
export function draftPrompt(m: DraftMaterial): string {
  return [
    "DIRECTIVE",
    oneLine(m.directive, 2000),
    "",
    "WHAT PEOPLE CORRECTED (oldest first)",
    ...(m.corrections.length
      ? m.corrections.map((c) => {
          const about =
            c.kind === "steered"
              ? "steered mid-turn"
              : c.kind === "asked"
                ? "asked for a skill"
                : c.about;
          return `- ${about}${c.text.trim() ? `: ${oneLine(c.text, 600)}` : ""}`;
        })
      : ["- nothing was said"]),
    "",
    "THE PLAN THAT PASSED",
    ...(m.plan.length
      ? m.plan.map((s, i) => `${i + 1}. ${s}`)
      : ["(the session did not plan first)"]),
    "",
    "HOW IT ENDED",
    m.summary || "(no summary)",
    "",
    `FILES AT THE END: ${m.files.length ? m.files.join(", ") : "(none)"}`,
  ].join("\n");
}

/** The request a draft is asked with: the system prompt above, the bounded question, no tools. */
export function draftRequest(m: DraftMaterial): ModelRequest {
  return {
    title: "Skill draft",
    intent: {
      goal: null,
      steers: {},
      constraints: [],
      control: "running",
      interrupt: false,
      contendedScopes: [],
    },
    intentText: draftPrompt(m),
    planFirst: false,
    plan: null,
    needsPlan: false,
    history: [],
    files: [],
    transcript: [],
    tools: [],
    turn: 0,
    newDirectives: [],
    system: SKILL_DRAFT_SYSTEM,
  };
}

/** A model's answer as a draft, or null when it is not a SKILL.md with a name, a description and a body. */
export function parseDraft(
  answer: string,
): { name: string; description: string; body: string } | null {
  const fenced = answer.trim().match(/^```[a-z]*\n([\s\S]*?)\n```\s*$/);
  const at = (fenced?.[1] ?? answer).indexOf("---");
  if (at < 0) return null;
  try {
    const parsed = parseSkillMarkdown((fenced?.[1] ?? answer).slice(at));
    return parsed.body ? parsed : null;
  } catch {
    return null;
  }
}

// ---- learning from a good prompt -----------------------------------------------------------

/** A prompt that worked first time: offered to its session as "Save this prompt". */
export interface PromptOffer {
  directive: string;
  directiveId: string;
  by: string;
  byName: string;
  turn: number;
  /** The average of the ratings it was approved with. */
  rating: number;
}

/**
 * The session's goal, when it was approved at the first attempt with a high rating and
 * nobody corrected anything: one plan for it, approved, and every gate granted, with the
 * ratings given averaging `HIGH_RATING` or more; no other steer, no deny, no plan sent back;
 * and the work done. Null otherwise.
 */
export function promptOffer(
  events: readonly SessionEvent[],
  state: SessionState,
): PromptOffer | null {
  if (!atRest(state)) return null;
  const well = endedWell(state);
  const goalText = state.intent.goal?.text ?? null;
  if (!well || !goalText) return null;
  const record = Object.values(state.directives)
    .filter((d) => d.input.mode === "steer" && d.input.scope === GOAL_SCOPE)
    .filter((d) => d.input.text === goalText && !d.input.ref && d.origin === "session")
    .sort((a, b) => b.seq - a.seq)[0];
  if (!record || state.participants[record.author]?.actor.kind !== "human") return null;
  if (ASK_PATTERN.test(goalText)) return null;
  // No correction: nothing else was said to the agent after the prompt, mid-turn or between turns.
  const corrected = events.some(
    (e) =>
      e.seq > record.seq &&
      e.kind === "directive.submitted" &&
      state.participants[e.actor]?.actor.kind === "human" &&
      (e.payload.input.mode === "steer" || e.payload.input.mode === "constrain"),
  );
  if (corrected) return null;
  if (findSpans(events, state).some((s) => s.signal !== "asked")) return null;
  const ratings: number[] = [];
  const plans = Object.values(state.plans).filter((p) => p.goal === goalText);
  if (plans.length > 1) return null;
  const plan = plans[0];
  if (plan) {
    if (plan.status !== "approved" && plan.status !== "done") return null;
    ratings.push(...Object.values(plan.ratings).map((r) => r.rating));
  }
  for (const a of Object.values(state.approvals)) {
    if (a.requestedSeq < record.seq) continue;
    if (a.status !== "granted") return null;
    for (const b of Object.values(a.ballots)) {
      if (b.vote === "deny") return null;
      if (b.rating !== null) ratings.push(b.rating);
    }
  }
  if (ratings.length === 0) return null;
  const average = ratings.reduce((n, r) => n + r, 0) / ratings.length;
  if (average < HIGH_RATING || (plan && ratingSummary(plan).average < HIGH_RATING)) return null;
  return {
    directive: goalText,
    directiveId: record.id,
    by: record.author,
    byName: state.participants[record.author]?.actor.name ?? record.author,
    turn: well.turn,
    rating: Math.round(average * 10) / 10,
  };
}

// ---- the watcher ----------------------------------------------------------------------------

/** A session as the watcher is handed it: bound to its workspace by the server. */
export interface WatchedSession {
  orgId: string;
  projectId: string;
  sessionId: string;
  session: Session;
}

export interface SkillWatcherDeps {
  registry: SkillRegistry;
  /**
   * The workspace's own model when the workspace runs on its own key, else null: a draft is
   * written by a model only on the workspace's key, and assembled from the log otherwise.
   */
  modelFor: (orgId: string, from?: WatchedSession) => Model | null;
  /** A draft was saved: raise it to the project's leads, once. */
  onDrafted?: ((w: WatchedSession, skill: Skill) => void) | undefined;
  /** Read the shared documents again before the library is written; absent on a store one process owns. */
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
  /** How long after the last word the session is looked at; the runner starts its next turn sooner. */
  delayMs?: number | undefined;
}

export class SkillWatcher {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly drafting = new Map<string, number>();
  private closed = false;

  constructor(private readonly deps: SkillWatcherDeps) {}

  /** A turn ended, or a person said something: look at the session once it has come to rest. */
  onSessionEvent(w: WatchedSession, e: SessionEvent): void {
    if (this.closed) return;
    if (
      e.kind !== "agent.turn.ended" &&
      e.kind !== "note.posted" &&
      e.kind !== "directive.submitted"
    )
      return;
    const key = `${w.sessionId}\n${e.branch}`;
    const waiting = this.timers.get(key);
    if (waiting) clearTimeout(waiting);
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.check(w, e.branch).catch((err: unknown) =>
          this.deps.log?.(
            `skills: capture failed for ${w.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }, this.deps.delayMs ?? 60),
    );
  }

  /** Whether a draft is being written for a session right now (a model is being asked). */
  isDrafting(sessionId: string): boolean {
    return (this.drafting.get(sessionId) ?? 0) > 0;
  }

  /**
   * Draft what the session has ready: one skill per directive, from every span of it that
   * ended well and was not looked at before. Returns the skills made.
   */
  async check(w: WatchedSession, branch: string): Promise<Skill[]> {
    if (this.closed || !w.session.log.hasBranch(branch)) return [];
    const { registry } = this.deps;
    const state = w.session.state(branch);
    const ready = readySpans(w.session.events(branch), state).filter(
      (s) => !registry.seenSpan(w.orgId, `${w.sessionId}:${s.key}`),
    );
    if (ready.length === 0) return [];
    const byDirective = new Map<string, CaptureSpan[]>();
    for (const s of ready)
      byDirective.set(s.directive, [...(byDirective.get(s.directive) ?? []), s]);
    const made: Skill[] = [];
    for (const [directive, spans] of byDirective) {
      const keys = spans.map((s) => `${w.sessionId}:${s.key}`);
      // Looked at from here on, whatever comes of it: a slow draft is not started twice.
      registry.markSpans(w.orgId, keys);
      const covering = registry.covering(w.orgId, w.projectId, directive);
      if (covering) {
        this.deps.log?.(
          `skills: nothing drafted from ${w.sessionId}: ${covering.name} already covers it`,
        );
        continue;
      }
      const material = materialOf(
        state,
        directive,
        spans.flatMap((s) => s.corrections),
      );
      let draft: { name: string; description: string; body: string } | null = null;
      let model = "";
      let tokens = 0;
      const writer = this.deps.modelFor(w.orgId, w);
      if (writer) {
        this.drafting.set(w.sessionId, (this.drafting.get(w.sessionId) ?? 0) + 1);
        try {
          const res = await writer.complete(draftRequest(material));
          draft = parseDraft(res.text);
          if (draft) {
            model = writer.name;
            tokens = usageTotal(res.usage);
          } else
            this.deps.log?.(
              `skills: the model's draft for ${w.sessionId} was not a SKILL.md; assembled instead`,
            );
        } catch (err) {
          this.deps.log?.(
            `skills: the model did not draft for ${w.sessionId} (${err instanceof Error ? err.message : String(err)}); assembled instead`,
          );
        } finally {
          this.drafting.set(w.sessionId, Math.max(0, (this.drafting.get(w.sessionId) ?? 1) - 1));
        }
        if (this.closed) return made;
      }
      const written = draft ?? assembleDraft(material);
      await this.deps.fresh?.();
      const last = state.turns[state.turns.length - 1];
      let skill = registry.create(
        w.orgId,
        {
          ...written,
          kind: "recipe",
          projectId: null,
          origin: {
            kind: "session",
            projectId: w.projectId,
            sessionId: w.sessionId,
            sessionTitle: state.title,
            branch,
            turn: last?.turn ?? null,
            directive,
            corrections: material.corrections,
            draftedBy: draft ? "model" : "assembled",
            model,
            tokens,
            spans: keys,
          },
        },
        { id: "capture", name: "" },
        "proposed",
      );
      // The workspace chose to keep drafts without the click.
      if (registry.autoKeep(w.orgId))
        skill = registry.keep(w.orgId, skill.id, { id: "auto", name: "" });
      made.push(skill);
      this.deps.log?.(
        `skills: drafted ${skill.name} from ${w.sessionId} (${spans.map((s) => s.signal).join(", ")}; ${draft ? "model" : "assembled"})`,
      );
      this.deps.onDrafted?.(w, skill);
    }
    return made;
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
