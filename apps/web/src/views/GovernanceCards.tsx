/**
 * Governance outside the audit page (docs/26_governance.md):
 *
 * - `SpendCard`: Settings, Workspace, "Spend limits". An admin sets the workspace's caps, the
 *   default per person, a person's own and a provider's, and reads this period's use against
 *   each. Anyone else reads their own use against their own limit.
 * - `DataCard`: Settings, Workspace, "Data". Export the workspace, the retention setting with
 *   a plain sentence of what will be deleted and when the next sweep runs, and the way to the
 *   audit trail for those who may read it.
 * - `SpendWatch`: the team page's line of who is near or over a limit.
 * - `DeleteSession`: a session's Details, for an admin: delete it now, with its id typed.
 */
import { compactTokens } from "@henosis/kernel";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useFetch, type Workspace } from "../api.js";
import { copy } from "../copy.js";
import {
  auditHref,
  type Cap,
  type CapUse,
  capTone,
  governanceApi,
  nearOrOver,
  parseTokens,
  type RetentionView,
  type SpendPolicy,
  type SpendView,
  tokensField,
} from "../governance.js";
import type { Identity } from "../identity.js";
import { navigate, paths } from "../router.js";
import { SpendRing } from "../SpendRing.js";
import { Avatar, Icon, Loader, toast } from "../ui.js";
import { LIST_PAGE, ListFilter, ListPager, useServerList } from "./ListTools.js";

const c = copy.governance;

/** A ledger with a line under it: spend. */
const SPEND_ICON = "M3 13h10M4.5 10.5v-3M8 10.5v-6M11.5 10.5V6";
/** A box with a lid: what the workspace keeps. */
const DATA_ICON = "M2.5 5h11v7.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM2 3h12v2H2zM6.5 8h3";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The app's spend ring at row size, then "360 of 2M today" and the state when there is one. */
export function CapMeter({
  use,
  period,
  what,
}: {
  use: CapUse;
  period: "day" | "month";
  what: string;
}) {
  const tone = capTone(use);
  return (
    <span className="gov-meter" data-tone={tone}>
      {use.limit !== null && (
        <SpendRing
          size="row"
          input={use.used}
          output={0}
          budget={use.limit}
          what={c.meterWhat(what, period)}
        />
      )}
      <span className="tnum figures">
        {c.usedOf(
          compactTokens(use.used),
          use.limit === null ? null : compactTokens(use.limit),
          period,
        )}
      </span>
      {tone === "near" && <span className="small state">{c.near}</span>}
      {tone === "over" && <span className="small state">{c.over}</span>}
    </span>
  );
}

type Draft = Record<string, string>;

const key = (scope: string, period: "day" | "month") => `${scope}|${period}`;

/** The limits as the fields hold them: one text per scope and period. */
function draftOf(
  policy: SpendPolicy,
  people: SpendView["people"],
  providers: SpendView["providers"],
): Draft {
  const d: Draft = {};
  const put = (scope: string, cap: Cap | undefined) => {
    d[key(scope, "day")] = tokensField(cap?.day ?? null);
    d[key(scope, "month")] = tokensField(cap?.month ?? null);
  };
  put("workspace", policy.workspace);
  put("person", policy.person);
  for (const p of people) put(`people:${p.id}`, policy.people[p.id]);
  for (const p of providers) put(`providers:${p.provider}`, policy.providers[p.provider]);
  return d;
}

export function SpendCard({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const me = identity.userId;
  const org = workspace.id;
  const [view, setView] = useState<SpendView | null>(null);
  // The people a page at a time, filtered by name or id on the server (ListTools.tsx). Each
  // answer carries the limits and the workspace's use too, so the card is one request.
  const pageOf = (v: SpendView) => ({
    rows: v.people,
    matched: v.peopleMatched ?? v.people.length,
    total: v.peopleTotal ?? v.people.length,
  });
  const loaded = useServerList(
    (q, offset, limit) =>
      governanceApi.spend(me, org, { q, offset, limit }).then((res) => {
        setView(res.spend);
        return pageOf(res.spend);
      }),
    `spend:${me}:${org}`,
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  /** What the server said of each field: a field that differs from it was typed in. */
  const base = useRef<Draft>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  const errorId = useId();
  const card = useRef<HTMLDivElement>(null);
  // The fields follow what the server holds until the person types. Another page of people
  // brings its own fields and leaves what was typed on the pages before it.
  useEffect(() => {
    if (!view?.canManage) return;
    const fresh = draftOf(view.policy, view.people, view.providers);
    const was = base.current;
    setDraft((d) => {
      const next: Draft = { ...(d ?? {}) };
      for (const [k, v] of Object.entries(fresh))
        if (next[k] === undefined || next[k] === was[k]) next[k] = v;
      return next;
    });
    base.current = { ...was, ...fresh };
  }, [view]);

  const head = (
    <h3>
      <Icon d={SPEND_ICON} size={14} />
      {view && !view.canManage ? c.yourSpend : c.spendTitle}
    </h3>
  );
  if (!view)
    return (
      <div className="ws-card gov-card" id={`spend-${org}`}>
        {head}
        {loaded.error ? (
          <p className="row">
            <span className="small danger grow" role="alert">
              {c.spendLoadError}
            </span>
            <button type="button" className="btn sm" onClick={loaded.reload}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small gov-loading">
            <Loader kind="orbit" label={c.spendReading} />
            {c.spendReading}
          </p>
        )}
      </div>
    );

  if (!view.canManage)
    return (
      <div className="ws-card gov-card" id={`spend-${org}`}>
        {head}
        <dl className="gov-mine">
          <div>
            <dt>{c.today}</dt>
            <dd>
              <CapMeter use={view.mine.day} period="day" what={identity.name} />
            </dd>
          </div>
          <div>
            <dt>{c.thisMonth}</dt>
            <dd>
              <CapMeter use={view.mine.month} period="month" what={identity.name} />
            </dd>
          </div>
        </dl>
        <p className="small muted">
          {c.yourLine} {c.periodLine(view.day, view.month)}
        </p>
      </div>
    );

  const d = draft ?? draftOf(view.policy, view.people, view.providers);
  const field = (scope: string, period: "day" | "month", who: string) => {
    const k = key(scope, period);
    return (
      <input
        className="input tnum gov-limit"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        placeholder={scope.startsWith("people:") ? c.defaultLimit : c.noLimit}
        aria-label={c.limitLabel(who, period)}
        aria-invalid={bad === k ? true : undefined}
        aria-describedby={bad === k ? errorId : undefined}
        data-limit={k}
        value={d[k] ?? ""}
        onChange={(e) => {
          setDraft({ ...d, [k]: e.target.value });
          if (bad === k) {
            setBad(null);
            setError(null);
          }
        }}
      />
    );
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const cap = (scope: string): Cap | undefined => {
      const day = parseTokens(d[key(scope, "day")] ?? "");
      const month = parseTokens(d[key(scope, "month")] ?? "");
      const wrong =
        day === undefined ? key(scope, "day") : month === undefined ? key(scope, "month") : null;
      if (wrong) {
        setBad(wrong);
        setError(c.limitInvalid);
        card.current?.querySelector<HTMLElement>(`[data-limit='${CSS.escape(wrong)}']`)?.focus();
        return undefined;
      }
      return { day: day ?? null, month: month ?? null };
    };
    const workspaceCap = cap("workspace");
    const personCap = workspaceCap && cap("person");
    if (!workspaceCap || !personCap) return;
    // Only the people whose fields were typed in are sent, on this page or one before it:
    // everybody else's limit stays as it is.
    const peopleChanges: Record<string, Cap> = {};
    const typed = new Set<string>();
    for (const k of Object.keys(d))
      if (k.startsWith("people:") && d[k] !== base.current[k])
        typed.add(k.slice("people:".length, k.lastIndexOf("|")));
    for (const id of typed) {
      const own = cap(`people:${id}`);
      if (!own) return;
      peopleChanges[id] = own;
    }
    const providers: Record<string, Cap> = {};
    for (const p of view.providers) {
      const own = cap(`providers:${p.provider}`);
      if (!own) return;
      if (own.day !== null || own.month !== null) providers[p.provider] = own;
    }
    setBusy(true);
    setError(null);
    governanceApi
      .setSpend(
        me,
        org,
        { workspace: workspaceCap, person: personCap, peopleChanges, providers },
        { q: loaded.asked, offset: loaded.offset, limit: LIST_PAGE },
      )
      .then((res) => {
        // What was typed is what the server now holds: the fields start again from its answer.
        base.current = {};
        setDraft(null);
        setView(res.spend);
        loaded.show(pageOf(res.spend));
        toast(c.saved);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="ws-card gov-card" id={`spend-${org}`} ref={card}>
      {head}
      <p className="muted">{c.spendIntro}</p>
      <form className="gov-spend" noValidate onSubmit={save}>
        <div className="gov-grid">
          <span className="gov-colhead" aria-hidden="true" />
          <span className="gov-colhead" aria-hidden="true">
            {c.perDay}
          </span>
          <span className="gov-colhead" aria-hidden="true">
            {c.perMonth}
          </span>

          <span className="gov-who">
            <span className="name">{c.scopeWorkspace}</span>
            <span className="gov-use">
              <CapMeter use={view.workspace.day} period="day" what={c.scopeWorkspace} />
              <CapMeter use={view.workspace.month} period="month" what={c.scopeWorkspace} />
            </span>
          </span>
          {field("workspace", "day", c.scopeWorkspace)}
          {field("workspace", "month", c.scopeWorkspace)}

          <span className="gov-who">
            <span className="name">{c.scopePerson}</span>
            <span className="small muted">{c.scopePersonHint}</span>
          </span>
          {field("person", "day", c.scopePerson)}
          {field("person", "month", c.scopePerson)}
        </div>

        <h4>{c.people}</h4>
        <ListFilter list={loaded} what={copy.loose.spendPeople} />
        {loaded.total === 0 && !loaded.loading ? (
          <p className="small muted">{c.peopleEmpty}</p>
        ) : (
          <div className="gov-grid">
            {/* On a phone the column names at the top of the card are far away: said again here. */}
            <span className="gov-colhead again" aria-hidden="true">
              {c.perDay}
            </span>
            <span className="gov-colhead again" aria-hidden="true">
              {c.perMonth}
            </span>
            {loaded.rows.map((p) => (
              <PersonRow
                key={p.id}
                p={p}
                day={field(`people:${p.id}`, "day", p.name)}
                month={field(`people:${p.id}`, "month", p.name)}
              />
            ))}
          </div>
        )}
        <ListPager list={loaded} what={copy.loose.spendPeople} />

        {view.providers.length > 0 && (
          <>
            <h4>{c.providers}</h4>
            <div className="gov-grid">
              {view.providers.map((p) => {
                const label = copy.providers.label(p.provider);
                return (
                  <ProviderRow
                    key={p.provider}
                    label={label}
                    p={p}
                    day={field(`providers:${p.provider}`, "day", label)}
                    month={field(`providers:${p.provider}`, "month", label)}
                  />
                );
              })}
            </div>
          </>
        )}

        {error && (
          <p className="small danger" role="alert" id={errorId}>
            {error}
          </p>
        )}
        <p className="row gov-actions">
          <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
            {busy ? (
              <>
                <Loader kind="orbit" label={c.saving} />
                {c.saving}
              </>
            ) : (
              c.save
            )}
          </button>
          <span className="small muted">{c.periodLine(view.day, view.month)}</span>
        </p>
      </form>
    </div>
  );
}

function PersonRow({
  p,
  day,
  month,
}: {
  p: SpendView["people"][number];
  day: React.ReactNode;
  month: React.ReactNode;
}) {
  return (
    <>
      <span className="gov-who">
        <span className="name row">
          <Avatar id={p.id} name={p.name} />
          <span className="gov-name">
            {p.name}
            <span className="small muted">{p.own ? c.ownLimit : c.usesDefault}</span>
          </span>
        </span>
        <span className="gov-use">
          <CapMeter use={p.day} period="day" what={p.name} />
          <CapMeter use={p.month} period="month" what={p.name} />
        </span>
      </span>
      {day}
      {month}
    </>
  );
}

function ProviderRow({
  label,
  p,
  day,
  month,
}: {
  label: string;
  p: SpendView["providers"][number];
  day: React.ReactNode;
  month: React.ReactNode;
}) {
  return (
    <>
      <span className="gov-who">
        <span className="name">{label}</span>
        <span className="gov-use">
          <CapMeter use={p.day} period="day" what={label} />
          <CapMeter use={p.month} period="month" what={label} />
        </span>
      </span>
      {day}
      {month}
    </>
  );
}

/** "14:05 UTC" for the next sweep. */
function clockOf(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return c.utc(`${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`);
}

export function DataCard({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const me = identity.userId;
  const org = workspace.id;
  const loaded = useFetch(() => governanceApi.retention(me, org), `retention:${me}:${org}`);
  const standing = useFetch(() => governanceApi.standing(me, org), `standing:${me}:${org}`);
  const [saved, setSaved] = useState<RetentionView | null>(null);
  const view = saved ?? loaded.data?.retention ?? null;
  const [days, setDays] = useState<string | null>(null);
  const [busy, setBusy] = useState<"export" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const head = (
    <h3>
      <Icon d={DATA_ICON} size={14} />
      {c.dataTitle}
    </h3>
  );
  if (!view)
    return (
      <div className="ws-card gov-card" id={`data-${org}`}>
        {head}
        {loaded.error ? (
          <p className="row">
            <span className="small danger grow" role="alert">
              {c.dataLoadError}
            </span>
            <button type="button" className="btn sm" onClick={loaded.reload}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small gov-loading">
            <Loader kind="orbit" label={c.dataReading} />
            {c.dataReading}
          </p>
        )}
      </div>
    );
  const admin = view.canManage;
  const text = days ?? (view.days === null ? "" : String(view.days));
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const raw = text.trim();
    const n = raw === "" ? null : Number(raw);
    if (n !== null && !(Number.isInteger(n) && n >= 1)) {
      setError(c.retentionInvalid);
      input.current?.focus();
      return;
    }
    setBusy("save");
    setError(null);
    governanceApi
      .setRetention(me, org, n)
      .then((res) => {
        setSaved(res.retention);
        setDays(null);
        toast(c.retentionSaved(res.retention.days));
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(null));
  };
  const doExport = () => {
    if (busy) return;
    setBusy("export");
    setError(null);
    governanceApi
      .exportWorkspace(me, org)
      .then(() => toast(c.exportDone))
      .catch((err: unknown) => setError(`${c.exportFailed} ${messageOf(err)}`))
      .finally(() => setBusy(null));
  };
  return (
    <div className="ws-card gov-card" id={`data-${org}`}>
      {head}
      <p className="muted">{c.dataIntro}</p>

      <h4>{c.exportTitle}</h4>
      {admin ? (
        <>
          <p className="small muted">{c.exportLine}</p>
          <p className="row">
            <button
              type="button"
              className="btn"
              aria-disabled={busy !== null || undefined}
              onClick={doExport}
            >
              {busy === "export" ? (
                <>
                  <Loader kind="orbit" label={c.exporting} />
                  {c.exporting}
                </>
              ) : (
                c.exportWorkspace
              )}
            </button>
          </p>
        </>
      ) : (
        <p className="small muted">{c.exportMember}</p>
      )}

      <h4>{c.retentionTitle}</h4>
      {admin ? (
        <form className="gov-retention" noValidate onSubmit={save}>
          <label htmlFor={inputId}>{c.retentionLabel}</label>
          <input
            ref={input}
            id={inputId}
            className="input tnum gov-days"
            inputMode="numeric"
            autoComplete="off"
            placeholder={c.retentionHint}
            aria-invalid={error === c.retentionInvalid ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            value={text}
            onChange={(e) => {
              setDays(e.target.value);
              if (error) setError(null);
            }}
          />
          <span className="small muted">{c.retentionUnit}</span>
          <button type="submit" className="btn sm" aria-disabled={busy !== null || undefined}>
            {busy === "save" ? c.saving : c.retentionSave}
          </button>
        </form>
      ) : (
        <p className="small muted">{c.retentionMember}</p>
      )}
      <p className="small gov-sentence">
        {view.days === null ? c.retentionOff : c.retentionOn(view.days)}{" "}
        {view.days !== null && view.nextSweepAt !== null && admin
          ? c.retentionDue(view.due, clockOf(view.nextSweepAt))
          : ""}
      </p>
      {view.days !== null && (
        <p className="small muted">{c.retentionExempt(admin ? view.exempt : 0)}</p>
      )}
      <p className="small muted">{c.retentionKeeps}</p>
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
      {standing.data?.canAudit && (
        <p className="row">
          <a className="btn ghost sm" href={auditHref(org)}>
            {c.openAudit}
          </a>
        </p>
      )}
    </div>
  );
}

/** The team page: who is near or over a spend limit. Nothing for a person who is not an admin. */
export function SpendWatch({ orgId, userId }: { orgId: string | null; userId: string }) {
  const loaded = useFetch(
    // The people at or near a limit come named beside the page; one row of the page is enough.
    orgId ? () => governanceApi.spend(userId, orgId, { limit: 1 }) : null,
    `spend-watch:${userId}:${orgId ?? ""}`,
  );
  const view = loaded.data?.spend;
  if (!view?.canManage) return null;
  const rows = nearOrOver(view);
  const capped =
    view.people.some((p) => p.day.limit !== null || p.month.limit !== null) ||
    view.policy.person.day !== null ||
    view.policy.person.month !== null ||
    Object.keys(view.policy.people).length > 0 ||
    view.workspace.day.limit !== null ||
    view.workspace.month.limit !== null;
  if (!capped) return null;
  return (
    <section className="gov-watch" aria-label={c.watchTitle}>
      <h3>{c.watchTitle}</h3>
      <div className="gov-watch-ws">
        <CapMeter use={view.workspace.day} period="day" what={c.scopeWorkspace} />
        <CapMeter use={view.workspace.month} period="month" what={c.scopeWorkspace} />
      </div>
      {rows.length === 0 ? (
        <p className="small muted">{c.watchNone}</p>
      ) : (
        <ul>
          {rows.map((r) => (
            <li key={r.id} data-tone={r.tone}>
              <Avatar id={r.id} name={r.name} />
              <span className="grow">{c.watchLine(r.name, r.tone, r.period)}</span>
              <CapMeter use={r.use} period={r.period} what={r.name} />
            </li>
          ))}
        </ul>
      )}
      <p className="small muted">
        <a href={`${paths.settings()}?workspace=${encodeURIComponent(orgId ?? "")}`}>
          {c.watchManage}
        </a>
      </p>
    </section>
  );
}

/** A session's Details, for an admin of its workspace: delete it now, with its id typed. */
export function DeleteSession({
  orgId,
  projectId,
  sessionId,
  userId,
}: {
  orgId: string;
  projectId: string;
  sessionId: string;
  userId: string;
}) {
  const standing = useFetch(
    () => governanceApi.standing(userId, orgId),
    `standing:${userId}:${orgId}`,
  );
  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const errorId = useId();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!asking) return;
    input.current?.focus();
    // Escape puts the question away before the drawer it sits in hears the key and closes.
    const el = form.current;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setAsking(false);
      setTyped("");
      setError(null);
      setTimeout(() => opener.current?.focus(), 0);
    };
    el?.addEventListener("keydown", onKey);
    return () => el?.removeEventListener("keydown", onKey);
  }, [asking]);
  if (!standing.data?.canAudit) return null;
  const admin = standing.data.canManage;
  const close = () => {
    setAsking(false);
    setTyped("");
    setError(null);
    setTimeout(() => opener.current?.focus(), 0);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || typed.trim() !== sessionId) return;
    setBusy(true);
    setError(null);
    governanceApi
      .deleteSession(userId, orgId, sessionId, typed.trim())
      .then(() => {
        toast(c.deleted);
        navigate(paths.fleet(projectId));
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  return (
    <section className="group gov-delete" aria-label={c.dataTitle}>
      <h3>{c.dataTitle}</h3>
      <p className="row">
        <a className="btn ghost sm" href={auditHref(orgId, sessionId)}>
          {c.openAudit}
        </a>
        {admin && !asking && (
          <button
            ref={opener}
            type="button"
            className="btn ghost sm danger"
            onClick={() => setAsking(true)}
          >
            {c.deleteOpen}
          </button>
        )}
      </p>
      {admin && asking && (
        <form
          className="gov-delete-form"
          role="alertdialog"
          aria-label={c.deleteTitle}
          noValidate
          onSubmit={submit}
          ref={form}
        >
          <p className="small">{c.deleteLine}</p>
          <label className="field" htmlFor={inputId}>
            <span>
              {c.deleteLabel} <code className="mono">{sessionId}</code>
            </span>
            <input
              ref={input}
              id={inputId}
              className="input mono"
              autoComplete="off"
              spellCheck={false}
              aria-label={c.deleteField}
              aria-describedby={error ? errorId : undefined}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
          {error && (
            <p className="small danger" role="alert" id={errorId}>
              {error}
            </p>
          )}
          <p className="row">
            <button
              type="submit"
              className="btn danger-solid sm"
              aria-disabled={busy || typed.trim() !== sessionId || undefined}
            >
              {busy ? c.deleting : c.deleteYes}
            </button>
            <button type="button" className="btn ghost sm" onClick={close}>
              {c.deleteNo}
            </button>
          </p>
        </form>
      )}
    </section>
  );
}
