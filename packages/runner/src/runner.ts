/**
 * The runner drives one agent on one branch. It reads the composed intent at each turn
 * boundary, yields between tool calls so humans can pause, cancel, redirect or withhold
 * approval, and records everything in the log. If the process dies mid-turn, a new runner
 * resumes from the log: the transcript of the current turn is the state.
 *
 * Plan first: when the policy asks for a plan, the runner tells the model to propose one,
 * ends the turn once it is proposed, and starts again when the team's ratings (or an owner)
 * approve it. While the plan is approved, steps are started and completed as the model moves
 * through them, and every call above `read` is refused until then.
 */
import {
  activePlan,
  expiredSentence,
  gateForCall,
  guardedRisk,
  planForGoal,
  planNeeded,
  planWaiting,
  renderIntent,
  type Session,
  type SessionState,
  totalTokens,
} from "@henosis/kernel";
import type { Actor, ConnectorRef, GuardNote, ToolCall, ToolResult } from "@henosis/protocol";
import { type ConnectorAccess, connectorsContext, sourcedSummary } from "./connectors.js";
import { DESK_TOOLS, type DeskAccess } from "./desk.js";
import { EgressRefused, hostsReachedBefore, type Net } from "./egress.js";
import { type Firewall, rulesVerdict, screenAction } from "./guard.js";
import type { Model, ModelRequest, PlanView, TranscriptEntry } from "./model.js";
import {
  isProviderCode,
  PROVIDER_CODE_NO_OUTPUT,
  providerCodeBrief,
  providerCodeToolResult,
} from "./providerCode.js";
import { SKILL_READ_TOOL } from "./skills.js";
import type { MemoryAccess, SkillAccess, ToolImpl, ToolRegistry, WorkspaceGuard } from "./tools.js";

export interface RunnerOptions {
  maxStepsPerTurn?: number;
  /** How long to wait for an approval before ending the turn as blocked. Default: forever. */
  approvalTimeoutMs?: number;
  /** Called after each tool execution; useful for tests and the server to interleave actions. */
  onStep?: (state: SessionState) => void | Promise<void>;
  log?: (line: string) => void;
  /** Fleet hook: claims, blocked writes and status reports to the project. */
  guard?: WorkspaceGuard | undefined;
  /** Organisation memory hook: attributed writes and scoped context. */
  memory?: MemoryAccess | undefined;
  /**
   * The workspace firewall and its guard setting (egress.ts, guard.ts). Without one nothing
   * outside the session is reachable; the guard's rules run either way.
   */
  firewall?: Firewall | undefined;
  /** Team skills hook: what is listed to the model each turn, and the body it may load. */
  skills?: SkillAccess | undefined;
  /**
   * Connectors hook (connectors.ts): which of the team's tools this session may use for who
   * is present, and what of their earlier results the model may read.
   */
  connectors?: ConnectorAccess | undefined;
  /** The desk's hook: `knowledge.search` and `person.ask` are offered only with one. */
  desk?: DeskAccess | undefined;
}

export type TurnOutcome =
  | "done"
  | "interrupted"
  | "paused"
  | "cancelled"
  | "blocked"
  | "error"
  | "idle";

type YieldReason = Exclude<TurnOutcome, "done" | "error" | "idle">;
interface YieldPoint {
  reason: YieldReason;
  summary: string;
}

/** A call in a few words for the guard's screen: its name, where it goes, how much it carries. */
function describeAction(call: ToolCall): string {
  const a = call.args;
  const size = (v: unknown) => (typeof v === "string" ? `${v.length} characters` : "no body");
  if (call.name === "web.send")
    return `${a.method === "PUT" ? "PUT" : "POST"} to ${String(a.url ?? "").slice(0, 300)} with a body of ${size(a.body)}`;
  if (call.name === "web.fetch") return `GET ${String(a.url ?? "").slice(0, 300)}`;
  return `${call.name} ${JSON.stringify(a).slice(0, 300)}`;
}

/** The turn summary while a proposed plan waits for the team. */
export const PLAN_WAITING_SUMMARY = "plan proposed: waiting for ratings";

const PLAN_TOOLS = new Set(["plan.propose", "plan.step"]);

/**
 * What a turn says in its session when it is picked up after the process that ran it stopped
 * (it crashed, or another server took over). Calls that had begun and left no result are
 * named: they are run again, and what they do outside the session may happen twice.
 */
export function resumeNote(
  pending: readonly ToolCall[],
  begun: ReadonlySet<string>,
  waiting: ReadonlySet<string> = new Set(),
): string {
  const head = "The server stopped while this turn was running. The turn carries on from the log.";
  if (pending.length === 0)
    return `${head} No tool call was in progress; the model is asked again for the step it was on.`;
  const names = (ids: ReadonlySet<string>) =>
    pending.filter((c) => ids.has(c.id)).map((c) => c.name);
  const twice = names(begun);
  const held = names(waiting);
  const fresh = pending.length - twice.length - held.length;
  const parts: string[] = [];
  if (twice.length)
    parts.push(
      `${twice.join(", ")} had begun and left no result, and ${twice.length === 1 ? "is" : "are"} run again now: what ${twice.length === 1 ? "it does" : "they do"} outside this session may happen twice. A call that needs approval is asked for again first.`,
    );
  if (held.length)
    parts.push(`${held.join(", ")} still ${held.length === 1 ? "waits" : "wait"} for approval.`);
  if (fresh > 0)
    parts.push(
      `${fresh === 1 ? "1 tool call" : `${fresh} tool calls`} had been decided and not begun, and ${fresh === 1 ? "is" : "are"} run now, once.`,
    );
  return `${head} ${parts.join(" ")}`;
}

export class Runner {
  private driving = false;
  private pending = false;
  private stopped = false;
  private readonly maxSteps: number;

  constructor(
    readonly session: Session,
    readonly branch: string,
    readonly agent: Actor,
    readonly model: Model,
    readonly tools: ToolRegistry,
    readonly opts: RunnerOptions = {},
  ) {
    this.maxSteps = opts.maxStepsPerTurn ?? 8;
    if (!session.state(branch).participants[agent.id]) session.join(branch, agent, "contributor");
  }

  private state(): SessionState {
    return this.session.state(this.branch);
  }

  /** Is there a reason to start a turn right now? */
  shouldTurn(s: SessionState = this.state()): boolean {
    if (s.status !== "idle") return false;
    if (!s.intent.goal) return false;
    if (s.turn >= s.policy.maxTurns) return false;
    const fresh = Object.values(s.directives).some(
      (d) =>
        d.epoch === s.epoch &&
        (d.status === "active" || d.status === "contended") &&
        d.input.mode !== "pause",
    );
    const last = s.turns[s.turns.length - 1];
    const finished = last?.reason === "done" && last.summary.startsWith("DONE");
    // A turn that ended in an error (the model could not be called: a refused key, a spend
    // limit) is not tried again by itself, whatever the plan still holds: it waits for a person.
    if (last?.reason === "error" && !fresh) return false;
    // A turn that ended blocked waits for the thing it is blocked on: a word from a person
    // (a fresh directive, which is also how an answer arrives), the plan's rating or decision,
    // or the file another session held. Until one of those changes, no model call is made.
    const woken = last?.reason === "blocked" ? this.unblocked(s) : null;
    if (last?.reason === "blocked" && !fresh && !woken) return false;
    if (s.policy.planFirst) {
      const plan = planForGoal(s);
      // The team is rating: nothing to do until they decide.
      if (plan?.status === "proposed") return false;
      // Asked to revise: propose again. Approved: carry on with the steps.
      if (plan?.status === "revise") return true;
      if (plan?.status === "approved" && !finished) return true;
    }
    const continuing = last
      ? last.reason === "interrupted" || (last.reason === "done" && !finished)
      : true;
    // A file that was let go is the one thing that wakes a blocked turn without a plan to follow.
    return fresh || continuing || woken === "released";
  }

  /**
   * What changed since the last turn ended blocked, if anything it was waiting on did:
   * `released` when every write it was refused is no longer held by another session,
   * `decided` when the plan was rated or decided after the turn ended. Null: keep waiting.
   */
  private unblocked(s: SessionState): "released" | "decided" | null {
    const last = s.turns[s.turns.length - 1];
    if (!last || last.endedSeq === null) return null;
    const refused = s.blockedWrites.filter(
      (b) => b.seq > last.startedSeq && b.seq <= (last.endedSeq as number),
    );
    const holds = this.opts.guard?.holds;
    if (refused.length > 0 && holds && refused.every((b) => !holds(b.claimId))) return "released";
    const events = this.session.events(this.branch);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (!e || e.seq <= last.endedSeq) break;
      if (e.kind === "plan.rated" || e.kind === "plan.decided") return "decided";
    }
    return null;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Whether a drive is under way (a turn running, or waiting on an approval inside one). */
  get busy(): boolean {
    return this.driving;
  }

  /** Run turns until there is nothing to do. Safe to call concurrently; extra calls coalesce. */
  async drive(): Promise<void> {
    if (this.driving) {
      this.pending = true;
      return;
    }
    this.driving = true;
    try {
      do {
        this.pending = false;
        // A turn left open by a crashed runner is resumed first.
        if (!this.stopped && this.state().currentTurn) await this.runTurn();
        while (!this.stopped && this.shouldTurn()) {
          await this.runTurn();
        }
      } while (this.pending && !this.stopped);
    } finally {
      this.driving = false;
    }
  }

  /** Execute one turn, or resume the turn in progress after a crash. */
  async runTurn(): Promise<TurnOutcome> {
    const { session, branch, agent } = this;
    let s = this.state();
    // A turn that is open before this runner began one was left by a process that stopped.
    const resuming = s.currentTurn !== null;
    if (!s.currentTurn) {
      session.turnStarted(branch, agent.id);
      s = this.state();
    }
    const turn = s.turn;
    const log = this.opts.log ?? (() => {});
    log(`turn ${turn} started on ${branch}`);
    let lastText = "";
    try {
      // An approved plan always has a step running while the agent works.
      this.autoStartStep();
      // Resume: finish tool calls the model already decided on but the dead runner never ran.
      const open = resuming ? s.currentTurn : null;
      if (open) {
        const done = new Set(open.toolResults.map((r) => r.callId));
        // Code the provider ran is never run here: a call of it that has no result yet goes
        // back to the provider with the next request, which hands the result over.
        const pending = open.toolCalls.filter((c) => !done.has(c.id) && !isProviderCode(c));
        // The log says what happened, in the session, before anything is run again.
        const waiting = new Set(
          Object.values(s.approvals)
            .filter((a) => a.status === "pending")
            .map((a) => a.call.id),
        );
        session.note(
          branch,
          agent.id,
          resumeNote(pending, this.begun(open.startedSeq, done, waiting), waiting),
        );
        if (pending.length) {
          log(`resuming turn ${turn}: ${pending.length} pending tool calls`);
          const yielded = await this.executeCalls(pending);
          if (yielded)
            return this.end(yielded.reason, `yielded while resuming: ${yielded.summary}`);
        }
      }
      for (let step = 0; step < this.maxSteps; step++) {
        const yielded = this.checkYield();
        if (yielded) return this.end(yielded.reason, yielded.summary);

        const { req, sources } = this.buildRequest();
        const res = await this.model.complete(req);
        // Code at the provider (providerCode.ts): what the provider ran during the call is
        // recorded as calls of this turn, with the output it handed back; none of it is run here.
        const ran = req.providerCode ? (res.executions ?? []) : [];
        if (req.providerCode) this.recordLate(res.lateResults ?? []);
        session.modelCompleted(
          branch,
          agent.id,
          res.text,
          [...ran.map((x) => x.call), ...res.toolCalls],
          this.model.name,
          res.usage,
          this.model.provider,
          // The personal connectors whose results this call could read: its words are theirs.
          sources,
        );
        for (const x of ran) {
          session.toolRequested(branch, agent.id, x.call);
          if (x.result)
            session.toolCompleted(
              branch,
              agent.id,
              providerCodeToolResult(x.call.id, this.model.provider, x.result),
            );
        }
        if (res.toolCalls.length === 0) {
          // Stopped on a refusal: the turn is blocked until a person says how to go on.
          if (res.stopped) return this.end("blocked", res.text || "stopped");
          // The goal is complete: the step the agent was on completes with it.
          if (res.done) this.completeRunningStep();
          return this.end("done", res.done ? `DONE ${res.text}` : res.text || "(no output)");
        }
        const yieldedMid = await this.executeCalls(res.toolCalls);
        if (yieldedMid) return this.end(yieldedMid.reason, yieldedMid.summary);
        lastText = res.text;
      }
      return this.end("done", `continuing: ${lastText}`);
    } catch (err) {
      return this.end("error", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * The calls of the open turn that had begun and have no result: `agent.tool.requested` is
   * written before a call runs and `agent.tool.completed` after. A call that still waits for
   * its approval has begun nothing.
   */
  private begun(
    startedSeq: number,
    done: ReadonlySet<string>,
    waiting: ReadonlySet<string>,
  ): Set<string> {
    const begun = new Set<string>();
    const events = this.session.events(this.branch);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (!e || e.seq < startedSeq) break;
      const id = e.kind === "agent.tool.requested" ? e.payload.call.id : null;
      if (id && !done.has(id) && !waiting.has(id)) begun.add(id);
    }
    return begun;
  }

  /** Execute calls in order, yielding at safe points. Returns the yield point, if any. */
  private async executeCalls(calls: ToolCall[]): Promise<YieldPoint | null> {
    const { session, branch, agent } = this;
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i] as ToolCall;
      const yielded = this.checkYield();
      if (yielded) {
        // Unexecuted calls get an explicit result so the transcript stays well formed and a
        // resumed runner does not re-run them.
        for (const c of calls.slice(i)) {
          session.toolCompleted(branch, agent.id, {
            callId: c.id,
            ok: false,
            output: `not executed: session ${yielded.reason}`,
          });
        }
        return yielded;
      }
      const result = await this.execute(call);
      session.toolCompleted(branch, agent.id, result);
      await this.opts.onStep?.(this.state());
    }
    return null;
  }

  /** The executions of the open turn the provider has not handed a result for yet. */
  private unanswered(): ToolCall[] {
    const t = this.state().currentTurn;
    if (!t) return [];
    const done = new Set(t.toolResults.map((r) => r.callId));
    return t.toolCalls.filter((c) => isProviderCode(c) && !done.has(c.id));
  }

  /** Results the provider handed back for code an earlier call of this turn began. */
  private recordLate(
    late: readonly { callId: string; ok: boolean; output: string; raw?: string | undefined }[],
  ): void {
    if (late.length === 0) return;
    const waiting = new Set(this.unanswered().map((c) => c.id));
    for (const r of late) {
      // A result for a call this turn does not hold open belongs to nothing here.
      if (!waiting.delete(r.callId)) continue;
      this.session.toolCompleted(
        this.branch,
        this.agent.id,
        providerCodeToolResult(r.callId, this.model.provider, r),
      );
    }
  }

  private end(reason: TurnOutcome, summary: string): TurnOutcome {
    if (reason === "idle") return reason;
    // Code whose output the provider never handed back says so: the turn is over.
    for (const c of this.unanswered())
      this.session.toolCompleted(this.branch, this.agent.id, {
        callId: c.id,
        ok: false,
        output: PROVIDER_CODE_NO_OUTPUT,
      });
    // A summary travels (the next turn, the board, a notification): one whose turn could read a
    // personal connector names the connector and leaves the words in the session.
    const sources = this.state().currentTurn?.sources ?? [];
    const said = reason === "error" ? summary : sourcedSummary(summary, sources);
    this.session.turnEnded(this.branch, this.agent.id, reason, said);
    this.opts.log?.(`turn ended: ${reason} (${said})`);
    this.opts.guard?.reportStatus();
    return reason;
  }

  /** Why the runner must stop at this safe point, if anything. */
  private checkYield(): YieldPoint | null {
    const s = this.state();
    const at = (reason: YieldReason): YieldPoint => ({ reason, summary: `yielded: ${reason}` });
    if (s.intent.control === "cancelled") return at("cancelled");
    if (s.intent.control === "paused") return at("paused");
    if (s.intent.interrupt) return at("interrupted");
    if (s.intent.contendedScopes.includes("goal") || s.openConflicts.length > 0)
      return at("blocked");
    if (planWaiting(s)) return { reason: "blocked", summary: PLAN_WAITING_SUMMARY };
    return null;
  }

  /** Plan first: when the plan is approved and no step is running, the first pending step starts. */
  private autoStartStep(): void {
    const s = this.state();
    if (!s.policy.planFirst) return;
    const plan = planForGoal(s);
    if (plan?.status !== "approved") return;
    if (plan.steps.some((st) => st.status === "running")) return;
    const next = plan.steps.find((st) => st.status === "pending");
    if (next) this.session.startStep(this.branch, this.agent.id, plan.id, next.id);
  }

  private completeRunningStep(): void {
    const plan = activePlan(this.state());
    const running = plan?.steps.find((st) => st.status === "running");
    if (plan && running) this.session.completeStep(this.branch, this.agent.id, plan.id, running.id);
  }

  private async execute(call: ToolCall): Promise<ToolResult> {
    const { session, branch, agent } = this;
    const tool = this.tools.get(call.name);
    if (!tool) return { callId: call.id, ok: false, output: `unknown tool ${call.name}` };
    session.toolRequested(branch, agent.id, call);
    // Plan first: nothing above a read runs until the plan is approved.
    const gate = gateForCall(this.state(), call);
    if (!gate.ok) return { callId: call.id, ok: false, output: gate.reason };
    // A connector set aside since the model asked for it: the call fails with the sentence,
    // before anyone is asked to approve it.
    this.opts.connectors?.sync();
    const unavailable = tool.unavailable?.() ?? null;
    if (unavailable) return { callId: call.id, ok: false, output: unavailable };
    // The guard: an outbound write after private or untrusted data was read is held for a
    // person whatever the policy says, and the notice says why.
    const held = await this.guardNote(call, tool);
    let asked = call;
    if (held) {
      const risk = guardedRisk(this.state().policy.approvals, call.risk);
      if (!risk) {
        // The session asks nobody for anything: there is no person to hold the call for.
        const reason = `${held.reason} This session asks nobody for approval, so the guard refused it.`;
        session.recordEgressRefused(branch, agent.id, {
          callId: call.id,
          host: held.destination,
          code: "guard",
          reason,
        });
        return { callId: call.id, ok: false, output: reason };
      }
      asked = { ...call, risk };
    }
    // A turn resumed after a restart comes back to the call it was waiting on: the approval
    // it asked for then is still the one people are voting on, so it is not asked for again.
    const waiting = Object.values(this.state().approvals).find(
      (a) => a.status === "pending" && a.call.id === call.id && a.call.name === call.name,
    );
    const approvalId =
      waiting?.id ?? session.requestApproval(branch, agent.id, asked, held ?? undefined);
    if (approvalId) {
      const verdict = await this.awaitApproval(approvalId);
      if (verdict !== "granted") {
        // Nobody answered in time: the agent is told what expired, that nothing was approved
        // and that asking again starts a new request.
        const expired = this.state().approvals[approvalId]?.expired;
        return {
          callId: call.id,
          ok: false,
          output: expired
            ? `${call.name} was not run. ${expiredSentence("approval", expired.hours)}`
            : `${call.name} ${verdict} by the team`,
        };
      }
    }
    try {
      const out = await tool.run(call.args, {
        session,
        branch,
        agentId: agent.id,
        guard: this.opts.guard,
        memory: this.opts.memory,
        net: this.netFor(call),
        skills: this.opts.skills,
        desk: this.opts.desk,
      });
      const result = typeof out === "string" ? { output: out } : out;
      return {
        callId: call.id,
        ok: true,
        output: result.output,
        ...(result.private?.length ? { private: result.private.slice(0, 20) } : {}),
        ...(result.untrusted?.length ? { untrusted: result.untrusted.slice(0, 20) } : {}),
        ...(result.connector ? { connector: result.connector } : {}),
        ...(result.returned ? { returned: result.returned } : {}),
        ...(result.documents?.length ? { documents: result.documents.slice(0, 8) } : {}),
      };
    } catch (err) {
      return {
        callId: call.id,
        ok: false,
        output: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * The firewall as one tool call sees it: the same gate, with what it reached and what it
   * refused written into the session as it happens.
   */
  private netFor(call: ToolCall): Net | undefined {
    const inner = this.opts.firewall?.net;
    if (!inner) return undefined;
    const { session, branch, agent } = this;
    const reached = (hosts: readonly string[]) => {
      for (const h of hosts) session.recordEgressReached(branch, agent.id, h);
    };
    const failed = (err: unknown): never => {
      reached(hostsReachedBefore(err));
      if (err instanceof EgressRefused)
        session.recordEgressRefused(branch, agent.id, {
          callId: call.id,
          host: err.host,
          code: err.code,
          reason: err.message,
        });
      throw err;
    };
    return {
      request: (req) =>
        inner.request(req).then((res) => {
          reached(res.hosts);
          return res;
        }, failed),
      check: (url, opts) =>
        inner.check(url).then(
          (checked) => {
            reached([checked.host]);
            return checked;
          },
          opts?.quiet
            ? (err: unknown) => {
                throw err;
              }
            : failed,
        ),
    };
  }

  /** Why the guard holds this call for a person, or null when it does not (guard.ts). */
  private async guardNote(call: ToolCall, tool: ToolImpl): Promise<GuardNote | null> {
    let out: ReturnType<NonNullable<ToolImpl["outbound"]>> = null;
    try {
      out = tool.outbound?.(call.args) ?? null;
    } catch {
      out = null;
    }
    if (!out) return null;
    const s = this.state();
    const rules = rulesVerdict(s.taint, out);
    // A read is the guard's business only when the rules read it as a write.
    if (out.kind === "read" && !rules) return null;
    const firewall = this.opts.firewall;
    if (firewall?.guard() !== "model") return rules;
    const asked = Object.values(s.directives)
      .filter((d) => d.status === "active" || d.status === "consumed")
      .map((d) => `${s.participants[d.author]?.actor.name ?? d.author}: ${d.input.text}`)
      .slice(-12);
    const screen = await screenAction(firewall.screenModel(), {
      directives: asked,
      action: describeAction(call),
      destination: out.destination,
      sources: s.taint.private.map((t) => t.label),
      untrusted: s.taint.untrusted.map((t) => t.label),
    });
    if (!screen.ask) return rules;
    if (rules) return { ...rules, screen: screen.reason };
    return { reason: screen.reason, by: "model", sources: [], destination: out.destination };
  }

  private awaitApproval(approvalId: string): Promise<"granted" | "denied" | "timeout"> {
    const current = this.state().approvals[approvalId];
    if (current && current.status !== "pending") return Promise.resolve(current.status);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const off = this.session.onEvent((_e, st) => {
        if (st.branch !== this.branch) return;
        const a = st.approvals[approvalId];
        if (a && a.status !== "pending") {
          off();
          if (timer) clearTimeout(timer);
          resolve(a.status);
        }
      });
      if (this.opts.approvalTimeoutMs) {
        timer = setTimeout(() => {
          off();
          resolve("timeout");
        }, this.opts.approvalTimeoutMs);
      }
    });
  }

  /** Plan first, rendered for the model beneath the intent. */
  private planText(s: SessionState, plan: PlanView | null, needsPlan: boolean): string {
    if (!s.policy.planFirst) return "";
    const lines: string[] = [];
    const spent = totalTokens(s.usage);
    if (s.policy.tokenBudget)
      lines.push(`TOKEN BUDGET: ${spent} of ${s.policy.tokenBudget} tokens used so far.`);
    if (needsPlan) {
      const previous = planForGoal(s);
      lines.push(
        "PLAN FIRST: before any write, exec, external or irreversible tool, call plan.propose with two to six steps {title, detail, estTokens, risk}. The team rates the plan; work starts once it is approved.",
      );
      if (previous?.status === "revise")
        lines.push(`The team asked for a revision${previous.note ? `: ${previous.note}` : "."}`);
      if (previous?.status === "rejected")
        lines.push(
          previous.expired
            ? `Nobody answered the last plan. ${previous.note}`
            : `The team rejected the last plan${previous.note ? `: ${previous.note}` : "."}`,
        );
    } else if (plan?.status === "approved") {
      lines.push(
        "PLAN (approved; follow it, call plan.step {stepId} as you move to the next step):",
      );
      for (const st of plan.steps) lines.push(`  ${st.id} [${st.status}] ${st.title}`);
    } else if (plan?.status === "proposed") {
      lines.push(
        "PLAN: proposed and waiting for the team's ratings; do not act until it is approved.",
      );
    }
    return lines.join("\n");
  }

  private buildRequest(): { req: ModelRequest; sources: ConnectorRef[] } {
    // Who is present decides which connectors may be used and read: brought up to date first.
    const access = this.opts.connectors;
    access?.sync();
    const s = this.state();
    const transcript: TranscriptEntry[] = [];
    /** The personal connectors whose results this request shows the model. */
    const sources: ConnectorRef[] = [];
    const t = s.currentTurn;
    if (t) {
      // Rebuild the in-turn transcript from the log: model calls interleaved with results.
      const byCall = new Map(t.toolResults.map((r) => [r.callId, r]));
      // A personal connector's result is read only while everyone present has that connector;
      // otherwise a note stands in its place and the model never sees the content.
      const closed = (r: ToolResult | undefined): ConnectorRef | null =>
        r?.connector?.owner && !(access?.readable(r.connector) ?? false) ? r.connector : null;
      const shown = (r: ToolResult): ToolResult => {
        const c = r.connector?.owner ? r.connector : null;
        if (!c) return r;
        if (closed(r))
          return {
            callId: r.callId,
            ok: r.ok,
            output:
              access?.withheldNote(c) ??
              `This result came from ${c.label} and is withheld: it is not shared with everyone here.`,
            connector: c,
            withheld: c.label,
          };
        if (!sources.some((x) => x.id === c.id)) sources.push(c);
        return r;
      };
      let i = 0;
      const calls = t.toolCalls;
      // What the model asked for and said after it read a result that is now closed came from
      // that result: its arguments and its words are left out with it.
      const firstClosed = calls.findIndex((c) => closed(byCall.get(c.id)));
      const after = (index: number) => firstClosed >= 0 && index > firstClosed;
      const texts = after(calls.length - 1) ? "" : t.modelText; // last text only; tool calls carry the structure
      // Group calls by the id prefix the model used (one assistant entry per model call).
      while (i < calls.length) {
        const call = calls[i] as ToolCall;
        const group: ToolCall[] = [after(i) ? { ...call, args: {} } : call];
        i++;
        transcript.push({ role: "assistant", text: texts, toolCalls: group });
        const results = group
          .map((c) => byCall.get(c.id))
          .filter((r): r is ToolResult => Boolean(r))
          .map(shown);
        if (results.length) transcript.push({ role: "tool", results });
      }
    }
    const newDirectives = Object.values(s.directives)
      .filter((d) => d.epoch === s.epoch - 1 || d.epoch === s.epoch)
      .filter((d) => d.status === "active")
      .map(
        (d) =>
          `${s.participants[d.author]?.actor.name ?? d.author} [${d.input.mode}/${d.input.scope}]: ${d.input.text}`,
      );
    const record = planForGoal(s);
    const plan: PlanView | null = record
      ? {
          id: record.id,
          goal: record.goal,
          status: record.status,
          steps: record.steps.map((st) => ({ id: st.id, title: st.title, status: st.status })),
        }
      : null;
    const needsPlan = planNeeded(s);
    // Team skills: the active ones in scope, by name and description; the tool that loads a
    // body is offered only while there is one to load.
    const skills = this.opts.skills?.list() ?? [];
    const connectors = access?.listing() ?? [];
    // Code at the provider: when the workspace turned it on and this model's provider has a
    // sandbox. The provider runs the code during the call, so nothing can hold it for the
    // plan: it is not offered until a plan-first session's plan is approved.
    const providerCode =
      this.model.runsCode === true &&
      this.opts.firewall?.providerCode?.() === true &&
      (!s.policy.planFirst || record?.status === "approved");
    const extras = [
      this.planText(s, plan, needsPlan),
      providerCode
        ? providerCodeBrief(this.model.provider, this.tools.get("shell.run") !== undefined)
        : "",
      connectorsContext(connectors),
      this.opts.guard?.context() ?? "",
      this.opts.memory?.context() ?? "",
    ].filter(Boolean);
    const req: ModelRequest = {
      title: s.title,
      intent: s.intent,
      intentText: [renderIntent(s.intent), ...extras].join("\n"),
      planFirst: s.policy.planFirst,
      plan,
      needsPlan,
      history: s.turns.map((x) => `turn ${x.turn}: ${x.summary}`),
      files: Object.keys(s.workspace).sort(),
      transcript,
      tools: this.tools
        .specs()
        .filter((spec) => s.policy.planFirst || !PLAN_TOOLS.has(spec.name))
        .filter((spec) => skills.length > 0 || spec.name !== SKILL_READ_TOOL)
        .filter((spec) => this.opts.desk !== undefined || !DESK_TOOLS.has(spec.name)),
      turn: s.turn,
      newDirectives,
      ...(skills.length > 0 ? { skills } : {}),
      ...(connectors.length > 0 ? { connectors } : {}),
      ...(providerCode ? { providerCode } : {}),
    };
    return { req, sources };
  }
}
