/**
 * Benchmarks from the team's own work (docs/27_benchmarks.md).
 *
 * A benchmark is one kind of task the team does again and again, kept as cases. A case is
 * made from one real session that ended approved: the files the workspace held when the
 * directive was given, the directive with people's names taken out, and what the approved
 * result looked like (the files it wrote, the test command that passed, whether a plan came
 * first, how many steps waited on a person, what it cost). A run gives every case to an agent
 * again, in a session nobody sees, and scores what comes back against what the team approved.
 *
 * This module is the part without a server in it: the shapes, how two directives are judged
 * to be the same workflow, how a case is drawn from a session's log, how a run is scored, and
 * the `benchmarks` document of the store (`{ orgs: { <orgId>: { benchmarks[], runs[] } } }`).
 * Everything belongs to one workspace: every method takes the workspace id and nothing here
 * reads one workspace's cases for another. The document holds no key and no token.
 *
 * The score is a similarity to what the team approved, not a proof that the work is right.
 */
import { randomBytes } from "node:crypto";
import {
  DIFF_MAX_LINES,
  diffOps,
  fold,
  linesOf,
  requiresApproval,
  type Session,
  type SessionState,
  treeHash,
} from "@henosis/kernel";
import {
  addUsage,
  GOAL_SCOPE,
  MAIN_BRANCH,
  type RiskClass,
  type SessionEvent,
  type ToolCall,
  Usage,
  usageTotal,
  ZERO_USAGE,
} from "@henosis/protocol";
import { SKILL_READ_TOOL, skillWords } from "@henosis/runner";
import { z } from "zod";
import { atRest } from "./skillCapture.js";
import type { LiveStore } from "./store/index.js";

export const BENCHMARKS_DOC = "benchmarks";
/** What an export says it is, so a reader of the file knows the shape without the code. */
export const BENCHMARK_FORMAT = "henosis.benchmark/1";

export const MAX_BENCHMARKS_PER_WORKSPACE = 100;
export const MAX_CASES_PER_BENCHMARK = 12;
export const MAX_RUNS_PER_WORKSPACE = 200;
/** How many of a benchmark's latest runs keep the files they wrote (older ones keep their scores). */
export const MAX_RUNS_WITH_FILES = 20;
export const MAX_CASE_FILES = 40;
export const MAX_CASE_FILE_CHARS = 40_000;
export const MAX_RUBRIC_LINES = 8;
export const MAX_RUBRIC_CHARS = 300;
export const MAX_BENCHMARK_NAME = 120;
/** How many approved sessions of one workflow make a benchmark. */
export const DEFAULT_RECURRENCE = 3;
/** Two directives are the same workflow when they share this many words and this much of all their words. */
export const WORKFLOW_SHARED = 2;
export const WORKFLOW_JACCARD = 0.5;
/** A file passes when it is at least this close to the approved one. */
export const PASS_SIMILARITY = 0.6;

// ---- the shapes -----------------------------------------------------------------------------

/** One file of a case or of a run. `content` is null when it is withheld. */
export const BenchmarkFile = z.object({
  path: z.string().min(1),
  content: z.string().nullable(),
  /**
   * Why the content is not here: `private` (written after the session read a personal
   * connector or data the guard marked private) or `large` (past the size a case keeps).
   * A withheld file is checked for being there, not for what it says.
   */
  withheld: z.enum(["private", "large"]).nullable().default(null),
});
export type BenchmarkFile = z.infer<typeof BenchmarkFile>;

/** A line a person wrote that a run must satisfy: "the limiter must keep a burst allowance". */
export const RubricLine = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(MAX_RUBRIC_CHARS),
  by: z.string(),
  byName: z.string().default(""),
  at: z.string(),
});
export type RubricLine = z.infer<typeof RubricLine>;

export const TestCommand = z.object({ command: z.string().min(1), args: z.array(z.string()) });
export type TestCommand = z.infer<typeof TestCommand>;

export const BenchmarkCase = z.object({
  id: z.string().min(1),
  /** `watcher` when the server drew it from recurring work; a person's id when added by hand. */
  addedBy: z.string(),
  addedByName: z.string().default(""),
  addedAt: z.string(),
  /** Where it came from: a point in the source session's log, by reference. */
  source: z.object({
    projectId: z.string(),
    sessionId: z.string(),
    sessionTitle: z.string().default(""),
    branch: z.string().default(MAIN_BRANCH),
    /** The directive's event: the starting state is the workspace just before it. */
    seq: z.number().int().min(0),
    eventId: z.string(),
    /** The tree hash of the starting workspace, as a kernel checkpoint records one. */
    tree: z.string(),
    /** The seq the session rested at when the case was drawn. */
    endSeq: z.number().int().min(0),
    ownerId: z.string().nullable().default(null),
  }),
  /** What the agent is asked: the directive and what stood beside it, names taken out. */
  task: z.object({
    directive: z.string().min(1),
    constraints: z.array(z.string()).default([]),
    steers: z.array(z.object({ scope: z.string(), text: z.string() })).default([]),
    planFirst: z.boolean().default(false),
    /** The risk classes that waited on a person in the source session's policy. */
    waitsOn: z.array(z.string()).default([]),
  }),
  /** The workspace's files when the directive was given, copied here. */
  start: z.object({ files: z.array(BenchmarkFile).default([]) }),
  /** What passed in the source session. */
  expect: z.object({
    /** The files the approved result wrote or changed, as approved. */
    files: z.array(BenchmarkFile).default([]),
    /** The test command that was approved and passed, when there was one. */
    test: TestCommand.nullable().default(null),
    /** A plan was approved before the work. */
    planFirst: z.boolean().default(false),
    /** Steps that waited on a person: approvals asked and plans rated. */
    waited: z.number().int().min(0).default(0),
    tokens: z.number().int().min(0).default(0),
    turns: z.number().int().min(0).default(0),
    /** The team skills the source session read. */
    skills: z.array(z.string()).default([]),
  }),
});
export type BenchmarkCase = z.infer<typeof BenchmarkCase>;

export const Benchmark = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(MAX_BENCHMARK_NAME),
  /** Kept by default; a lead may dismiss it, and a dismissed workflow is not proposed again. */
  status: z.enum(["active", "dismissed"]).default("active"),
  /** `auto`: made by the server from recurring work. `hand`: started by a person. */
  origin: z.enum(["auto", "hand"]).default("hand"),
  /** The words the workflow is recognised by, and the skills its sessions used. */
  words: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
  createdBy: z.string(),
  createdByName: z.string().default(""),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** When it was raised to the leads in the inbox; once. */
  proposedAt: z.string().nullable().default(null),
  dismissedBy: z.string().nullable().default(null),
  dismissedAt: z.string().nullable().default(null),
  cases: z.array(BenchmarkCase).default([]),
  rubric: z.array(RubricLine).default([]),
  /** Sessions a lead took out by hand: the watcher does not bring them back. */
  dropped: z.array(z.string()).default([]),
});
export type Benchmark = z.infer<typeof Benchmark>;

/** What a run is on: a provider and model of the workspace, with the team's skills or without. */
export const RunTarget = z.object({
  /** A connected provider, or null for the workspace's default model. */
  provider: z.string().nullable().default(null),
  /** The model id asked for; empty for the provider's default. */
  model: z.string().default(""),
  skills: z.boolean().default(true),
});
export type RunTarget = z.infer<typeof RunTarget>;

export const TestVerdict = z.enum(["pass", "fail", "not_run", "none"]);
export type TestVerdict = z.infer<typeof TestVerdict>;

export const FileScore = z.object({
  path: z.string(),
  present: z.boolean(),
  /** 0 to 1 against the approved content; null for a withheld file (checked for presence only). */
  similarity: z.number().min(0).max(1).nullable(),
  /** What the run wrote, kept for the compare view; null when not kept. */
  content: z.string().nullable().default(null),
});
export type FileScore = z.infer<typeof FileScore>;

export const RubricVerdict = z.object({
  lineId: z.string(),
  text: z.string(),
  verdict: z.enum(["pass", "fail", "skipped"]),
  reason: z.string().default(""),
});
export type RubricVerdict = z.infer<typeof RubricVerdict>;

/** A call the benchmark policy refused, as the run recorded it. */
export const RefusedCall = z.object({
  tool: z.string(),
  what: z.string().default(""),
  reason: z.string(),
});
export type RefusedCall = z.infer<typeof RefusedCall>;

export const CaseResult = z.object({
  caseId: z.string(),
  status: z.enum(["queued", "running", "done", "cancelled", "error"]).default("queued"),
  /** Every required file there and close enough, tests not failing, rubric lines not failing. */
  passed: z.boolean().nullable().default(null),
  files: z.array(FileScore).default([]),
  /** Paths the run wrote that the approved result did not. */
  extraFiles: z.array(z.string()).default([]),
  /** The mean similarity over the required files, 0 to 1; a missing file counts 0. */
  filesMatched: z.number().min(0).max(1).default(0),
  /** `not_run`: there is a test command but no shell here. `none`: the case has no command. */
  tests: TestVerdict.default("none"),
  testsNote: z.string().default(""),
  rubric: z.array(RubricVerdict).default([]),
  planFirst: z.enum(["followed", "not_followed", "not_asked"]).default("not_asked"),
  /** Steps that would have waited on a person in the team's own session. */
  waited: z.number().int().min(0).default(0),
  refused: z.array(RefusedCall).default([]),
  tokens: z.number().int().min(0).default(0),
  /** What the rubric's one call cost, beside the run's own tokens. */
  judgeTokens: z.number().int().min(0).default(0),
  /** Everything the case spent: the agent's calls and the rubric's one call. */
  usage: Usage.default(ZERO_USAGE),
  /** Model calls made. */
  calls: z.number().int().min(0).default(0),
  turns: z.number().int().min(0).default(0),
  wallMs: z.number().int().min(0).default(0),
  /** How the agent's last turn ended, in a word: done, ceiling, cancelled, error, stopped. */
  ended: z.string().default(""),
  note: z.string().default(""),
});
export type CaseResult = z.infer<typeof CaseResult>;

export const RunSummary = z.object({
  cases: z.number().int().min(0).default(0),
  finished: z.number().int().min(0).default(0),
  passed: z.number().int().min(0).default(0),
  filesMatched: z.number().min(0).max(1).default(0),
  tests: z
    .object({
      pass: z.number().int().default(0),
      fail: z.number().int().default(0),
      notRun: z.number().int().default(0),
      none: z.number().int().default(0),
    })
    .default({}),
  rubric: z
    .object({
      pass: z.number().int().default(0),
      fail: z.number().int().default(0),
      skipped: z.number().int().default(0),
    })
    .default({}),
  tokens: z.number().int().min(0).default(0),
  waited: z.number().int().min(0).default(0),
  refused: z.number().int().min(0).default(0),
  wallMs: z.number().int().min(0).default(0),
});
export type RunSummary = z.infer<typeof RunSummary>;

export const BenchmarkRun = z.object({
  id: z.string().min(1),
  benchmarkId: z.string(),
  /** Runs started together on the same cases share a group: models side by side. */
  group: z.string().default(""),
  startedBy: z.string(),
  startedByName: z.string().default(""),
  startedAt: z.string(),
  finishedAt: z.string().nullable().default(null),
  status: z.enum(["queued", "running", "done", "cancelled", "failed"]).default("queued"),
  target: RunTarget,
  /** The model that answered, as it names itself, and whose API it was (empty for the stand-in). */
  model: z.string().default(""),
  provider: z.string().default(""),
  /** Whether this server could run a test command at all. */
  shell: z.boolean().default(false),
  cases: z.array(CaseResult).default([]),
  summary: RunSummary.default({}),
  note: z.string().default(""),
});
export type BenchmarkRun = z.infer<typeof BenchmarkRun>;

const OrgBenchmarks = z.object({
  benchmarks: z.array(Benchmark).default([]),
  runs: z.array(BenchmarkRun).default([]),
});
type OrgBenchmarks = z.infer<typeof OrgBenchmarks>;
const BenchmarksFile = z.object({ orgs: z.record(OrgBenchmarks).default({}) });
type BenchmarksFile = z.infer<typeof BenchmarksFile>;

export class BenchmarkError extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

const newId = (prefix: string): string => `${prefix}_${randomBytes(6).toString("hex")}`;

const oneLine = (text: string, max: number): string => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// ---- names --------------------------------------------------------------------------------

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A text with people's names taken out: every full name given, every part of one that is three
 * letters or more, `@mentions` of them, and anything shaped like an email address. A name is
 * matched as a whole word, in any case; "Ana's" becomes "a teammate's".
 */
export function stripNames(text: string, names: readonly string[]): string {
  let out = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "an address");
  const parts = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name.length < 2) continue;
    parts.add(name);
    for (const p of name.split(/\s+/)) if (p.length >= 3) parts.add(p);
  }
  // Longest first, so a full name goes before its first name.
  for (const p of [...parts].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`@?(?<![A-Za-z0-9])${escapeRe(p)}(?![A-Za-z0-9])`, "gi");
    out = out.replace(re, "a teammate");
  }
  return out.replace(/\ba teammate(?:,? and a teammate)+\b/g, "teammates");
}

// ---- which sessions are the same workflow --------------------------------------------------

/** The words a directive is recognised by: lower case, no small words, plurals folded, sorted. */
export function workflowWords(directive: string): string[] {
  // A path, a URL or a long number says which instance, not which kind of task.
  const said = directive
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b[\w.-]+\/[\w./-]+\b/g, " ")
    .replace(/\b\d{3,}\b/g, " ");
  return skillWords(said).sort();
}

/** How much two word sets overlap: the words they share, and that as a share of all their words. */
export function wordOverlap(
  a: readonly string[],
  b: readonly string[],
): { shared: number; jaccard: number } {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 || sb.size === 0) return { shared: 0, jaccard: 0 };
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared++;
  return { shared, jaccard: shared / (sa.size + sb.size - shared) };
}

/** What the watcher compares: a directive's words and the skills its session read. */
export interface WorkflowKey {
  words: readonly string[];
  skills: readonly string[];
}

/**
 * Whether two pieces of work are the same workflow: their directives are close (two shared
 * words and half of all their words), or their sessions followed the same team skill.
 */
export function sameWorkflow(a: WorkflowKey, b: WorkflowKey): boolean {
  if (a.skills.some((s) => b.skills.includes(s))) return true;
  const { shared, jaccard } = wordOverlap(a.words, b.words);
  return shared >= WORKFLOW_SHARED && jaccard >= WORKFLOW_JACCARD;
}

/**
 * What a group of sessions is recognised by: the words every one of their directives has (the
 * first one's when they have none in common, as when a skill is what joins them), and the
 * skills any of them followed.
 */
export function workflowCore(items: readonly WorkflowKey[]): { words: string[]; skills: string[] } {
  const first = items[0];
  if (!first) return { words: [], skills: [] };
  const common = first.words.filter((w) => items.every((x) => x.words.includes(w)));
  return {
    words: [...(common.length >= WORKFLOW_SHARED ? common : first.words)],
    skills: [...new Set(items.flatMap((x) => [...x.skills]))].sort(),
  };
}

/**
 * Sessions grouped into workflows, in the order given: each joins the first group it matches
 * by what that group has in common so far (`workflowCore`), else starts one. The same sessions
 * in the same order always give the same groups.
 */
export function groupWorkflows<T extends WorkflowKey>(items: readonly T[]): T[][] {
  const groups: T[][] = [];
  for (const item of items) {
    const home = groups.find((g) => sameWorkflow(workflowCore(g), item));
    if (home) home.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** A workflow's name: the words its directives start with in common, else the first directive. */
export function workflowName(directives: readonly string[]): string {
  const first = directives[0] ?? "";
  if (directives.length === 0) return "Benchmark";
  const split = directives.map((d) => d.trim().split(/\s+/));
  const head: string[] = [];
  for (let i = 0; i < (split[0]?.length ?? 0); i++) {
    const word = split[0]?.[i] ?? "";
    if (!split.every((s) => (s[i] ?? "").toLowerCase() === word.toLowerCase())) break;
    head.push(word);
  }
  // Trailing small words say nothing: "Add a rate limiter for the" ends at "limiter".
  while (head.length > 0 && skillWords(head[head.length - 1] ?? "").length === 0) head.pop();
  const common = head.join(" ").replace(/[\s,.;:]+$/, "");
  const name = skillWords(common).length >= 2 ? common : first;
  return oneLine(name, MAX_BENCHMARK_NAME) || "Benchmark";
}

// ---- a case from a session ---------------------------------------------------------------

/** A finished piece of work in a session's log, as a case would be drawn from it. */
export interface Candidate extends WorkflowKey {
  projectId: string;
  sessionId: string;
  sessionTitle: string;
  ownerId: string | null;
  /** The directive as it was written (names still in). */
  directive: string;
  directiveSeq: number;
  directiveEventId: string;
  endSeq: number;
  constraints: string[];
  steers: { scope: string; text: string }[];
  planFirst: boolean;
  waitsOn: RiskClass[];
  startTree: string;
  start: BenchmarkFile[];
  files: BenchmarkFile[];
  test: TestCommand | null;
  planned: boolean;
  waited: number;
  tokens: number;
  turns: number;
}

/** Why a session is not a case: said to the person who tried to add it. */
export type NotACase = "not_at_rest" | "no_directive" | "not_approved" | "no_files";

export const NOT_A_CASE: Record<NotACase, string> = {
  not_at_rest: "This session is still working or waiting on someone. Add it once it has finished.",
  no_directive: "This session has no directive from a person to make a task from.",
  not_approved:
    "This session did not end approved: its last turn did not finish the work, or a step was denied.",
  no_files: "This session wrote no files, so there is nothing to compare a run with.",
};

const RISKS: readonly RiskClass[] = ["read", "write", "exec", "external", "irreversible"];

/** A file of the store as a case keeps it: its content, or a note of why not. */
function keptFile(path: string, content: string | undefined, isPrivate: boolean): BenchmarkFile {
  if (isPrivate) return { path, content: null, withheld: "private" };
  if (content === undefined || content.length > MAX_CASE_FILE_CHARS)
    return { path, content: null, withheld: "large" };
  return { path, content, withheld: null };
}

/**
 * The finished work of a session's main branch as a case would hold it, or why there is none.
 * `events` is the branch's log as nobody in particular may read it (connectors.ts withholding):
 * what a personal connector returned is not in it. A file the agent wrote after the branch read
 * a personal connector, or anything the guard marked private, is kept by path only.
 */
export function candidateOf(input: {
  projectId: string;
  sessionId: string;
  session: Session;
  /** The main branch's events as nobody in particular may read them; the session's own when absent. */
  events?: readonly SessionEvent[] | undefined;
}): { ok: true; candidate: Candidate } | { ok: false; reason: NotACase } {
  const { session } = input;
  const state = session.state(MAIN_BRANCH);
  const events = input.events ?? session.events(MAIN_BRANCH);
  if (!atRest(state)) return { ok: false, reason: "not_at_rest" };
  const goal = state.intent.goal?.text ?? null;
  const record = goal
    ? Object.values(state.directives)
        .filter((d) => d.input.mode === "steer" && d.input.scope === GOAL_SCOPE)
        .filter((d) => d.input.text === goal && !d.input.ref && d.origin === "session")
        .filter((d) => state.participants[d.author]?.actor.kind === "human")
        .sort((a, b) => b.seq - a.seq)[0]
    : undefined;
  if (!goal || !record) return { ok: false, reason: "no_directive" };
  const at = events.findIndex((e) => e.seq === record.seq);
  const given = events[at];
  if (at < 0 || !given) return { ok: false, reason: "no_directive" };

  // Ended approved: the last turn called the goal done, nothing in it was denied, and where the
  // session planned first the plan for this goal was approved.
  const last = state.turns[state.turns.length - 1];
  const done =
    last !== undefined &&
    last.endedSeq !== null &&
    last.endedSeq > record.seq &&
    last.reason === "done" &&
    last.summary.startsWith("DONE");
  const denied = Object.values(state.approvals).some(
    (a) => a.status === "denied" && a.requestedSeq > record.seq,
  );
  const plans = Object.values(state.plans).filter((p) => p.goal === goal);
  const planned = plans.some((p) => p.status === "approved" || p.status === "done");
  if (!done || denied || (state.policy.planFirst && !planned))
    return { ok: false, reason: "not_approved" };

  const before = fold(events.slice(0, at));
  const read = (hash: string | undefined) =>
    hash === undefined ? undefined : session.store.get(hash);

  // What the branch has read that is private, as the log says it: a result marked private or
  // from a personal connector, or a model call that could read one.
  let tainted = false;
  const privatePaths = new Set<string>();
  /** The paths that were private when the directive was given: the starting files to withhold. */
  let privateAtStart = new Set<string>();
  const calls = new Map<string, ToolCall>();
  const skills: string[] = [];
  let test: TestCommand | null = null;
  let usage = { ...ZERO_USAGE };
  let turns = 0;
  for (const e of events) {
    if (e.seq === record.seq) privateAtStart = new Set(privatePaths);
    if (e.kind === "agent.model.completed") {
      if (e.payload.sources?.length) tainted = true;
      if (e.seq > record.seq) usage = addUsage(usage, e.payload.usage);
    } else if (e.kind === "agent.turn.started") {
      if (e.seq > record.seq) turns++;
    } else if (e.kind === "agent.tool.requested") {
      calls.set(e.payload.call.id, e.payload.call);
      const name = e.payload.call.args.name;
      if (
        e.seq > record.seq &&
        e.payload.call.name === SKILL_READ_TOOL &&
        typeof name === "string" &&
        !skills.includes(name)
      )
        skills.push(name);
    } else if (e.kind === "agent.tool.completed") {
      const r = e.payload.result;
      if (r.private?.length || r.connector?.owner || r.withheld) tainted = true;
      const call = calls.get(r.callId);
      // The test command: the last command that ran and exited 0 for this directive.
      if (e.seq > record.seq && call?.name === "shell.run" && r.ok && /^exit 0\b/.test(r.output)) {
        const command = call.args.command;
        if (typeof command === "string" && command)
          test = {
            command,
            args: Array.isArray(call.args.args) ? call.args.args.map(String) : [],
          };
      }
    } else if (e.kind === "workspace.changed") {
      const byPerson = state.participants[e.actor]?.actor.kind === "human";
      for (const path of Object.keys(e.payload.changes)) {
        if (tainted && !byPerson) privatePaths.add(path);
        else privatePaths.delete(path);
      }
    }
  }

  const changed = Object.keys(state.workspace)
    .filter((p) => state.workspace[p] !== before.workspace[p])
    .sort();
  if (changed.length === 0) return { ok: false, reason: "no_files" };
  const start = Object.keys(before.workspace)
    .sort()
    .slice(0, MAX_CASE_FILES)
    .map((p) => keptFile(p, read(before.workspace[p]), privateAtStart.has(p)));
  const files = changed
    .slice(0, MAX_CASE_FILES)
    .map((p) => keptFile(p, read(state.workspace[p]), privatePaths.has(p)));
  const asked = Object.values(state.approvals).filter((a) => a.requestedSeq > record.seq).length;
  return {
    ok: true,
    candidate: {
      projectId: input.projectId,
      sessionId: input.sessionId,
      sessionTitle: state.title,
      ownerId: state.ownerId,
      directive: goal,
      directiveSeq: record.seq,
      directiveEventId: given.id,
      endSeq: state.seq,
      constraints: state.intent.constraints.map((c) => c.text),
      steers: Object.entries(state.intent.steers)
        .filter(([scope]) => scope !== GOAL_SCOPE)
        .map(([scope, s]) => ({ scope, text: s.text }))
        .sort((a, b) => a.scope.localeCompare(b.scope)),
      planFirst: state.policy.planFirst,
      waitsOn: RISKS.filter((r) => requiresApproval(state.policy.approvals, r)),
      startTree: treeHash(before.workspace),
      start,
      files,
      test,
      planned,
      waited: asked + plans.length,
      tokens: usageTotal(usage),
      turns,
      words: workflowWords(goal),
      skills,
    },
  };
}

/** The case a candidate becomes: its task with people's names taken out. */
export function caseOf(
  c: Candidate,
  by: { id: string; name: string },
  names: readonly string[],
  now: string = new Date().toISOString(),
): BenchmarkCase {
  const clean = (t: string) => stripNames(t, names);
  return BenchmarkCase.parse({
    id: newId("case"),
    addedBy: by.id,
    addedByName: by.name,
    addedAt: now,
    source: {
      projectId: c.projectId,
      sessionId: c.sessionId,
      sessionTitle: clean(c.sessionTitle),
      branch: MAIN_BRANCH,
      seq: c.directiveSeq,
      eventId: c.directiveEventId,
      tree: c.startTree,
      endSeq: c.endSeq,
      ownerId: c.ownerId,
    },
    task: {
      directive: clean(c.directive),
      constraints: c.constraints.map(clean),
      steers: c.steers.map((s) => ({ scope: s.scope, text: clean(s.text) })),
      planFirst: c.planFirst,
      waitsOn: c.waitsOn,
    },
    start: { files: c.start },
    expect: {
      files: c.files,
      test: c.test,
      planFirst: c.planned,
      waited: c.waited,
      tokens: c.tokens,
      turns: c.turns,
      skills: c.skills,
    },
  });
}

// ---- the score ------------------------------------------------------------------------------

/**
 * How close a file is to the approved one, 0 to 1: the lines the two share in order (the
 * kernel's line diff), twice over, as a share of both files' lines. 1 for the same text, 0
 * for nothing in common. Two files too long or too far apart to diff are compared as bags of
 * lines instead.
 */
export function fileSimilarity(expected: string, actual: string): number {
  if (expected === actual) return 1;
  const a = linesOf(expected);
  const b = linesOf(actual);
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const ops = a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES ? null : diffOps(a, b);
  let same = 0;
  if (ops) {
    for (const op of ops) if (op.kind === "same") same++;
  } else {
    const left = new Map<string, number>();
    for (const line of a) left.set(line, (left.get(line) ?? 0) + 1);
    for (const line of b) {
      const n = left.get(line) ?? 0;
      if (n > 0) {
        same++;
        left.set(line, n - 1);
      }
    }
  }
  return (2 * same) / (a.length + b.length);
}

/** Each required file against what the run's workspace holds, and their mean. */
export function scoreFiles(
  expected: readonly BenchmarkFile[],
  actual: Readonly<Record<string, string>>,
): { files: FileScore[]; matched: number; extra: string[] } {
  const files: FileScore[] = expected.map((f) => {
    const got = actual[f.path];
    const present = got !== undefined;
    const kept = present && got.length <= MAX_CASE_FILE_CHARS ? got : null;
    if (f.content === null)
      return { path: f.path, present, similarity: null, content: f.withheld ? null : kept };
    return {
      path: f.path,
      present,
      similarity: present ? Math.round(fileSimilarity(f.content, got) * 1000) / 1000 : 0,
      content: kept,
    };
  });
  const each = files.map((f) => (f.similarity === null ? (f.present ? 1 : 0) : f.similarity));
  const matched = each.length ? each.reduce((n, v) => n + v, 0) / each.length : 1;
  const wanted = new Set(expected.map((f) => f.path));
  return {
    files,
    matched: Math.round(matched * 1000) / 1000,
    extra: Object.keys(actual)
      .filter((p) => !wanted.has(p))
      .sort()
      .slice(0, MAX_CASE_FILES),
  };
}

/**
 * The one headline: every required file is there and at least `threshold` close to the
 * approved one, the tests did not fail, and no rubric line failed. A test that was not run
 * and a rubric line that was skipped do not fail a run; the score says they were not checked.
 */
export function casePassed(
  r: Pick<CaseResult, "files" | "tests" | "rubric">,
  threshold: number = PASS_SIMILARITY,
): boolean {
  const filesOk = r.files.every(
    (f) => f.present && (f.similarity === null || f.similarity >= threshold),
  );
  return filesOk && r.tests !== "fail" && !r.rubric.some((l) => l.verdict === "fail");
}

/** A run's numbers, summed from its cases: a small set a person can read, not one figure. */
export function summarize(cases: readonly CaseResult[]): RunSummary {
  const finished = cases.filter((c) => c.status === "done" || c.status === "error");
  const s = RunSummary.parse({});
  s.cases = cases.length;
  s.finished = finished.length;
  for (const c of finished) {
    if (c.passed) s.passed++;
    if (c.tests === "pass") s.tests.pass++;
    else if (c.tests === "fail") s.tests.fail++;
    else if (c.tests === "not_run") s.tests.notRun++;
    else s.tests.none++;
    for (const l of c.rubric) s.rubric[l.verdict]++;
    s.tokens += c.tokens;
    s.waited += c.waited;
    s.refused += c.refused.length;
    s.wallMs += c.wallMs;
  }
  s.filesMatched = finished.length
    ? Math.round((finished.reduce((n, c) => n + c.filesMatched, 0) / finished.length) * 1000) / 1000
    : 0;
  return s;
}

// ---- the document ---------------------------------------------------------------------------

export interface BenchmarkActor {
  id: string;
  name: string;
}

/** A run without the files it wrote: what a list and a chart need. */
export function runRow(run: BenchmarkRun): BenchmarkRun {
  return {
    ...run,
    cases: run.cases.map((c) => ({ ...c, files: c.files.map((f) => ({ ...f, content: null })) })),
  };
}

/** A benchmark without its files' contents: what a list needs. */
export function benchmarkRow(b: Benchmark) {
  const { cases, ...rest } = b;
  return {
    ...rest,
    cases: cases.map((c) => ({
      id: c.id,
      addedBy: c.addedBy,
      addedByName: c.addedByName,
      addedAt: c.addedAt,
      source: c.source,
      directive: c.task.directive,
      files: c.expect.files.length,
    })),
  };
}

export class BenchmarkRegistry {
  private file: BenchmarksFile;

  constructor(private readonly store: LiveStore) {
    this.file = this.read();
  }

  private read(): BenchmarksFile {
    const doc = this.store.readDoc(BENCHMARKS_DOC);
    if (!doc) return { orgs: {} };
    const parsed = BenchmarksFile.safeParse(doc);
    return parsed.success ? parsed.data : { orgs: {} };
  }

  /** Read the document again from the store (another instance may have written it). */
  reload(): void {
    this.file = this.read();
  }

  private org(orgId: string): OrgBenchmarks {
    let o = this.file.orgs[orgId];
    if (!o) {
      o = { benchmarks: [], runs: [] };
      this.file.orgs[orgId] = o;
    }
    return o;
  }

  private persist(): void {
    this.store.writeDoc(BENCHMARKS_DOC, this.file);
  }

  /** The workspaces that have anything here. */
  orgIds(): string[] {
    return Object.keys(this.file.orgs);
  }

  /** A workspace's benchmarks, newest first. */
  list(orgId: string): Benchmark[] {
    return [...(this.file.orgs[orgId]?.benchmarks ?? [])].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }

  get(orgId: string, id: string): Benchmark | null {
    return (this.file.orgs[orgId]?.benchmarks ?? []).find((b) => b.id === id) ?? null;
  }

  private need(orgId: string, id: string): Benchmark {
    const b = this.get(orgId, id);
    if (!b) throw new BenchmarkError("not_found", "That benchmark does not exist.");
    return b;
  }

  /** The sessions a workspace's benchmarks already hold a case from, or had one taken out of. */
  sessionsUsed(orgId: string): Set<string> {
    const out = new Set<string>();
    for (const b of this.file.orgs[orgId]?.benchmarks ?? []) {
      for (const c of b.cases) out.add(c.source.sessionId);
      for (const s of b.dropped) out.add(s);
    }
    return out;
  }

  create(
    orgId: string,
    input: {
      name: string;
      origin: "auto" | "hand";
      words: readonly string[];
      skills: readonly string[];
      cases: BenchmarkCase[];
    },
    by: BenchmarkActor,
    now: string = new Date().toISOString(),
  ): Benchmark {
    const o = this.org(orgId);
    if (o.benchmarks.length >= MAX_BENCHMARKS_PER_WORKSPACE)
      throw new BenchmarkError(
        "conflict",
        `A workspace keeps ${MAX_BENCHMARKS_PER_WORKSPACE} benchmarks at most. Dismiss one first.`,
      );
    const name = oneLine(input.name, MAX_BENCHMARK_NAME);
    if (!name) throw new BenchmarkError("invalid", "A benchmark needs a name.");
    const made = Benchmark.parse({
      id: newId("bm"),
      name,
      status: "active",
      origin: input.origin,
      words: [...input.words],
      skills: [...input.skills],
      createdBy: by.id,
      createdByName: by.name,
      createdAt: now,
      updatedAt: now,
      cases: input.cases.slice(0, MAX_CASES_PER_BENCHMARK),
    });
    o.benchmarks.push(made);
    this.persist();
    return made;
  }

  addCase(orgId: string, id: string, c: BenchmarkCase): Benchmark {
    const b = this.need(orgId, id);
    if (b.cases.some((x) => x.source.sessionId === c.source.sessionId))
      throw new BenchmarkError("conflict", "That session is already a case of this benchmark.");
    if (b.cases.length >= MAX_CASES_PER_BENCHMARK)
      throw new BenchmarkError(
        "conflict",
        `A benchmark keeps ${MAX_CASES_PER_BENCHMARK} cases at most. Remove one first.`,
      );
    b.cases.push(c);
    b.dropped = b.dropped.filter((s) => s !== c.source.sessionId);
    b.updatedAt = c.addedAt;
    this.persist();
    return b;
  }

  removeCase(orgId: string, id: string, caseId: string): Benchmark {
    const b = this.need(orgId, id);
    const gone = b.cases.find((c) => c.id === caseId);
    if (!gone) throw new BenchmarkError("not_found", "That case does not exist.");
    b.cases = b.cases.filter((c) => c.id !== caseId);
    b.dropped = [...new Set([...b.dropped, gone.source.sessionId])].slice(-200);
    b.updatedAt = new Date().toISOString();
    this.persist();
    return b;
  }

  /** Take out every case drawn from a session, everywhere (the session went private). */
  withdrawSession(orgId: string, sessionId: string, keep: (c: BenchmarkCase) => boolean): number {
    let n = 0;
    for (const b of this.file.orgs[orgId]?.benchmarks ?? []) {
      const before = b.cases.length;
      b.cases = b.cases.filter((c) => c.source.sessionId !== sessionId || keep(c));
      if (b.cases.length !== before) {
        n += before - b.cases.length;
        b.dropped = [...new Set([...b.dropped, sessionId])].slice(-200);
      }
    }
    if (n) this.persist();
    return n;
  }

  edit(
    orgId: string,
    id: string,
    patch: { name?: string | undefined; rubric?: string[] | undefined },
    by: BenchmarkActor,
    now: string = new Date().toISOString(),
  ): Benchmark {
    const b = this.need(orgId, id);
    if (patch.name !== undefined) {
      const name = oneLine(patch.name, MAX_BENCHMARK_NAME);
      if (!name) throw new BenchmarkError("invalid", "A benchmark needs a name.");
      b.name = name;
    }
    if (patch.rubric !== undefined) {
      const lines = patch.rubric.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean);
      if (lines.length > MAX_RUBRIC_LINES)
        throw new BenchmarkError(
          "invalid",
          `A benchmark keeps ${MAX_RUBRIC_LINES} rubric lines at most.`,
        );
      const long = lines.find((t) => t.length > MAX_RUBRIC_CHARS);
      if (long)
        throw new BenchmarkError(
          "invalid",
          `A rubric line holds ${MAX_RUBRIC_CHARS} characters at most.`,
        );
      // A line that did not change keeps who wrote it and its id, so earlier verdicts still name it.
      b.rubric = lines.map(
        (text) =>
          b.rubric.find((l) => l.text === text) ?? {
            id: newId("rub"),
            text,
            by: by.id,
            byName: by.name,
            at: now,
          },
      );
    }
    b.updatedAt = now;
    this.persist();
    return b;
  }

  setStatus(
    orgId: string,
    id: string,
    status: "active" | "dismissed",
    by: BenchmarkActor,
    now: string = new Date().toISOString(),
  ): Benchmark {
    const b = this.need(orgId, id);
    b.status = status;
    b.dismissedBy = status === "dismissed" ? by.id : null;
    b.dismissedAt = status === "dismissed" ? now : null;
    b.updatedAt = now;
    this.persist();
    return b;
  }

  markProposed(orgId: string, id: string, now: string = new Date().toISOString()): void {
    const b = this.get(orgId, id);
    if (!b || b.proposedAt) return;
    b.proposedAt = now;
    this.persist();
  }

  // ---- runs ---------------------------------------------------------------------------

  /** A workspace's runs, oldest first; of one benchmark when one is named. */
  runs(orgId: string, benchmarkId?: string): BenchmarkRun[] {
    const all = this.file.orgs[orgId]?.runs ?? [];
    return (benchmarkId ? all.filter((r) => r.benchmarkId === benchmarkId) : [...all]).sort(
      (a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id),
    );
  }

  run(orgId: string, runId: string): BenchmarkRun | null {
    return (this.file.orgs[orgId]?.runs ?? []).find((r) => r.id === runId) ?? null;
  }

  addRun(
    orgId: string,
    input: {
      benchmarkId: string;
      group: string;
      target: RunTarget;
      shell: boolean;
      caseIds: string[];
    },
    by: BenchmarkActor,
    now: string = new Date().toISOString(),
  ): BenchmarkRun {
    this.need(orgId, input.benchmarkId);
    const o = this.org(orgId);
    const run = BenchmarkRun.parse({
      id: newId("run"),
      benchmarkId: input.benchmarkId,
      group: input.group,
      startedBy: by.id,
      startedByName: by.name,
      startedAt: now,
      status: "queued",
      target: input.target,
      shell: input.shell,
      cases: input.caseIds.map((caseId) => ({ caseId })),
    });
    run.summary = summarize(run.cases);
    o.runs.push(run);
    // The oldest finished runs go first when a workspace has more than it keeps.
    while (o.runs.length > MAX_RUNS_PER_WORKSPACE) {
      const at = o.runs.findIndex((r) => r.status !== "queued" && r.status !== "running");
      if (at < 0) break;
      o.runs.splice(at, 1);
    }
    // Only a benchmark's latest runs keep the files they wrote.
    const mine = o.runs.filter((r) => r.benchmarkId === input.benchmarkId);
    for (const old of mine.slice(0, Math.max(0, mine.length - MAX_RUNS_WITH_FILES)))
      for (const c of old.cases) for (const f of c.files) f.content = null;
    this.persist();
    return run;
  }

  /** Change a run in place, by id, and write it down; null when the run is gone. */
  patchRun(orgId: string, runId: string, change: (run: BenchmarkRun) => void): BenchmarkRun | null {
    const run = this.run(orgId, runId);
    if (!run) return null;
    change(run);
    run.summary = summarize(run.cases);
    this.persist();
    return run;
  }

  /** A benchmark with its cases and runs as one self-describing file. */
  exportOne(orgId: string, id: string, workspace: string) {
    const b = this.need(orgId, id);
    return {
      format: BENCHMARK_FORMAT,
      exportedAt: new Date().toISOString(),
      workspace,
      about:
        "A benchmark made from a team's own sessions. Each case holds the starting files, the task and what the team approved; each run holds its scores against that. A score is a similarity to the approved result, not a proof of correctness.",
      benchmark: b,
      runs: this.runs(orgId, id),
    };
  }
}

/** What `session.state` says a run's workspace holds, as path to text. */
export function workspaceFiles(session: Session, state: SessionState): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, hash] of Object.entries(state.workspace)) {
    const content = session.store.get(hash);
    if (content !== undefined) out[path] = content;
  }
  return out;
}
