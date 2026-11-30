/**
 * Benchmarks over HTTP (docs/27_benchmarks.md): one workspace's benchmarks, cases and runs.
 *
 *   GET    /api/benchmarks/:org                     every benchmark (without file contents), its
 *                                                   runs (without the files they wrote), what a
 *                                                   run can target, and what the caller may do
 *   POST   /api/benchmarks/:org/cases               { sessionId, benchmarkId? | name? }: add a
 *                                                   finished session as a case, to a benchmark or
 *                                                   as a new one (a lead; a private session, its owner)
 *   GET    /api/benchmarks/:org/session/:session    what a session's Details shows: whether it can
 *                                                   be a case, and the benchmarks it is in
 *   GET    /api/benchmarks/:org/runs/:run           one run, with the files it wrote
 *   POST   /api/benchmarks/:org/runs/:run/cancel    stop a run (lead or admin)
 *   GET    /api/benchmarks/:org/:id                 one benchmark with its cases and its runs
 *   PUT    /api/benchmarks/:org/:id                 { name?, rubric? }: rename, set the rubric lines
 *   POST   /api/benchmarks/:org/:id/dismiss         put it away; its workflow is not proposed again
 *   POST   /api/benchmarks/:org/:id/restore         bring it back
 *   POST   /api/benchmarks/:org/:id/run             { targets: [{ provider, model, skills }] }: one
 *                                                   run per target, side by side (lead or admin)
 *   DELETE /api/benchmarks/:org/:id/cases/:case     take a case out (lead or admin)
 *   GET    /api/benchmarks/:org/:id/export          the benchmark with its cases and runs, as JSON
 *
 * Benchmarks belong to one workspace. Every route needs a person; on a server of workspaces a
 * route answers only the workspace's members (404 for anyone else, so neither a workspace nor a
 * benchmark of it is disclosed), and a session is answered only inside the workspace its
 * project is in. Members read; leads and admins run, edit and dismiss (the same standing as
 * the skills library). A private session is never read here for anyone off its list, and only
 * its owner may add it as a case. Writes need the shared token in dev mode, as everywhere.
 */
import type { IncomingMessage } from "node:http";
import type { Session } from "@henosis/kernel";
import {
  addUsage,
  type SessionEvent,
  type Usage,
  type UsageQuery,
  type UsageReport,
  usageTotal,
  ZERO_USAGE,
} from "@henosis/protocol";
import type { Auth, Principal } from "./auth.js";
import {
  type BenchmarkRunner,
  type BenchmarkWatcher,
  benchmarkProjectId,
  MAX_TARGETS_PER_START,
} from "./benchmarkRun.js";
import {
  type Benchmark,
  type BenchmarkActor,
  type BenchmarkCase,
  BenchmarkError,
  type BenchmarkRegistry,
  type BenchmarkRun,
  benchmarkRow,
  candidateOf,
  caseOf,
  DEFAULT_RECURRENCE,
  NOT_A_CASE,
  PASS_SIMILARITY,
  RunTarget,
  runRow,
  stripNames,
  workflowName,
} from "./benchmarks.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";
import { type SkillStanding, skillStanding } from "./skillsApi.js";

export const BENCHMARKS_PATH =
  /^\/api\/benchmarks\/([^/]+)(?:\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?)?$/;

/** What a run can be started on, as the page's pickers show it. */
export interface BenchmarkTarget {
  /** A connected provider, or null for the workspace's default model. */
  provider: string | null;
  /** The model a run on it uses when none is named. */
  model: string;
  label: string;
}

export interface BenchmarksApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  registry: BenchmarkRegistry;
  runner: BenchmarkRunner;
  watcher: BenchmarkWatcher;
  /** A display name for a person users.json does not know. */
  nameOf: (userId: string) => string | null;
  /** Whether the project's own ledger has the person as a lead or admin (a one-org server's rule). */
  ledgerLead: (orgId: string, userId: string) => boolean;
  /**
   * A session of this workspace, opened, with its main branch as nobody in particular may read
   * it; null when the workspace has no session of that id.
   */
  sessionOf: (
    orgId: string,
    sessionId: string,
  ) => { projectId: string; session: Session; events: readonly SessionEvent[] } | null;
  /** Whether a person may read a session (privacy.ts), and whether it is private at all. */
  reads: (userId: string, sessionId: string) => boolean;
  isPrivate: (sessionId: string) => boolean;
  /** The names of the workspace's people, to take out of a case's task. */
  namesOf: (orgId: string) => string[];
  /** What a run can target in this workspace right now. */
  targetsOf: (orgId: string) => BenchmarkTarget[];
  /** Whether a rubric line can be judged: the workspace runs on a key of its own. */
  judges: (orgId: string) => boolean;
  /** A benchmark was dismissed or opened: what was raised about it is settled everywhere. */
  settled?: ((benchmark: Benchmark) => void) | undefined;
  /** Read the shared documents again before a write; absent on a store one process owns. */
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

class ForbiddenError extends Error {}

const NO_WORKSPACE = "That workspace does not exist.";
const NO_BENCHMARK = "That benchmark does not exist.";
const NO_SESSION = "That session does not exist.";
const STATUS = { invalid: 400, not_found: 404, conflict: 409 } as const;

function fail(json: Json, err: unknown): boolean {
  if (err instanceof ForbiddenError) return json(403, { error: err.message });
  if (err instanceof BenchmarkError) return json(STATUS[err.code], { error: err.message });
  if (err instanceof RequestError) return json(err.status, { error: err.message });
  return json(500, { error: err instanceof Error ? err.message : String(err) });
}

/** Handle the benchmarks routes; false when the URL is not one of them. */
export function handleBenchmarksApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: BenchmarksApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(BENCHMARKS_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  if (method !== "GET" && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const part = (i: number) => (m[i] ? decodeURIComponent(m[i] as string) : null);
  const orgId = part(1) as string;
  const [a, b, c] = [part(2), part(3), part(4)];
  // Outside the workspace it does not exist, as far as the answer says.
  const standing = (): SkillStanding | null => skillStanding(ctx, userId, orgId);
  if (!standing()) return json(404, { error: NO_WORKSPACE });
  const { registry, runner } = ctx;
  const me = (): BenchmarkActor => ({
    id: userId,
    name: who?.name ?? ctx.orgs.user(userId)?.name ?? ctx.nameOf(userId) ?? userId,
  });
  const leads = () => {
    const s = standing();
    return s === "lead" || s === "admin";
  };
  const can = () => ({ manage: leads() });
  const needLead = (what: string) => {
    if (!leads()) throw new ForbiddenError(`Only a lead or an admin of the workspace can ${what}.`);
  };
  const bodyThenFresh = async (): Promise<Record<string, unknown>> => {
    const body = await readJson(req);
    await ctx.fresh?.();
    if (!standing()) throw new BenchmarkError("not_found", NO_WORKSPACE);
    return body;
  };
  /** A case's source as this person may be told of it: a session they cannot read is not named. */
  const sourceFor = (k: Pick<BenchmarkCase, "source">) => {
    const open =
      ctx.reads(userId, k.source.sessionId) && ctx.sessionOf(orgId, k.source.sessionId) !== null;
    const hidden = !ctx.reads(userId, k.source.sessionId);
    return { ...k.source, sessionTitle: hidden ? "" : k.source.sessionTitle, open };
  };
  const rowFor = (bench: Benchmark) => {
    const row = benchmarkRow(bench);
    return { ...row, cases: row.cases.map((k) => ({ ...k, source: sourceFor(k) })) };
  };
  const fullFor = (bench: Benchmark) => ({
    ...bench,
    cases: bench.cases.map((k) => ({ ...k, source: sourceFor(k) })),
  });
  const settings = () => ({
    targets: ctx.targetsOf(orgId),
    shell: runner.hasShell(),
    judge: ctx.judges(orgId),
    recurrence: DEFAULT_RECURRENCE,
    ceiling: runner.ceiling,
    passAt: PASS_SIMILARITY,
    maxTargets: MAX_TARGETS_PER_START,
  });
  const run = (work: () => Promise<boolean> | boolean): boolean => {
    try {
      const out = work();
      if (out instanceof Promise) void out.catch((err: unknown) => fail(json, err));
      return true;
    } catch (err) {
      return fail(json, err);
    }
  };

  return run(async () => {
    if (a === null) {
      if (method !== "GET") return json(405, { error: "GET" });
      // The watcher also looks when somebody opens the page: a server without timers between
      // requests (a hosted function) has no other moment.
      await ctx.watcher.check(orgId).catch(() => []);
      runner.reconcile(orgId);
      return json(200, {
        orgId,
        benchmarks: registry.list(orgId).map(rowFor),
        runs: registry.runs(orgId).map(runRow),
        ...settings(),
        can: can(),
      });
    }

    if (a === "cases" && b === null) {
      if (method !== "POST") return json(405, { error: "POST" });
      const body = await bodyThenFresh();
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
      // A session is answered only inside the workspace its project is in, and a private one
      // only to the people on its list.
      const found = ctx.reads(userId, sessionId) ? ctx.sessionOf(orgId, sessionId) : null;
      if (!found) return json(404, { error: NO_SESSION });
      const owner = found.session.state().ownerId;
      if (ctx.isPrivate(sessionId)) {
        if (owner !== userId)
          throw new ForbiddenError("Only the owner of a private session can add it as a case.");
      } else needLead("add a session to a benchmark");
      const read = candidateOf({ sessionId, ...found });
      if (!read.ok) throw new BenchmarkError("conflict", NOT_A_CASE[read.reason]);
      const names = ctx.namesOf(orgId);
      const kase = caseOf(read.candidate, me(), names);
      const benchmarkId = typeof body.benchmarkId === "string" ? body.benchmarkId : "";
      const bench = benchmarkId
        ? registry.addCase(orgId, benchmarkId, kase)
        : registry.create(
            orgId,
            {
              name:
                (typeof body.name === "string" && body.name.trim()) ||
                workflowName([stripNames(read.candidate.directive, names)]),
              origin: "hand",
              words: read.candidate.words,
              skills: read.candidate.skills,
              cases: [kase],
            },
            me(),
          );
      ctx.log?.(`benchmarks: ${userId} added ${sessionId} to ${bench.name} in ${orgId}`);
      return json(201, { benchmark: rowFor(bench), can: can() });
    }

    if (a === "session") {
      if (!b || c !== null || method !== "GET") return json(404, { error: "not found" });
      const found = ctx.reads(userId, b) ? ctx.sessionOf(orgId, b) : null;
      if (!found) return json(404, { error: NO_SESSION });
      const isPrivate = ctx.isPrivate(b);
      const owner = found.session.state().ownerId;
      const read = candidateOf({ sessionId: b, ...found });
      const all = registry.list(orgId);
      const mayAdd = isPrivate ? owner === userId : leads();
      return json(200, {
        ready: read.ok,
        reason: read.ok ? "" : NOT_A_CASE[read.reason],
        private: isPrivate,
        canAdd: mayAdd,
        whyNot: mayAdd
          ? ""
          : isPrivate
            ? "Only the owner of a private session can add it as a case."
            : "A lead or an admin of the workspace adds a session to a benchmark.",
        in: all
          .filter((x) => x.cases.some((k) => k.source.sessionId === b))
          .map((x) => ({ id: x.id, name: x.name })),
        benchmarks: all
          .filter((x) => x.status === "active")
          .filter((x) => !x.cases.some((k) => k.source.sessionId === b))
          .map((x) => ({ id: x.id, name: x.name })),
        suggestedName: read.ok
          ? workflowName([stripNames(read.candidate.directive, ctx.namesOf(orgId))])
          : "",
      });
    }

    if (a === "runs") {
      const found = b ? registry.run(orgId, b) : null;
      if (!found) return json(404, { error: "That run does not exist." });
      if (c === null) {
        if (method !== "GET") return json(405, { error: "GET" });
        runner.reconcile(orgId);
        return json(200, { run: registry.run(orgId, found.id) ?? found });
      }
      if (c !== "cancel") return json(404, { error: "not found" });
      if (method !== "POST") return json(405, { error: "POST" });
      await bodyThenFresh();
      needLead("cancel a run");
      const stopped = runner.cancel(orgId, found.id);
      ctx.log?.(`benchmarks: ${userId} cancelled ${found.id} in ${orgId}`);
      return json(200, { run: runRow(stopped) });
    }

    // /api/benchmarks/:org/:id[/dismiss|restore|run|export|cases/:case]
    const bench = registry.get(orgId, a);
    if (!bench) return json(404, { error: NO_BENCHMARK });
    if (b === null) {
      if (method === "GET") {
        runner.reconcile(orgId);
        return json(200, {
          benchmark: fullFor(bench),
          runs: registry.runs(orgId, bench.id).map(runRow),
          ...settings(),
          can: can(),
        });
      }
      if (method !== "PUT") return json(405, { error: "GET or PUT" });
      const body = await bodyThenFresh();
      needLead("edit a benchmark");
      const rubric = Array.isArray(body.rubric)
        ? body.rubric.filter((x): x is string => typeof x === "string")
        : undefined;
      const edited = registry.edit(
        orgId,
        bench.id,
        { ...(typeof body.name === "string" ? { name: body.name } : {}), rubric },
        me(),
      );
      return json(200, { benchmark: fullFor(edited), can: can() });
    }
    if (b === "export" && c === null) {
      if (method !== "GET") return json(405, { error: "GET" });
      const workspace = ctx.orgs.orgs.orgs.find((o) => o.id === orgId)?.name ?? orgId;
      const file = registry.exportOne(orgId, bench.id, workspace);
      // The file names no session this person may not read.
      return json(200, { ...file, benchmark: fullFor(file.benchmark) });
    }
    if (b === "cases") {
      if (!c || method !== "DELETE") return json(405, { error: "DELETE" });
      await ctx.fresh?.();
      needLead("take a case out of a benchmark");
      const left = registry.removeCase(orgId, bench.id, c);
      return json(200, { benchmark: fullFor(left), can: can() });
    }
    if (c !== null) return json(404, { error: "not found" });
    if (b === "run") {
      if (method !== "POST") return json(405, { error: "POST" });
      const body = await bodyThenFresh();
      needLead("run a benchmark");
      const asked = Array.isArray(body.targets) ? body.targets : [body.target ?? {}];
      const targets = asked.map((t) => {
        const parsed = RunTarget.safeParse(t ?? {});
        if (!parsed.success)
          throw new BenchmarkError(
            "invalid",
            "A target is a provider, a model and skills on or off.",
          );
        return parsed.data;
      });
      const started = runner.start(orgId, bench.id, targets, me());
      return json(202, { runs: started.map(runRow) });
    }
    if (b !== "dismiss" && b !== "restore") return json(404, { error: "not found" });
    if (method !== "POST") return json(405, { error: "POST" });
    await bodyThenFresh();
    needLead(b === "dismiss" ? "dismiss a benchmark" : "restore a benchmark");
    const changed = registry.setStatus(
      orgId,
      bench.id,
      b === "dismiss" ? "dismissed" : "active",
      me(),
    );
    ctx.settled?.(changed);
    ctx.log?.(
      `benchmarks: ${userId} ${b === "dismiss" ? "dismissed" : "restored"} ${changed.name}`,
    );
    return json(200, { benchmark: fullFor(changed), can: can() });
  });
}

// ---- usage ----------------------------------------------------------------------------------

/** Whose API a run's calls went to, as the usage report files them. */
function providerOf(run: BenchmarkRun): string {
  if (run.provider) return run.provider;
  if (run.model.startsWith("scripted")) return "demo";
  if (run.model.startsWith("claude")) return "anthropic";
  return "unrecorded";
}

/**
 * The usage report with a workspace's benchmark runs counted in: a run's tokens are the
 * workspace's spend like any session's. Each run is a row under the hidden project
 * ("Benchmarks"), attributed to the person who started it and to the provider that answered.
 * Counted over the whole range only: a run has no place on a session's logical clock.
 */
export function withBenchmarkUsage(
  report: UsageReport,
  runs: readonly BenchmarkRun[],
  q: UsageQuery,
  orgId: string,
  names: { benchmark: (id: string) => string; person: (id: string) => string },
): UsageReport {
  if (q.since || q.turns || q.team) return report;
  const projectId = benchmarkProjectId(orgId);
  if (q.project && q.project !== projectId) return report;
  const counted = runs
    .filter((r) => !q.user || r.startedBy === q.user)
    .map((r) => ({
      run: r,
      usage: r.cases.reduce((u, k) => addUsage(u, k.usage), { ...ZERO_USAGE } as Usage),
      calls: r.cases.reduce((n, k) => n + k.calls, 0),
      turns: r.cases.reduce((n, k) => n + k.turns, 0),
    }))
    .filter((x) => usageTotal(x.usage) > 0 || x.usage.cacheRead > 0 || x.usage.cacheWrite > 0);
  if (counted.length === 0) return report;
  const out: UsageReport = structuredClone(report);
  let sum: Usage = { ...ZERO_USAGE };
  for (const { run, usage, calls, turns } of counted) {
    sum = addUsage(sum, usage);
    out.bySession.push({
      projectId,
      sessionId: run.id,
      title: `Benchmark run: ${names.benchmark(run.benchmarkId)}`,
      ownerId: run.startedBy,
      usage,
      turns,
      budget: null,
    });
    const user = out.byUser.find((u) => u.userId === run.startedBy);
    const provider = providerOf(run);
    if (user) {
      user.usage = addUsage(user.usage, usage);
      const mine = user.providers?.find((p) => p.provider === provider);
      if (mine) mine.usage = addUsage(mine.usage, usage);
      else user.providers = [...(user.providers ?? []), { provider, usage }];
    } else
      out.byUser.push({
        userId: run.startedBy,
        name: run.startedByName || names.person(run.startedBy),
        usage,
        providers: [{ provider, usage }],
      });
    let row = out.byProvider.find((p) => p.provider === provider);
    if (!row) {
      row = { provider, usage: { ...ZERO_USAGE }, calls: 0, models: [], users: [] };
      out.byProvider.push(row);
    }
    row.usage = addUsage(row.usage, usage);
    row.calls += calls;
    const model = row.models.find((x) => x.model === run.model);
    if (model) {
      model.usage = addUsage(model.usage, usage);
      model.calls += calls;
    } else row.models.push({ model: run.model, usage, calls });
    const person = row.users.find((x) => x.userId === run.startedBy);
    if (person) person.usage = addUsage(person.usage, usage);
    else
      row.users.push({
        userId: run.startedBy,
        name: run.startedByName || names.person(run.startedBy),
        usage,
      });
  }
  out.byProject.push({
    projectId,
    name: "Benchmarks",
    usage: sum,
    budget: null,
    budgetSource: null,
  });
  out.totals = addUsage(out.totals, sum);
  const total = (u: Usage) => usageTotal(u);
  out.bySession.sort((x, y) => total(y.usage) - total(x.usage));
  out.byUser.sort((x, y) => total(y.usage) - total(x.usage));
  out.byProject.sort((x, y) => total(y.usage) - total(x.usage));
  out.byProvider.sort((x, y) => total(y.usage) - total(x.usage));
  const seenInput = out.totals.input + out.totals.cacheRead;
  out.cache = {
    read: out.totals.cacheRead,
    write: out.totals.cacheWrite,
    shareOfInput: seenInput ? out.totals.cacheRead / seenInput : 0,
  };
  return out;
}
