/**
 * Benchmarks from the team's own work (docs/27_benchmarks.md): the web client's side of
 * packages/server/src/benchmarksApi.ts. The shapes the server answers, the calls, and the pure
 * helpers the page shares: what a run is called, its pass rate, the series a chart draws, and
 * what differs between two runs.
 */
import { HttpError } from "./api.js";
import { copy } from "./copy.js";
import { authHeaders } from "./identity.js";
import { apiUrl } from "./shell.js";

export interface BenchFile {
  path: string;
  content: string | null;
  withheld: "private" | "large" | null;
}

export interface CaseSource {
  projectId: string;
  sessionId: string;
  sessionTitle: string;
  branch: string;
  seq: number;
  eventId: string;
  tree: string;
  endSeq: number;
  ownerId: string | null;
  /** Whether this person can open the session the case came from. */
  open: boolean;
}

export interface RubricLine {
  id: string;
  text: string;
  by: string;
  byName: string;
  at: string;
}

export interface BenchCase {
  id: string;
  addedBy: string;
  addedByName: string;
  addedAt: string;
  source: CaseSource;
  task: {
    directive: string;
    constraints: string[];
    steers: { scope: string; text: string }[];
    planFirst: boolean;
    waitsOn: string[];
  };
  start: { files: BenchFile[] };
  expect: {
    files: BenchFile[];
    test: { command: string; args: string[] } | null;
    planFirst: boolean;
    waited: number;
    tokens: number;
    turns: number;
    skills: string[];
  };
}

/** A case as the list shows it. */
export interface BenchCaseRow {
  id: string;
  addedBy: string;
  addedByName: string;
  addedAt: string;
  source: CaseSource;
  directive: string;
  files: number;
}

interface BenchBase {
  id: string;
  name: string;
  status: "active" | "dismissed";
  origin: "auto" | "hand";
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  rubric: RubricLine[];
}
export interface BenchRow extends BenchBase {
  cases: BenchCaseRow[];
}
export interface Bench extends BenchBase {
  cases: BenchCase[];
}

export interface RunTarget {
  provider: string | null;
  model: string;
  skills: boolean;
}

export type TestVerdict = "pass" | "fail" | "not_run" | "none";

export interface FileScore {
  path: string;
  present: boolean;
  similarity: number | null;
  content: string | null;
}

export interface CaseResult {
  caseId: string;
  status: "queued" | "running" | "done" | "cancelled" | "error";
  passed: boolean | null;
  files: FileScore[];
  extraFiles: string[];
  filesMatched: number;
  tests: TestVerdict;
  testsNote: string;
  rubric: { lineId: string; text: string; verdict: "pass" | "fail" | "skipped"; reason: string }[];
  planFirst: "followed" | "not_followed" | "not_asked";
  waited: number;
  refused: { tool: string; what: string; reason: string }[];
  tokens: number;
  judgeTokens: number;
  turns: number;
  wallMs: number;
  ended: string;
  note: string;
}

export interface RunSummary {
  cases: number;
  finished: number;
  passed: number;
  filesMatched: number;
  tests: { pass: number; fail: number; notRun: number; none: number };
  rubric: { pass: number; fail: number; skipped: number };
  tokens: number;
  waited: number;
  refused: number;
  wallMs: number;
}

export interface BenchRun {
  id: string;
  benchmarkId: string;
  group: string;
  startedBy: string;
  startedByName: string;
  startedAt: string;
  finishedAt: string | null;
  status: "queued" | "running" | "done" | "cancelled" | "failed";
  target: RunTarget;
  model: string;
  provider: string;
  shell: boolean;
  cases: CaseResult[];
  summary: RunSummary;
  note: string;
}

export interface BenchTargetOption {
  provider: string | null;
  model: string;
  label: string;
}

export interface BenchSettings {
  targets: BenchTargetOption[];
  /** Whether this server can run a case's test command. */
  shell: boolean;
  /** Whether a rubric line can be judged (the workspace has a model key of its own). */
  judge: boolean;
  recurrence: number;
  ceiling: { turns: number; tokens: number };
  passAt: number;
  maxTargets: number;
  can: { manage: boolean };
}

export interface BenchList extends BenchSettings {
  orgId: string;
  benchmarks: BenchRow[];
  runs: BenchRun[];
}

export interface BenchOne extends BenchSettings {
  benchmark: Bench;
  runs: BenchRun[];
}

/** What a session's Details shows of the benchmarks. */
export interface SessionBench {
  ready: boolean;
  reason: string;
  private: boolean;
  canAdd: boolean;
  whyNot: string;
  in: { id: string; name: string }[];
  benchmarks: { id: string; name: string }[];
  suggestedName: string;
}

const base = (org: string, rest = "", user?: string) =>
  `/api/benchmarks/${encodeURIComponent(org)}${rest}${user ? `?user=${encodeURIComponent(user)}` : ""}`;

async function read<T>(url: string): Promise<T> {
  const res = await fetch(apiUrl(url), {
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new HttpError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

async function send<T>(
  method: "POST" | "PUT" | "DELETE",
  url: string,
  body: unknown = {},
): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method,
    headers: { accept: "application/json", "content-type": "application/json", ...authHeaders() },
    ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
  }).catch((err: unknown) => {
    throw err instanceof TypeError ? new Error(copy.benchmarks.unreachable) : err;
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  return data;
}

const one = (org: string, id: string, rest = "", user?: string) =>
  base(org, `/${encodeURIComponent(id)}${rest}`, user);

export const benchmarksApi = {
  list: (org: string, user: string) => read<BenchList>(base(org, "", user)),
  get: (org: string, user: string, id: string) => read<BenchOne>(one(org, id, "", user)),
  edit: (org: string, user: string, id: string, patch: { name?: string; rubric?: string[] }) =>
    send<{ benchmark: Bench }>("PUT", one(org, id, "", user), patch),
  dismiss: (org: string, user: string, id: string) =>
    send<{ benchmark: Bench }>("POST", one(org, id, "/dismiss", user)),
  restore: (org: string, user: string, id: string) =>
    send<{ benchmark: Bench }>("POST", one(org, id, "/restore", user)),
  start: (org: string, user: string, id: string, targets: RunTarget[]) =>
    send<{ runs: BenchRun[] }>("POST", one(org, id, "/run", user), { targets }),
  run: (org: string, user: string, runId: string) =>
    read<{ run: BenchRun }>(base(org, `/runs/${encodeURIComponent(runId)}`, user)),
  cancel: (org: string, user: string, runId: string) =>
    send<{ run: BenchRun }>("POST", base(org, `/runs/${encodeURIComponent(runId)}/cancel`, user)),
  addCase: (
    org: string,
    user: string,
    body: { sessionId: string; benchmarkId?: string; name?: string },
  ) => send<{ benchmark: BenchRow }>("POST", base(org, "/cases", user), body),
  removeCase: (org: string, user: string, id: string, caseId: string) =>
    send<{ benchmark: Bench }>(
      "DELETE",
      one(org, id, `/cases/${encodeURIComponent(caseId)}`, user),
    ),
  session: (org: string, user: string, sessionId: string) =>
    read<SessionBench>(base(org, `/session/${encodeURIComponent(sessionId)}`, user)),
  exportOne: (org: string, user: string, id: string) =>
    read<unknown>(one(org, id, "/export", user)),
};

/** The routes of the Benchmarks page. */
export const benchPaths = {
  list: (org?: string | null) => (org ? `#/benchmarks/${encodeURIComponent(org)}` : "#/benchmarks"),
  one: (org: string, id: string) =>
    `#/benchmarks/${encodeURIComponent(org)}/${encodeURIComponent(id)}`,
  /** One run opened, or two side by side. */
  run: (org: string, id: string, run: string, vs?: string | null) =>
    `${benchPaths.one(org, id)}?run=${encodeURIComponent(run)}${vs ? `&vs=${encodeURIComponent(vs)}` : ""}`,
  session: (projectId: string, sessionId: string) =>
    `#/p/${encodeURIComponent(projectId)}/s/${encodeURIComponent(sessionId)}`,
};

/** The rail's glyph for benchmarks on the 16 grid: three bars on a line. */
export const BENCH_ICON = "M3.5 13V9.5M8 13V4.5M12.5 13V7M2 13.5h12";

// ---- reading a run ----------------------------------------------------------------------------

/** Whether a run is still waiting or going. */
export const runOpen = (r: Pick<BenchRun, "status">): boolean =>
  r.status === "queued" || r.status === "running";

/** The model a run is on, as a person names it: what answered, else what was asked for. */
export function modelOf(r: Pick<BenchRun, "model" | "target">): string {
  return r.model || r.target.model || copy.benchmarks.defaultModel;
}

/** A run's pass rate, 0 to 1, over the cases that finished; null before any did. */
export function passRate(r: Pick<BenchRun, "summary">): number | null {
  return r.summary.finished > 0 ? r.summary.passed / r.summary.finished : null;
}

/** "67%": a share as a whole percentage. */
export const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** "0.93": a similarity with two places. */
export const score = (n: number): string => n.toFixed(2);

/** "30 Nov, 20:41" in the reader's own time. */
export function whenOf(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "1.4 s", "320 ms", "2 min 5 s". */
export function wallOf(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

export interface TrendPoint {
  runId: string;
  /** The run's place among the finished runs, oldest first, from 0. */
  at: number;
  when: string;
  passRate: number;
  tokens: number;
  skills: boolean;
}

export interface TrendSeries {
  model: string;
  points: TrendPoint[];
}

/**
 * What the chart draws: the finished runs, oldest first, as one series per model. A point
 * knows whether the run had the team's skills, so the two are told apart on one line.
 */
export function trendOf(runs: readonly BenchRun[]): { series: TrendSeries[]; count: number } {
  const done = runs
    .filter((r) => r.status === "done" && r.summary.finished > 0)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  const byModel = new Map<string, TrendPoint[]>();
  done.forEach((r, at) => {
    const model = modelOf(r);
    const points = byModel.get(model) ?? [];
    points.push({
      runId: r.id,
      at,
      when: r.startedAt,
      passRate: passRate(r) ?? 0,
      tokens: r.summary.tokens,
      skills: r.target.skills,
    });
    byModel.set(model, points);
  });
  return {
    series: [...byModel.entries()].map(([model, points]) => ({ model, points })),
    count: done.length,
  };
}

/** A round number at or above `max` for an axis to end on. */
export function niceCeil(max: number): number {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  const lead = max / pow;
  const step = lead <= 1 ? 1 : lead <= 2 ? 2 : lead <= 5 ? 5 : 10;
  return step * pow;
}

export interface CaseCompare {
  caseId: string;
  a: CaseResult | null;
  b: CaseResult | null;
  /** The paths either run was scored on, with each side's score, and whether the two differ. */
  files: {
    path: string;
    a: FileScore | null;
    b: FileScore | null;
    differs: boolean;
  }[];
}

/**
 * Two runs case by case. A file differs when one run has it and the other does not, or when
 * what they wrote is not the same text (their scores, where the text was not kept).
 */
export function compareRuns(a: BenchRun, b: BenchRun): CaseCompare[] {
  const ids = [...new Set([...a.cases, ...b.cases].map((c) => c.caseId))];
  return ids.map((caseId) => {
    const ca = a.cases.find((c) => c.caseId === caseId) ?? null;
    const cb = b.cases.find((c) => c.caseId === caseId) ?? null;
    const paths = [...new Set([...(ca?.files ?? []), ...(cb?.files ?? [])].map((f) => f.path))];
    return {
      caseId,
      a: ca,
      b: cb,
      files: paths.map((path) => {
        const fa = ca?.files.find((f) => f.path === path) ?? null;
        const fb = cb?.files.find((f) => f.path === path) ?? null;
        const differs =
          (fa?.present ?? false) !== (fb?.present ?? false) ||
          (fa?.content != null && fb?.content != null
            ? fa.content !== fb.content
            : (fa?.similarity ?? null) !== (fb?.similarity ?? null));
        return { path, a: fa, b: fb, differs };
      }),
    };
  });
}

/** Hand a text to the browser as a file to save. */
export function saveJson(name: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
