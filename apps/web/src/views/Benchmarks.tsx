/**
 * Benchmarks (`#/benchmarks/:org[/:benchmark]`, docs/27_benchmarks.md): the kinds of task a
 * team does again and again, each kept as cases drawn from real sessions, and how agents score
 * on them over time. The list names each benchmark with where it came from and its last run.
 * One benchmark shows a chart of pass rate and tokens per model, its runs as a table (the
 * chart's table twin), one run or two side by side case by case with what differs in each
 * file, its cases with links to the sessions they came from, and the rubric lines.
 *
 * Members read; leads and admins run, edit and dismiss (benchmarksApi.ts). The page shows the
 * controls a person may use and says who can when they may not.
 */
import { compactTokens, formatTokens, lineDiff } from "@henosis/kernel";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Shell, type ShellContext } from "../App.js";
import { type Me, useFetch } from "../api.js";
import {
  type Bench,
  type BenchCase,
  type BenchRow,
  type BenchRun,
  type BenchSettings,
  benchmarksApi,
  benchPaths,
  type CaseResult,
  compareRuns,
  type FileScore,
  modelOf,
  niceCeil,
  percent,
  type RunTarget,
  runOpen,
  saveJson,
  score,
  trendOf,
  wallOf,
  whenOf,
} from "../benchmarks.js";
import { copy } from "../copy.js";
import { EmptyState } from "../empty.js";
import type { Identity } from "../identity.js";
import { type Route, replaceRoute } from "../router.js";
import { ICONS, Icon, Loader, PHONE_QUERY, toast, useMediaQuery } from "../ui.js";

const c = copy.benchmarks;
type BenchRoute = Extract<Route, { name: "benchmarks" }>;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The workspaces a person can open benchmarks in: theirs, or the one org of a one-org server. */
function orgsOf(me: Me | null): { id: string; name: string }[] {
  const out = new Map<string, string>();
  for (const p of me?.projects ?? []) out.set(p.orgId, p.orgName);
  if (out.size === 0 && me !== null && me.tenancy !== "workspaces")
    out.set("default", "Default org");
  return [...out.entries()].map(([id, name]) => ({ id, name }));
}

export function Benchmarks({
  route,
  identity,
  me,
  ctx,
}: {
  route: BenchRoute;
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}) {
  const orgs = useMemo(() => orgsOf(me), [me]);
  const orgId = route.orgId ?? orgs[0]?.id ?? null;
  useEffect(() => {
    if (!route.orgId && orgId) replaceRoute(benchPaths.list(orgId));
  }, [route.orgId, orgId]);
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? orgId ?? "";
  if (!orgId)
    return (
      <Shell ctx={ctx} title={c.title}>
        <div className="column page">
          {me === null ? (
            <Loader kind="shimmer" label={c.loading} rows={3} title />
          ) : (
            <EmptyState title={c.noWorkspaceTitle} text={c.noWorkspaceLine} />
          )}
        </div>
      </Shell>
    );
  const common = { orgId, orgName, userId: identity.userId, ctx };
  if (route.benchmarkId)
    return (
      <BenchPage
        key={route.benchmarkId}
        {...common}
        benchmarkId={route.benchmarkId}
        runId={route.run}
        vsId={route.vs}
      />
    );
  return <BenchList {...common} />;
}

interface Common {
  orgId: string;
  orgName: string;
  userId: string;
  ctx: ShellContext;
}

function titleOf(orgName: string, last?: string): ReactNode {
  return (
    <>
      <span>{c.title}</span>
      <span className="faint small"> · {last ?? orgName}</span>
    </>
  );
}

/** What a read that failed says: not yours (404), or the server's own trouble with a way to retry. */
function ReadFailed({
  status,
  error,
  onRetry,
  missing = false,
}: {
  status: number | null;
  error: string;
  onRetry: () => void;
  missing?: boolean;
}) {
  if (status === 404)
    return (
      <div role="alert">
        <EmptyState
          title={missing ? c.missingTitle : c.notYoursTitle}
          text={missing ? c.missingLine : c.notYoursLine}
        />
      </div>
    );
  return (
    <div className="bm-failed" role="alert">
      <p>
        <b>{c.failed}</b> <span className="small muted">{error}</span>
      </p>
      <button type="button" className="btn sm" onClick={onRetry}>
        {c.retry}
      </button>
    </div>
  );
}

/** Read again every second or so while a run is going, so its progress is live. */
function useLive(active: boolean, reload: () => void): void {
  useEffect(() => {
    if (!active) return;
    const t = setInterval(reload, 1200);
    return () => clearInterval(t);
  }, [active, reload]);
}

const skillsWord = (on: boolean) => (on ? c.with : c.without);

// ---- the list -------------------------------------------------------------------------------

function BenchList({ orgId, orgName, userId, ctx }: Common) {
  const list = useFetch(() => benchmarksApi.list(orgId, userId), `${orgId}:${userId}`);
  const data = list.data;
  const runs = data?.runs ?? [];
  useLive(runs.some(runOpen), list.reload);
  const active = (data?.benchmarks ?? []).filter((b) => b.status === "active");
  const dismissed = (data?.benchmarks ?? []).filter((b) => b.status === "dismissed");
  const row = (b: BenchRow) => {
    const mine = runs.filter((r) => r.benchmarkId === b.id);
    const going = mine.some(runOpen);
    const last = [...mine].reverse().find((r) => r.status === "done");
    return (
      <li className="bm-row" key={b.id}>
        <div className="bm-row-main">
          <a className="name" href={benchPaths.one(orgId, b.id)}>
            {b.name}
          </a>
          {b.status === "dismissed" && <span className="pill">{c.dismissedPill}</span>}
          <p className="small muted">
            {c.casesFrom(b.cases.length)}
            {" · "}
            {b.origin === "auto" ? c.originAuto : c.originHand(b.createdByName || b.createdBy)}
          </p>
        </div>
        <p className="bm-row-last small">
          {going ? (
            <b>{c.running}</b>
          ) : last ? (
            <>
              {c.lastRun(
                whenOf(last.startedAt),
                modelOf(last),
                last.summary.passed,
                last.summary.finished,
              )}
              <span className="muted tnum"> · {compactTokens(last.summary.tokens)}</span>
            </>
          ) : (
            <span className="muted">{c.notRunYet}</span>
          )}
        </p>
      </li>
    );
  };
  return (
    <Shell ctx={ctx} title={titleOf(orgName)}>
      <div className="column page wide bm-page">
        <div className="lede">
          <h1>{c.title}</h1>
          <p className="lede-line">
            {data ? c.lede(active.length, orgName) : list.error ? c.what : c.loading}
          </p>
        </div>
        {!data && list.loading && <Loader kind="shimmer" label={c.loading} rows={4} title />}
        {!data && list.error && (
          <ReadFailed status={list.status} error={list.error} onRetry={list.reload} />
        )}
        {data && data.benchmarks.length === 0 && (
          <EmptyState title={c.emptyTitle} text={c.emptyLine(data.recurrence)} spot="open" />
        )}
        {data && active.length > 0 && (
          <section className="group" aria-label={c.all}>
            <ul className="bm-list">{active.map(row)}</ul>
          </section>
        )}
        {data && dismissed.length > 0 && (
          <section className="group" aria-label={c.dismissedGroup}>
            <h2>
              {c.dismissedGroup} <span className="tnum n">{dismissed.length}</span>
            </h2>
            <ul className="bm-list">{dismissed.map(row)}</ul>
          </section>
        )}
        {data && <p className="small muted bm-honest">{c.honest}</p>}
      </div>
    </Shell>
  );
}

// ---- one benchmark --------------------------------------------------------------------------

function BenchPage({
  orgId,
  orgName,
  userId,
  ctx,
  benchmarkId,
  runId,
  vsId,
}: Common & { benchmarkId: string; runId: string | null; vsId: string | null }) {
  const one = useFetch(
    () => benchmarksApi.get(orgId, userId, benchmarkId),
    `${orgId}:${userId}:${benchmarkId}`,
  );
  const data = one.data;
  const runs = data?.runs ?? [];
  useLive(runs.some(runOpen), one.reload);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const runButton = useRef<HTMLButtonElement>(null);
  const bench = data?.benchmark ?? null;
  const can = data?.can.manage ?? false;

  const act = (what: "dismiss" | "restore") => {
    if (!bench) return;
    setBusy(true);
    benchmarksApi[what](orgId, userId, bench.id)
      .then(() => {
        toast(what === "dismiss" ? c.dismissed(bench.name) : c.restored(bench.name));
        one.reload();
      })
      .catch((e: unknown) => toast(`${c.actionFailed(`${what} it`)}: ${messageOf(e)}`))
      .finally(() => setBusy(false));
  };
  const exportIt = () => {
    if (!bench) return;
    benchmarksApi
      .exportOne(orgId, userId, bench.id)
      .then((file) => {
        saveJson(`${bench.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-benchmark.json`, file);
        toast(c.exported);
      })
      .catch((e: unknown) => toast(`${c.actionFailed("export it")}: ${messageOf(e)}`));
  };
  const closeRun = () => {
    setRunning(false);
    runButton.current?.focus();
  };
  const togglePick = (id: string) =>
    setPicked((was) => (was.includes(id) ? was.filter((x) => x !== id) : [...was, id].slice(-2)));

  return (
    <Shell
      ctx={ctx}
      title={titleOf(orgName, bench?.name)}
      right={
        bench && (
          <>
            <button
              type="button"
              className="btn ghost sm"
              aria-label={c.export}
              title={c.export}
              onClick={exportIt}
            >
              <Icon d={ICONS.export} size={14} />
              <span className="lbl">{c.export}</span>
            </button>
            {can && bench.status === "active" && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                aria-label={c.dismissLabel(bench.name)}
                onClick={() => act("dismiss")}
              >
                {c.dismiss}
              </button>
            )}
            {can && bench.status === "active" && (
              <button
                ref={runButton}
                type="button"
                className={`btn primary sm${running ? " on" : ""}`}
                aria-expanded={running}
                disabled={bench.cases.length === 0}
                onClick={() => setRunning((v) => !v)}
              >
                {c.run}
              </button>
            )}
          </>
        )
      }
    >
      <div className="column page wide bm-page">
        {!data && one.loading && <Loader kind="shimmer" label={c.loading} rows={4} title />}
        {!data && one.error && (
          <ReadFailed status={one.status} error={one.error} onRetry={one.reload} missing />
        )}
        {data && bench && (
          <>
            <div className="lede">
              <p className="small">
                <a href={benchPaths.list(orgId)}>{c.back}</a>
              </p>
              <h1>{bench.name}</h1>
              <p className="lede-line">
                {bench.origin === "auto"
                  ? c.ledeAuto(bench.cases.length)
                  : c.ledeHand(bench.createdByName || bench.createdBy)}
              </p>
              {!can && <p className="small muted">{c.leadsOnly}</p>}
            </div>
            {bench.status === "dismissed" && (
              <div className="bm-dismissed" role="status">
                <p>{c.dismissedLine}</p>
                {can && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    aria-label={c.restoreLabel(bench.name)}
                    onClick={() => act("restore")}
                  >
                    {c.restore}
                  </button>
                )}
              </div>
            )}
            {running && (
              <RunPanel
                orgId={orgId}
                userId={userId}
                bench={bench}
                settings={data}
                onClose={closeRun}
                onStarted={() => {
                  closeRun();
                  one.reload();
                }}
              />
            )}
            <Trend runs={runs} />
            <RunsTable
              orgId={orgId}
              userId={userId}
              bench={bench}
              runs={runs}
              can={can}
              picked={picked}
              onPick={togglePick}
              onChanged={one.reload}
            />
            {runId && (
              <RunDetail
                key={`${runId}:${vsId ?? ""}`}
                orgId={orgId}
                userId={userId}
                bench={bench}
                runs={runs}
                runId={runId}
                vsId={vsId}
              />
            )}
            <Cases orgId={orgId} userId={userId} bench={bench} can={can} onChanged={one.reload} />
            <Rubric
              orgId={orgId}
              userId={userId}
              bench={bench}
              can={can}
              judge={data.judge}
              onChanged={one.reload}
            />
            <p className="small muted bm-honest">{c.honest}</p>
          </>
        )}
      </div>
    </Shell>
  );
}

// ---- starting a run -------------------------------------------------------------------------

function RunPanel({
  orgId,
  userId,
  bench,
  settings,
  onClose,
  onStarted,
}: {
  orgId: string;
  userId: string;
  bench: Bench;
  settings: BenchSettings;
  onClose: () => void;
  onStarted: () => void;
}) {
  const keyOf = (provider: string | null) => provider ?? "";
  const [on, setOn] = useState<string[]>([""]);
  const [models, setModels] = useState<Record<string, string>>({});
  const [skills, setSkills] = useState<"with" | "without" | "both">("with");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => first.current?.focus(), []);
  const flags = skills === "both" ? [true, false] : [skills === "with"];
  const targets: RunTarget[] = settings.targets
    .filter((t) => on.includes(keyOf(t.provider)))
    .flatMap((t) =>
      flags.map((s) => ({
        provider: t.provider,
        model: t.provider ? (models[t.provider] ?? "").trim() : "",
        skills: s,
      })),
    );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (targets.length === 0) return setError(c.pickOne);
    if (targets.length > settings.maxTargets) return setError(c.tooMany(settings.maxTargets));
    setBusy(true);
    setError(null);
    benchmarksApi
      .start(orgId, userId, bench.id, targets)
      .then((res) => {
        toast(c.started(res.runs.length));
        onStarted();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  return (
    <form
      className="bm-runpanel"
      aria-label={c.runTitle}
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <h2>{c.runTitle}</h2>
      <fieldset>
        <legend>{c.runOn}</legend>
        {settings.targets.map((t, i) => {
          const key = keyOf(t.provider);
          return (
            <div className="bm-target" key={key}>
              <label className="check">
                <input
                  ref={i === 0 ? first : undefined}
                  type="checkbox"
                  checked={on.includes(key)}
                  onChange={(e) =>
                    setOn((was) =>
                      e.target.checked ? [...was, key] : was.filter((x) => x !== key),
                    )
                  }
                />
                <span>
                  {t.provider
                    ? c.targetProvider(t.label || t.provider, t.model)
                    : c.targetDefault(t.model)}
                </span>
              </label>
              {t.provider && on.includes(key) && (
                <label className="bm-modelid">
                  <span className="small muted">{c.modelId(t.label || t.provider)}</span>
                  <input
                    className="mono"
                    type="text"
                    value={models[t.provider] ?? ""}
                    placeholder={t.model}
                    aria-describedby={`${id}-hint`}
                    onChange={(e) =>
                      setModels((was) => ({ ...was, [t.provider as string]: e.target.value }))
                    }
                  />
                </label>
              )}
            </div>
          );
        })}
        <p className="small muted" id={`${id}-hint`} hidden={settings.targets.length < 2}>
          {c.modelIdHint}
        </p>
      </fieldset>
      <fieldset>
        <legend>{c.skillsLegend}</legend>
        {(
          [
            ["with", c.skillsWith],
            ["without", c.skillsWithout],
            ["both", c.skillsBoth],
          ] as const
        ).map(([value, label]) => (
          <label className="check" key={value}>
            <input
              type="radio"
              name={`${id}-skills`}
              checked={skills === value}
              onChange={() => setSkills(value)}
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <ul className="bm-notes small muted">
        <li>{settings.shell ? c.noteShell : c.noteNoShell}</li>
        {bench.rubric.length > 0 && <li>{settings.judge ? c.noteJudge : c.noteNoJudge}</li>}
        <li>{c.notePolicy(settings.ceiling.turns, compactTokens(settings.ceiling.tokens))}</li>
      </ul>
      {error && (
        <p className="bm-error" role="alert">
          {error}
        </p>
      )}
      <div className="bm-actions">
        <button type="submit" className="btn primary sm" disabled={busy}>
          {c.start(targets.length)}
        </button>
        <button type="button" className="btn ghost sm" onClick={onClose}>
          {c.cancel}
        </button>
      </div>
    </form>
  );
}

// ---- the chart --------------------------------------------------------------------------------

/** The two series colours of the app's charts, then ink for anything past two models. */
const SERIES = ["var(--chart-in)", "var(--chart-out)", "var(--ink-2)", "var(--ink-3)"];
const DASH = ["", "", "5 3", "2 3"];

/**
 * Pass rate and tokens over the finished runs, oldest first: one line per model in each of two
 * small panels that share the run axis. A filled point had the team's skills, a hollow one did
 * not. Plain SVG on the chart tokens; the runs table under it is its table twin.
 */
function Trend({ runs }: { runs: BenchRun[] }) {
  const id = useId();
  const [at, setAt] = useState<string | null>(null);
  const { series, count } = useMemo(() => trendOf(runs), [runs]);
  const all = series.flatMap((s) => s.points.map((p) => ({ ...p, model: s.model })));
  const latest = all.reduce<(typeof all)[number] | null>(
    (best, p) => (!best || p.at > best.at ? p : best),
    null,
  );
  const latestRun = latest ? runs.find((r) => r.id === latest.runId) : undefined;
  // A phone draws the same chart on a narrower canvas, so its labels stay a readable size.
  const phone = useMediaQuery(PHONE_QUERY);
  const w = phone ? 340 : 560;
  const h = 148;
  const padL = 44;
  const padR = 12;
  const padT = 28;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const x = (i: number) => padL + (count > 1 ? (i / (count - 1)) * plotW : plotW / 2);
  const tokenMax = niceCeil(Math.max(...all.map((p) => p.tokens), 1));
  const panels = [
    {
      key: "pass",
      label: c.trendPass,
      max: 1,
      value: (p: (typeof all)[number]) => p.passRate,
      tick: (v: number) => percent(v),
    },
    {
      key: "tokens",
      label: c.trendTokens,
      max: tokenMax,
      value: (p: (typeof all)[number]) => p.tokens,
      tick: (v: number) => compactTokens(v),
    },
  ];
  const cur = at ? (all.find((p) => p.runId === at) ?? null) : null;
  return (
    <figure className="chart wide bm-trend" aria-labelledby={`${id}-t`}>
      <figcaption className="chart-head">
        <span className="chart-title" id={`${id}-t`}>
          {c.trendTitle}
          {series.length > 0 && (
            <span className="chart-legend">
              {series.map((s, i) => (
                <span key={s.model} className="bm-key">
                  <svg width="18" height="10" aria-hidden="true">
                    <line
                      x1="1"
                      x2="17"
                      y1="5"
                      y2="5"
                      stroke={SERIES[i % SERIES.length]}
                      strokeWidth="2"
                      strokeDasharray={DASH[i % DASH.length]}
                    />
                  </svg>
                  <span className="mono">{s.model}</span>
                </span>
              ))}
              <span className="bm-key">
                <svg width="10" height="10" aria-hidden="true">
                  <circle cx="5" cy="5" r="3.5" fill="var(--ink-2)" />
                </svg>
                {c.trendFilled}
              </span>
              <span className="bm-key">
                <svg width="10" height="10" aria-hidden="true">
                  <circle
                    cx="5"
                    cy="5"
                    r="3"
                    fill="var(--surface)"
                    stroke="var(--ink-2)"
                    strokeWidth="1.5"
                  />
                </svg>
                {c.trendHollow}
              </span>
            </span>
          )}
        </span>
      </figcaption>
      {count === 0 ? (
        <p className="muted small">{c.trendEmpty}</p>
      ) : (
        <>
          <div className="bm-panels">
            {panels.map((panel) => {
              const y = (v: number) => padT + plotH - (v / panel.max) * plotH;
              return (
                <svg
                  key={panel.key}
                  className="area bm-panel"
                  viewBox={`0 0 ${w} ${h}`}
                  role="img"
                  aria-label={`${panel.label}. ${c.trendDesc(count)}`}
                >
                  <text x={0} y={12} className="tick name">
                    {panel.label}
                  </text>
                  {[0, panel.max / 2, panel.max].map((t) => (
                    <g key={t}>
                      <line
                        x1={padL}
                        x2={w - padR}
                        y1={y(t)}
                        y2={y(t)}
                        stroke={t === 0 ? "var(--ink-3)" : "var(--line)"}
                        strokeWidth="1"
                      />
                      <text x={padL - 6} y={y(t) + 4} textAnchor="end" className="tick">
                        {panel.tick(t)}
                      </text>
                    </g>
                  ))}
                  {series.map((s, i) => (
                    <g key={s.model}>
                      <path
                        d={s.points
                          .map(
                            (p, n) =>
                              `${n ? "L" : "M"}${x(p.at).toFixed(1)} ${y(panel.value({ ...p, model: s.model })).toFixed(1)}`,
                          )
                          .join(" ")}
                        fill="none"
                        stroke={SERIES[i % SERIES.length]}
                        strokeWidth="2"
                        strokeDasharray={DASH[i % DASH.length]}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                      {s.points.map((p) => (
                        <circle
                          key={p.runId}
                          className="bm-point"
                          cx={x(p.at)}
                          cy={y(panel.value({ ...p, model: s.model }))}
                          r={at === p.runId ? 6 : 4.5}
                          fill={p.skills ? SERIES[i % SERIES.length] : "var(--surface)"}
                          stroke={p.skills ? "var(--surface)" : SERIES[i % SERIES.length]}
                          strokeWidth="2"
                          onPointerEnter={() => setAt(p.runId)}
                          onPointerLeave={() => setAt(null)}
                        />
                      ))}
                    </g>
                  ))}
                </svg>
              );
            })}
          </div>
          <p className="chart-reading small" aria-live="polite">
            {cur
              ? c.trendPoint(
                  whenOf(cur.when),
                  cur.model,
                  cur.skills,
                  percent(cur.passRate),
                  formatTokens(cur.tokens),
                )
              : latest && latestRun
                ? c.trendReading(
                    latest.model,
                    latestRun.summary.passed,
                    latestRun.summary.finished,
                    formatTokens(latest.tokens),
                  )
                : ""}
          </p>
        </>
      )}
    </figure>
  );
}

// ---- the runs ---------------------------------------------------------------------------------

function RunsTable({
  orgId,
  userId,
  bench,
  runs,
  can,
  picked,
  onPick,
  onChanged,
}: {
  orgId: string;
  userId: string;
  bench: Bench;
  runs: BenchRun[];
  can: boolean;
  picked: string[];
  onPick: (id: string) => void;
  onChanged: () => void;
}) {
  const cancel = (run: BenchRun) => {
    benchmarksApi
      .cancel(orgId, userId, run.id)
      .then(() => {
        toast(c.cancelling);
        onChanged();
      })
      .catch((e: unknown) => toast(`${c.actionFailed("cancel it")}: ${messageOf(e)}`));
  };
  const newest = [...runs].reverse();
  const [a, b] = picked;
  return (
    <section className="group" aria-label={c.runs}>
      <div className="bm-group-head">
        <h2>
          {c.runs} <span className="tnum n">{runs.length}</span>
        </h2>
        {runs.filter((r) => r.status === "done").length > 1 && (
          <p className="small muted">
            {a && b ? (
              <a className="btn sm" href={benchPaths.run(orgId, bench.id, b, a)}>
                {c.compare}
              </a>
            ) : (
              c.compareHint
            )}
          </p>
        )}
      </div>
      {runs.length === 0 ? (
        <p className="muted small">{c.runsEmpty}</p>
      ) : (
        <div className="bm-tablewrap">
          <table className="bm-runs">
            <thead>
              <tr>
                <th scope="col">{c.colWhen}</th>
                <th scope="col">{c.colModel}</th>
                <th scope="col">{c.colSkills}</th>
                <th scope="col" className="num">
                  {c.colPassed}
                </th>
                <th scope="col" className="num">
                  {c.colFiles}
                </th>
                <th scope="col">{c.colTests}</th>
                <th scope="col">{c.colRubric}</th>
                <th scope="col" className="num">
                  {c.colTokens}
                </th>
                <th scope="col" className="num">
                  {c.colWaited}
                </th>
                <th scope="col">
                  <span className="sr-only">{c.colActions}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {newest.map((r) => {
                const s = r.summary;
                const when = whenOf(r.startedAt);
                const going = runOpen(r);
                const scored = r.status === "done";
                return (
                  <tr key={r.id} data-status={r.status}>
                    <td data-label={c.colWhen}>{when}</td>
                    <td data-label={c.colModel} className="mono">
                      {modelOf(r)}
                    </td>
                    <td data-label={c.colSkills}>{skillsWord(r.target.skills)}</td>
                    {going || !scored ? (
                      <td colSpan={6} className="bm-state" data-label="">
                        {r.status === "queued" ? (
                          c.queued
                        ) : r.status === "running" ? (
                          <>
                            <progress max={s.cases} value={s.finished} aria-label={c.runs} />
                            <span>{c.progress(s.finished, s.cases)}</span>
                          </>
                        ) : (
                          <>
                            {r.status === "cancelled" ? c.cancelled : c.stopped}
                            {r.note && r.status !== "cancelled" ? `: ${r.note}` : ""}
                          </>
                        )}
                      </td>
                    ) : (
                      <>
                        <td data-label={c.colPassed} className="num tnum">
                          <b>{c.passedOf(s.passed, s.finished)}</b>
                        </td>
                        <td data-label={c.colFiles} className="num tnum">
                          {score(s.filesMatched)}
                        </td>
                        <td data-label={c.colTests}>{c.testsLine(s.tests)}</td>
                        <td data-label={c.colRubric}>{c.rubricLine(s.rubric)}</td>
                        <td data-label={c.colTokens} className="num tnum">
                          {formatTokens(s.tokens)}
                        </td>
                        <td data-label={c.colWaited} className="num tnum">
                          {s.waited}
                        </td>
                      </>
                    )}
                    <td className="bm-rowactions">
                      {scored && (
                        <>
                          <label className="check" title={c.compareWith(when, modelOf(r))}>
                            <input
                              type="checkbox"
                              checked={picked.includes(r.id)}
                              aria-label={c.compareWith(when, modelOf(r))}
                              onChange={() => onPick(r.id)}
                            />
                          </label>
                          <a
                            className="btn ghost sm"
                            href={benchPaths.run(orgId, bench.id, r.id)}
                            aria-label={c.openRun(when, modelOf(r))}
                          >
                            {c.open}
                          </a>
                        </>
                      )}
                      {going && can && (
                        <button
                          type="button"
                          className="btn ghost sm"
                          aria-label={c.cancelRunLabel(when)}
                          onClick={() => cancel(r)}
                        >
                          {c.cancelRun}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---- one run, or two side by side -------------------------------------------------------------

function RunDetail({
  orgId,
  userId,
  bench,
  runs,
  runId,
  vsId,
}: {
  orgId: string;
  userId: string;
  bench: Bench;
  runs: BenchRun[];
  runId: string;
  vsId: string | null;
}) {
  const statusOf = (id: string | null) => runs.find((r) => r.id === id)?.status ?? "";
  const a = useFetch(
    () => benchmarksApi.run(orgId, userId, runId),
    `${orgId}:${runId}:${statusOf(runId)}`,
  );
  const b = useFetch(
    vsId ? () => benchmarksApi.run(orgId, userId, vsId) : null,
    `${orgId}:${vsId ?? ""}:${statusOf(vsId)}`,
  );
  const head = useRef<HTMLHeadingElement>(null);
  // Opened from a row far up the page: the detail is brought into view and takes the focus.
  useEffect(() => {
    head.current?.focus();
    head.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }, []);
  const run = a.data?.run ?? null;
  const other = b.data?.run ?? null;
  const nameOf = (r: BenchRun) => c.runName(modelOf(r), r.target.skills, whenOf(r.startedAt));
  const compared = run && other ? compareRuns(run, other) : null;
  return (
    <section className="group bm-detail" aria-label={vsId ? c.compareTitle : c.detailTitle}>
      <div className="bm-group-head">
        <h2 ref={head} tabIndex={-1}>
          {vsId ? c.compareTitle : c.detailTitle}
        </h2>
        <a className="btn ghost sm" href={benchPaths.one(orgId, bench.id)}>
          {c.close}
        </a>
      </div>
      {(a.loading && !run) || (vsId && b.loading && !other) ? (
        <Loader kind="shimmer" label={c.reading} rows={3} />
      ) : !run || (vsId && !other) ? (
        <p className="muted" role="alert">
          {c.runGone}
        </p>
      ) : (
        <>
          <p className="bm-versus">
            <b>{nameOf(run)}</b> <span className="muted">{c.against}</span>{" "}
            <b>{other ? nameOf(other) : c.approved}</b>
          </p>
          <ol className="bm-cases">
            {bench.cases.map((k, i) => {
              const mine = run.cases.find((x) => x.caseId === k.id) ?? null;
              const theirs = other?.cases.find((x) => x.caseId === k.id) ?? null;
              if (!mine && !theirs) return null;
              return (
                <li key={k.id}>
                  <CaseDetail
                    kase={k}
                    label={c.caseOf(i + 1, bench.cases.length)}
                    a={mine}
                    b={theirs}
                    versus={Boolean(other)}
                    differs={compared?.find((x) => x.caseId === k.id)?.files ?? null}
                  />
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

function verdictOf(r: CaseResult | null): { word: string; tone: string } {
  if (!r || r.status === "cancelled" || r.passed === null)
    return { word: r?.status === "cancelled" ? c.cancelled : c.notScored, tone: "" };
  if (r.status === "error") return { word: c.errorCase, tone: "bad" };
  return r.passed ? { word: c.passed, tone: "ok" } : { word: c.failedCase, tone: "bad" };
}

function CaseDetail({
  kase,
  label,
  a,
  b,
  versus,
  differs,
}: {
  kase: BenchCase;
  label: string;
  a: CaseResult | null;
  b: CaseResult | null;
  versus: boolean;
  differs: { path: string; a: FileScore | null; b: FileScore | null; differs: boolean }[] | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const sides = versus ? [a, b] : [a];
  const cell = (r: CaseResult | null, read: (r: CaseResult) => ReactNode) =>
    r ? read(r) : <span className="muted">{c.notScored}</span>;
  const rows: [string, (r: CaseResult) => ReactNode][] = [
    [c.numFiles, (r) => <span className="tnum">{score(r.filesMatched)}</span>],
    [
      c.numTests,
      (r) => (
        <>
          {c.tests[r.tests] ?? r.tests}
          {r.tests === "not_run" && r.testsNote && (
            <span className="small muted"> · {r.testsNote}</span>
          )}
        </>
      ),
    ],
    [c.numPlan, (r) => c.plan[r.planFirst] ?? r.planFirst],
    [
      c.numWaited,
      (r) => (
        <>
          <span className="tnum">{r.waited}</span>
          <span className="small muted"> · {c.waitedSource(kase.expect.waited)}</span>
        </>
      ),
    ],
    [
      c.numTokens,
      (r) => (
        <>
          <span className="tnum">{formatTokens(r.tokens)}</span>
          <span className="small muted">
            {" "}
            · {c.tokensSource(formatTokens(kase.expect.tokens))}
            {r.judgeTokens > 0 ? ` ${c.judgeTokens(formatTokens(r.judgeTokens))}` : ""}
          </span>
        </>
      ),
    ],
    [c.numTime, (r) => <span className="tnum">{wallOf(r.wallMs)}</span>],
  ];
  const files = differs
    ? differs
    : (a?.files ?? []).map((f) => ({ path: f.path, a: f, b: null, differs: true }));
  const fileWord = (f: FileScore | null) =>
    !f?.present ? c.fileMissing : f.similarity === null ? c.fileThere : score(f.similarity);
  return (
    <article className="bm-case" aria-label={label}>
      <header>
        <p className="small muted">{label}</p>
        <h3>{kase.task.directive}</h3>
        <p className="bm-verdicts">
          {sides.map((r, i) => {
            const v = verdictOf(r);
            return (
              <span key={i === 0 ? "a" : "b"} className={`bm-verdict ${v.tone}`}>
                {v.word}
              </span>
            );
          })}
        </p>
      </header>
      <table className="bm-numbers">
        {versus && (
          <thead>
            <tr>
              <td />
              <th scope="col">{c.sideFirst}</th>
              <th scope="col">{c.sideSecond}</th>
            </tr>
          </thead>
        )}
        <tbody>
          {rows.map(([name, read]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              {sides.map((r, i) => (
                <td key={i === 0 ? "a" : "b"}>{cell(r, read)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {sides.map((r, i) =>
        r && (r.rubric.length > 0 || r.refused.length > 0 || r.note) ? (
          <div className="bm-more" key={i === 0 ? "a" : "b"}>
            {versus && <p className="small muted">{i === 0 ? c.sideFirst : c.sideSecond}</p>}
            {r.note && <p className="small">{r.note}</p>}
            {r.rubric.length > 0 && (
              <ul className="bm-rubric-verdicts" aria-label={c.numRubric}>
                {r.rubric.map((l) => (
                  <li key={l.lineId}>
                    <span
                      className={`bm-verdict ${l.verdict === "pass" ? "ok" : l.verdict === "fail" ? "bad" : ""}`}
                    >
                      {c.rubricVerdict[l.verdict] ?? l.verdict}
                    </span>{" "}
                    {l.text}
                    {l.reason && <span className="small muted"> · {l.reason}</span>}
                  </li>
                ))}
              </ul>
            )}
            {r.refused.length > 0 && (
              <ul className="bm-refused" aria-label={c.refusedTitle}>
                {[...new Set(r.refused.map((x) => c.refusedLine(x.tool, x.what)))].map((line) => (
                  <li key={line}>
                    <b>{c.refusedTitle}</b> <span className="mono">{line}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null,
      )}
      <ul className="bm-files" aria-label={c.filesTitle}>
        {files.map((f) => {
          const expected = kase.expect.files.find((x) => x.path === f.path);
          const shown = open === f.path;
          return (
            <li key={f.path}>
              <div className="bm-file">
                <span className="mono path">{f.path}</span>
                <span className="tnum small">
                  {fileWord(f.a)}
                  {versus && ` · ${fileWord(f.b)}`}
                </span>
                {expected?.withheld === "private" ? (
                  <span className="small muted">{c.fileWithheld}</span>
                ) : versus && !f.differs ? (
                  <span className="small muted">{c.fileSame}</span>
                ) : (
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-expanded={shown}
                    aria-label={shown ? c.hideDiff(f.path) : c.showDiff(f.path)}
                    onClick={() => setOpen(shown ? null : f.path)}
                  >
                    {shown ? c.hideDiffShort : c.showDiffShort}
                  </button>
                )}
              </div>
              {shown && (
                <FileDiff
                  label={versus ? c.diffBetween(f.path) : c.diffAgainstApproved(f.path)}
                  before={versus ? (f.a?.content ?? null) : (expected?.content ?? null)}
                  after={versus ? (f.b?.content ?? null) : (f.a?.content ?? null)}
                  beforeThere={versus ? Boolean(f.a?.present) : true}
                  afterThere={versus ? Boolean(f.b?.present) : Boolean(f.a?.present)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {sides.map((r, i) =>
        r && r.extraFiles.length > 0 ? (
          <p className="small muted" key={i === 0 ? "a" : "b"}>
            {versus ? `${i === 0 ? c.sideFirst : c.sideSecond}. ` : ""}
            {c.extra(r.extraFiles.join(", "))}
          </p>
        ) : null,
      )}
    </article>
  );
}

/** A unified line diff, drawn as the Work panel draws one: both numbers, the sign, the text. */
function FileDiff({
  label,
  before,
  after,
  beforeThere,
  afterThere,
}: {
  label: string;
  before: string | null;
  after: string | null;
  beforeThere: boolean;
  afterThere: boolean;
}) {
  // A file that is there but whose text was not kept cannot be shown line by line.
  if ((beforeThere && before === null) || (afterThere && after === null))
    return <p className="small muted bm-diffnote">{c.diffUnkept}</p>;
  const diff = lineDiff(before, after);
  if (diff.tooLarge) return <p className="small muted bm-diffnote">{c.diffTooLarge}</p>;
  if (diff.hunks.length === 0) return <p className="small muted bm-diffnote">{c.diffNone}</p>;
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable from the keyboard
    <section className="bm-diff" aria-label={label} tabIndex={0}>
      <table>
        <caption className="sr-only">{label}</caption>
        <tbody>
          {diff.hunks.map((h) => (
            <HunkRows key={`${h.aStart}:${h.bStart}`} h={h} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function HunkRows({ h }: { h: ReturnType<typeof lineDiff>["hunks"][number] }) {
  return (
    <>
      <tr className="hunk">
        <td colSpan={4} className="mono">
          {c.hunk(h.aStart, h.aLines, h.bStart, h.bLines)}
        </td>
      </tr>
      {h.lines.map((l) => (
        <tr key={`${l.kind}:${l.a ?? ""}:${l.b ?? ""}`} className={l.kind}>
          <td className="no mono">{l.a ?? ""}</td>
          <td className="no mono">{l.b ?? ""}</td>
          <td className="sign mono">
            {l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}
            {l.kind !== "same" && (
              <span className="sr-only">{l.kind === "add" ? c.lineAdded : c.lineRemoved}</span>
            )}
          </td>
          <td className="text">
            <code>{l.text || " "}</code>
          </td>
        </tr>
      ))}
    </>
  );
}

// ---- the cases and the rubric -----------------------------------------------------------------

function Cases({
  orgId,
  userId,
  bench,
  can,
  onChanged,
}: {
  orgId: string;
  userId: string;
  bench: Bench;
  can: boolean;
  onChanged: () => void;
}) {
  const remove = (k: BenchCase) => {
    benchmarksApi
      .removeCase(orgId, userId, bench.id, k.id)
      .then(() => {
        toast(c.caseRemoved);
        onChanged();
      })
      .catch((e: unknown) => toast(`${c.actionFailed("remove it")}: ${messageOf(e)}`));
  };
  return (
    <section className="group" aria-label={c.cases}>
      <div className="bm-group-head">
        <h2>
          {c.cases} <span className="tnum n">{bench.cases.length}</span>
        </h2>
        <p className="small muted">{c.casesLine}</p>
      </div>
      {bench.cases.length === 0 ? (
        <p className="muted small">{c.noCases}</p>
      ) : (
        <ul className="bm-list">
          {bench.cases.map((k) => {
            const title = k.source.sessionTitle || k.source.sessionId;
            return (
              <li className="bm-row" key={k.id}>
                <div className="bm-row-main">
                  <p className="name">{k.task.directive}</p>
                  <p className="small muted">
                    {k.source.open ? (
                      <a
                        href={benchPaths.session(k.source.projectId, k.source.sessionId)}
                        aria-label={c.openSession(title)}
                      >
                        {c.fromSession(title)}
                      </a>
                    ) : k.source.sessionTitle ? (
                      c.fromGone
                    ) : (
                      c.fromHidden
                    )}
                    {" · "}
                    {c.caseFiles(k.start.files.length, k.expect.files.length)}
                    {k.task.planFirst ? ` · ${c.casePlanFirst}` : ""}
                    {" · "}
                    {k.addedBy === "watcher"
                      ? c.addedByWatcher
                      : c.addedBy(k.addedByName || k.addedBy)}
                  </p>
                  <p className="small muted">
                    {k.expect.test ? (
                      <>
                        {c.caseTest}:{" "}
                        <code className="mono">
                          {[k.expect.test.command, ...k.expect.test.args].join(" ")}
                        </code>
                      </>
                    ) : (
                      c.caseNoTest
                    )}
                    {" · "}
                    <span className="mono">{k.expect.files.map((f) => f.path).join(", ")}</span>
                  </p>
                </div>
                {can && (
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={c.removeCaseLabel(k.task.directive)}
                    onClick={() => remove(k)}
                  >
                    {c.removeCase}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Rubric({
  orgId,
  userId,
  bench,
  can,
  judge,
  onChanged,
}: {
  orgId: string;
  userId: string;
  bench: Bench;
  can: boolean;
  judge: boolean;
  onChanged: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();
  const save = (lines: string[], then?: () => void) => {
    setBusy(true);
    benchmarksApi
      .edit(orgId, userId, bench.id, { rubric: lines })
      .then(() => {
        toast(c.rubricSaved);
        then?.();
        onChanged();
      })
      .catch((e: unknown) => toast(`${c.actionFailed("save the rubric")}: ${messageOf(e)}`))
      .finally(() => setBusy(false));
  };
  const lines = bench.rubric.map((l) => l.text);
  return (
    <section className="group" aria-label={c.rubric}>
      <div className="bm-group-head">
        <h2>
          {c.rubric} <span className="tnum n">{lines.length}</span>
        </h2>
        <p className="small muted">
          {c.rubricWhat} {!judge && lines.length > 0 ? c.rubricSkipped : ""}
        </p>
      </div>
      {lines.length === 0 ? (
        <p className="muted small">{c.rubricEmpty}</p>
      ) : (
        <ul className="bm-list">
          {bench.rubric.map((l) => (
            <li className="bm-row" key={l.id}>
              <p className="bm-row-main">{l.text}</p>
              {can && (
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={busy}
                  aria-label={c.rubricRemove(l.text)}
                  onClick={() => save(lines.filter((t) => t !== l.text))}
                >
                  {c.removeCase}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {can && (
        <form
          className="bm-rubric-add"
          onSubmit={(e) => {
            e.preventDefault();
            const line = text.trim();
            if (line) save([...lines, line], () => setText(""));
          }}
        >
          <label htmlFor={`${id}-line`} className="sr-only">
            {c.rubricAdd}
          </label>
          <input
            id={`${id}-line`}
            type="text"
            value={text}
            maxLength={300}
            placeholder={c.rubricPlaceholder}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="btn sm" disabled={busy || !text.trim()}>
            {c.rubricAddButton}
          </button>
        </form>
      )}
    </section>
  );
}
