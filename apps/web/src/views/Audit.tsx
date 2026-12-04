/**
 * The audit trail (`#/audit/:org`, docs/26_governance.md): one row per agent run, with the
 * filters, the row's detail (what it touched, what it changed, its place in the log, a link to
 * the session at that turn), the CSV and JSON exports of the query, and the verify action that
 * has the server hash a log again. Admins read the workspace, a lead their projects; the page
 * says which, and what is withheld of a private session.
 */
import { compactTokens, formatTokens } from "@henosis/kernel";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Shell, type ShellContext } from "../App.js";
import { api, type Me, statusOf, useFetch } from "../api.js";
import { copy } from "../copy.js";
import { EmptyState } from "../empty.js";
import {
  AUDIT_ACTIONS,
  AUDIT_KINDS,
  type AuditFilters,
  type AuditPage,
  type AuditRow,
  filterCount,
  governanceApi,
  NO_FILTERS,
  rowTotals,
  type VerifyAll,
  type VerifyOne,
} from "../governance.js";
import type { Identity } from "../identity.js";
import { paths, replaceRoute } from "../router.js";
import { ICONS, Icon, Loader, toast } from "../ui.js";

const c = copy.governance;
const pg = copy.paged;
const lo = copy.loose;
const PAGE = 50;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The workspaces a person's projects are in, once each. */
function orgsOf(me: Me | null): { id: string; name: string }[] {
  const out = new Map<string, string>();
  for (const p of me?.projects ?? []) if (!out.has(p.orgId)) out.set(p.orgId, p.orgName);
  return [...out].map(([id, name]) => ({ id, name }));
}

/** "30 Nov 2026, 10:04" in UTC, as the trail and its exports say a time. */
export function auditWhen(at: number | null): string {
  if (at === null) return c.noTime;
  const d = new Date(at);
  const month = d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return c.utc(`${d.getUTCDate()} ${month} ${d.getUTCFullYear()}, ${hh}:${mm}`);
}

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Where a run happened, in a few words: the session and the turn, or what the row is of. */
function whereOf(r: AuditRow): string {
  const title = r.title ?? r.sessionId ?? "";
  if (r.kind === "turn" && r.turn !== null)
    return `${title || r.sessionId || ""} · ${c.turnOf(r.turn, r.branch)}`;
  return title || r.note || c.kinds[r.kind] || r.kind;
}

export function Audit({
  orgId: asked,
  session,
  identity,
  me,
  ctx,
}: {
  orgId: string | null;
  /** `?session=<id>`: the trail of one session (the link from a session's Details). */
  session: string | null;
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}) {
  const orgs = useMemo(() => orgsOf(me), [me]);
  const orgId = asked ?? orgs[0]?.id ?? null;
  useEffect(() => {
    if (!asked && orgId) replaceRoute(`#/audit/${encodeURIComponent(orgId)}`);
  }, [asked, orgId]);
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? orgId ?? "";
  if (!orgId)
    return (
      <Shell ctx={ctx} title={c.auditTitle}>
        <div className="column page">
          {me === null ? (
            <Loader kind="shimmer" label={c.reading} rows={4} title />
          ) : (
            <EmptyState title={c.auditTitle} text={c.noWorkspace} />
          )}
        </div>
      </Shell>
    );
  return (
    <Shell ctx={ctx} title={c.auditTitle}>
      <Trail
        key={`${orgId}/${session ?? ""}`}
        orgId={orgId}
        orgName={orgName}
        session={session}
        userId={identity.userId}
      />
    </Shell>
  );
}

function Trail({
  orgId,
  orgName,
  session,
  userId,
}: {
  orgId: string;
  orgName: string;
  session: string | null;
  userId: string;
}) {
  const [filters, setFilters] = useState<AuditFilters>({ ...NO_FILTERS, session: session ?? "" });
  const [draft, setDraft] = useState<AuditFilters>(filters);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<AuditPage | null>(null);
  const [error, setError] = useState<{ status: number | null; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<string | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [verified, setVerified] = useState<VerifyAll | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    setLoading(true);
    governanceApi
      .audit(userId, orgId, filters, { limit: PAGE, offset })
      .then((res) => {
        if (mine !== seq.current) return;
        setPage(res);
        setError(null);
      })
      .catch((e: unknown) => {
        if (mine !== seq.current) return;
        setPage(null);
        setError({ status: statusOf(e), message: messageOf(e) });
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [userId, orgId, filters, offset]);
  useEffect(load, [load]);

  const apply = (next: AuditFilters) => {
    setFilters(next);
    setDraft(next);
    setOffset(0);
    setOpen(null);
    setVerified(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    apply(draft);
  };
  const act = (what: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    work()
      .catch((e: unknown) => toast(`${c.exportFailed} ${messageOf(e)}`))
      .finally(() => setBusy(null));
  };

  const head = (
    <header className="audit-head">
      <h1>{c.auditTitle}</h1>
      <p className="muted">
        {orgName} · {c.auditIntro}
      </p>
    </header>
  );

  if (error && (error.status === 403 || error.status === 404))
    return (
      <div className="column page audit">
        {head}
        <EmptyState
          title={error.status === 403 ? c.notAllowedTitle : c.notFound}
          text={error.status === 403 ? c.notAllowed : c.notFound}
          spot="gate"
          action={{ label: c.back, href: paths.settings() }}
        />
      </div>
    );

  const active = filterCount(filters);
  const rows = page?.rows ?? [];
  return (
    <div className="column page audit wide">
      {head}
      {page && (
        <p className="small muted audit-rule">
          {page.standing === "admin" ? c.ruleAdmin : c.ruleLead}
        </p>
      )}

      <div className="audit-bar">
        <button
          type="button"
          className="btn sm audit-filters-toggle"
          aria-expanded={showFilters}
          aria-controls="audit-filters"
          onClick={() => setShowFilters((v) => !v)}
        >
          <Icon d={ICONS.search} size={14} />
          {c.filtersCount(active)}
        </button>
        <span className="grow" />
        <button
          type="button"
          className="btn sm"
          aria-disabled={busy !== null || !page || undefined}
          onClick={() =>
            act("verify", async () => {
              setVerified(await governanceApi.verifyAll(userId, orgId, filters));
            })
          }
        >
          {busy === "verify" ? (
            <>
              <Loader kind="orbit" label={c.verifying} />
              {c.verifying}
            </>
          ) : (
            c.verifyAll
          )}
        </button>
        {(["csv", "json"] as const).map((format) => (
          <button
            key={format}
            type="button"
            className="btn ghost sm"
            aria-disabled={busy !== null || !page || undefined}
            onClick={() =>
              act(format, async () => {
                await governanceApi.exportAudit(userId, orgId, filters, format);
                toast(c.exported(`audit-${orgId}.${format}`));
              })
            }
          >
            {busy === format ? c.exporting : format === "csv" ? c.exportCsv : c.exportJson}
          </button>
        ))}
      </div>

      {verified && (
        <div className={`audit-verdict${verified.broken.length ? " bad" : ""}`} role="status">
          <p>{c.verifiedAll(verified.intact, verified.checked, verified.events)}</p>
          {verified.broken.map((b) => (
            <p key={b.sessionId} className="small">
              {c.brokenLine(
                b.sessionId,
                b.problem?.branch ?? "main",
                b.problem?.seq ?? 0,
                b.problem?.reason ?? "",
              )}
            </p>
          ))}
        </div>
      )}

      <Filters
        id="audit-filters"
        open={showFilters}
        draft={draft}
        setDraft={setDraft}
        page={page}
        onSubmit={submit}
        onClear={() => apply({ ...NO_FILTERS })}
        active={active}
        orgId={orgId}
        userId={userId}
      />

      {error ? (
        <p className="row audit-error">
          <span className="small danger" role="alert">
            {c.loadError}
          </span>
          <button type="button" className="btn sm" onClick={load}>
            {c.retry}
          </button>
        </p>
      ) : !page ? (
        <Loader kind="shimmer" label={c.reading} rows={6} />
      ) : rows.length === 0 ? (
        active > 0 ? (
          <EmptyState
            text={c.emptyFiltered}
            action={{ label: c.clear, onClick: () => apply({ ...NO_FILTERS }) }}
          />
        ) : (
          <EmptyState text={c.empty} spot="open" />
        )
      ) : (
        <>
          <div className="audit-table" data-loading={loading || undefined}>
            <div className="audit-cols" aria-hidden="true">
              <span>{c.colWhen}</span>
              <span>{c.colAgent}</span>
              <span>{c.colAsked}</span>
              <span>{c.colWhere}</span>
              <span className="ac-num">{c.colTouched}</span>
              <span className="ac-num">{c.colChanged}</span>
              <span className="ac-num">{c.colTokens}</span>
            </div>
            <ul className="audit-rows">
              {rows.map((r) => (
                <Row
                  key={r.id}
                  row={r}
                  open={open === r.id}
                  onToggle={() => setOpen((v) => (v === r.id ? null : r.id))}
                  userId={userId}
                  orgId={orgId}
                />
              ))}
            </ul>
          </div>
          <nav className="audit-pages" aria-label={c.rows(page.total)}>
            <span className="small muted tnum">
              {c.showing(page.offset + 1, page.offset + rows.length, page.total)}
            </span>
            <span className="grow" />
            <button
              type="button"
              className="btn ghost sm"
              aria-disabled={page.offset === 0 || undefined}
              onClick={() => {
                if (page.offset === 0) return;
                setOpen(null);
                setOffset(Math.max(0, page.offset - PAGE));
              }}
            >
              {c.newer}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              aria-disabled={page.next === null || undefined}
              onClick={() => {
                if (page.next === null) return;
                setOpen(null);
                setOffset(page.next);
              }}
            >
              {c.older}
            </button>
          </nav>
        </>
      )}
    </div>
  );
}

/**
 * The person filter. Not a list of everyone: a name is typed, the server offers the people of
 * the workspace who match (a few at a time), and choosing one of them sets the filter.
 * Emptying the field is "anyone".
 */
function PersonFind({
  id,
  orgId,
  userId,
  value,
  onChange,
}: {
  id: string;
  orgId: string;
  userId: string;
  value: string;
  onChange: (person: string) => void;
}) {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState("");
  const chosen = useRef<{ id: string; label: string } | null>(null);
  // The filters were cleared from outside: the field empties with them.
  useEffect(() => {
    if (!value && chosen.current) {
      chosen.current = null;
      setText("");
    }
  }, [value]);
  useEffect(() => {
    const t = setTimeout(() => setAsked(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);
  const found = useFetch(
    asked ? () => api.workspaceMembers(userId, orgId, { q: asked, limit: PERSON_MATCHES }) : null,
    `audit-person:${orgId}:${asked}`,
  );
  const people = found.data?.members ?? [];
  // Two people of one name are told apart by their address, else their id.
  const labelOf = (p: { id: string; name: string; email: string | null }) =>
    people.filter((x) => x.name === p.name).length > 1 ? `${p.name} · ${p.email ?? p.id}` : p.name;
  const more = (found.data?.matched ?? people.length) - people.length;
  // A whole name typed before the answer arrived is taken when the answer has that person.
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at once per answer
  useEffect(() => {
    if (chosen.current || !text.trim()) return;
    const hit = people.find((x) => labelOf(x).toLowerCase() === text.trim().toLowerCase());
    if (!hit) return;
    chosen.current = { id: hit.id, label: labelOf(hit) };
    onChange(hit.id);
  }, [found.data]);
  const waiting = Boolean(text.trim()) && (asked !== text.trim() || found.loading);
  return (
    <div className="field">
      <label htmlFor={id}>{c.person}</label>
      <input
        id={id}
        type="search"
        className="input"
        list={`${id}-list`}
        autoComplete="off"
        placeholder={value ? undefined : `${c.anyone} · ${pg.personFind}`}
        aria-describedby={`${id}-help`}
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const hit = people.find((x) => labelOf(x).toLowerCase() === next.trim().toLowerCase());
          chosen.current = hit ? { id: hit.id, label: labelOf(hit) } : null;
          onChange(hit ? hit.id : "");
        }}
      />
      <datalist id={`${id}-list`}>
        {people.map((x) => (
          <option key={x.id} value={labelOf(x)} />
        ))}
      </datalist>
      <span id={`${id}-help`} className="small muted" aria-live="polite">
        {value
          ? pg.personChosen(chosen.current?.label ?? value)
          : !text.trim()
            ? ""
            : waiting
              ? pg.personFinding
              : people.length === 0
                ? pg.personNone
                : more > 0
                  ? pg.personMore(more)
                  : pg.personPick}
      </span>
    </div>
  );
}

/** People the person filter offers for what was typed. */
const PERSON_MATCHES = 8;

/**
 * The project filter of a workspace with more projects than a page offers: a field that finds
 * projects by name on the server, a few at a time, as the person filter does.
 */
function ProjectFind({
  id,
  orgId,
  userId,
  value,
  known,
  onChange,
}: {
  id: string;
  orgId: string;
  userId: string;
  value: string;
  /** The projects the page already names (the first few, and the one filtered by). */
  known: { id: string; name: string }[];
  onChange: (project: string) => void;
}) {
  const [text, setText] = useState(() => known.find((p) => p.id === value)?.name ?? "");
  const [asked, setAsked] = useState("");
  const chosen = useRef<string | null>(value || null);
  // The filters were cleared from outside: the field empties with them.
  useEffect(() => {
    if (!value && chosen.current) {
      chosen.current = null;
      setText("");
    }
  }, [value]);
  useEffect(() => {
    const t = setTimeout(() => setAsked(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);
  const found = useFetch(
    asked ? () => governanceApi.auditProjects(userId, orgId, asked, PERSON_MATCHES) : null,
    `audit-project:${orgId}:${asked}`,
  );
  const projects = found.data?.projects ?? [];
  // Two projects of one name are told apart by their id.
  const labelOf = (p: { id: string; name: string }) =>
    projects.filter((x) => x.name === p.name).length > 1 ? `${p.name} · ${p.id}` : p.name;
  const more = (found.data?.matched ?? projects.length) - projects.length;
  const pick = (typed: string) => {
    const hit = projects.find((x) => labelOf(x).toLowerCase() === typed.trim().toLowerCase());
    chosen.current = hit ? hit.id : null;
    onChange(hit ? hit.id : "");
  };
  // A whole name typed before the answer arrived is taken when the answer has that project.
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at once per answer
  useEffect(() => {
    if (!chosen.current && text.trim()) pick(text);
  }, [found.data]);
  const waiting = Boolean(text.trim()) && (asked !== text.trim() || found.loading);
  return (
    <div className="field">
      <label htmlFor={id}>{c.project}</label>
      <input
        id={id}
        type="search"
        className="input"
        list={`${id}-list`}
        autoComplete="off"
        placeholder={`${c.anyProject} · ${lo.projectFind}`}
        aria-describedby={`${id}-help`}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          pick(e.target.value);
        }}
      />
      <datalist id={`${id}-list`}>
        {projects.map((x) => (
          <option key={x.id} value={labelOf(x)} />
        ))}
      </datalist>
      <span id={`${id}-help`} className="small muted" aria-live="polite">
        {value
          ? lo.projectChosen(text.trim() || value)
          : !text.trim()
            ? ""
            : waiting
              ? lo.projectFinding
              : projects.length === 0
                ? lo.projectNone
                : more > 0
                  ? lo.projectMore(more)
                  : lo.projectPick}
      </span>
    </div>
  );
}

function Filters({
  id,
  open,
  draft,
  setDraft,
  page,
  onSubmit,
  onClear,
  active,
  orgId,
  userId,
}: {
  id: string;
  open: boolean;
  draft: AuditFilters;
  setDraft: (f: AuditFilters) => void;
  page: AuditPage | null;
  onSubmit: (e: FormEvent) => void;
  onClear: () => void;
  active: number;
  orgId: string;
  userId: string;
}) {
  const uid = useId();
  const set = <K extends keyof AuditFilters>(k: K, v: AuditFilters[K]) =>
    setDraft({ ...draft, [k]: v });
  return (
    <form id={id} className="audit-filters" data-open={open || undefined} onSubmit={onSubmit}>
      <div className="field">
        <label htmlFor={`${uid}-from`}>{c.from}</label>
        <input
          id={`${uid}-from`}
          type="date"
          className="input"
          value={draft.from}
          onChange={(e) => set("from", e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={`${uid}-to`}>{c.to}</label>
        <input
          id={`${uid}-to`}
          type="date"
          className="input"
          value={draft.to}
          onChange={(e) => set("to", e.target.value)}
        />
      </div>
      <PersonFind
        id={`${uid}-person`}
        orgId={orgId}
        userId={userId}
        value={draft.person}
        onChange={(person) => set("person", person)}
      />
      <div className="field">
        <label htmlFor={`${uid}-agent`}>{c.agent}</label>
        <select
          id={`${uid}-agent`}
          className="input"
          value={draft.agent}
          onChange={(e) => set("agent", e.target.value)}
        >
          <option value="">{c.anyAgent}</option>
          {AUDIT_KINDS.map((k) => (
            <option key={k} value={k}>
              {c.kinds[k]}
            </option>
          ))}
        </select>
      </div>
      {(page?.facets.projectsTotal ?? 0) > (page?.facets.projects.length ?? 0) ? (
        // More projects than the page names: one is found by name, as a person is.
        <ProjectFind
          id={`${uid}-project`}
          orgId={orgId}
          userId={userId}
          value={draft.project}
          known={page?.facets.projects ?? []}
          onChange={(project) => set("project", project)}
        />
      ) : (
        <div className="field">
          <label htmlFor={`${uid}-project`}>{c.project}</label>
          <select
            id={`${uid}-project`}
            className="input"
            value={draft.project}
            onChange={(e) => set("project", e.target.value)}
          >
            <option value="">{c.anyProject}</option>
            {(page?.facets.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="field">
        <label htmlFor={`${uid}-action`}>{c.action}</label>
        <select
          id={`${uid}-action`}
          className="input"
          value={draft.action}
          onChange={(e) => set("action", e.target.value)}
        >
          <option value="">{c.anyAction}</option>
          {AUDIT_ACTIONS.map((a) => (
            <option key={a} value={a}>
              {c.actions[a]}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-session`}>{c.session}</label>
        <input
          id={`${uid}-session`}
          className="input mono"
          autoComplete="off"
          spellCheck={false}
          placeholder={c.sessionHint}
          value={draft.session}
          onChange={(e) => set("session", e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={`${uid}-dest`}>{c.destination}</label>
        <input
          id={`${uid}-dest`}
          className="input mono"
          autoComplete="off"
          spellCheck={false}
          placeholder={c.destinationHint}
          value={draft.dest}
          onChange={(e) => set("dest", e.target.value)}
        />
      </div>
      <label className="audit-check">
        <input
          type="checkbox"
          checked={draft.changed}
          onChange={(e) => set("changed", e.target.checked)}
        />
        <span>{c.changedOnly}</span>
      </label>
      <span className="audit-filter-actions">
        <button type="submit" className="btn primary sm">
          {c.apply}
        </button>
        {active > 0 && (
          <button type="button" className="btn ghost sm" onClick={onClear}>
            {c.clear}
          </button>
        )}
      </span>
    </form>
  );
}

function Row({
  row: r,
  open,
  onToggle,
  userId,
  orgId,
}: {
  row: AuditRow;
  open: boolean;
  onToggle: () => void;
  userId: string;
  orgId: string;
}) {
  const totals = rowTotals(r);
  const when = auditWhen(r.at);
  const button = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const asked = r.askedBy.map((p) => p.name).join(", ") || c.nobody;
  return (
    <li className={`audit-item${open ? " open" : ""}`}>
      <button
        ref={button}
        type="button"
        className="audit-row"
        aria-expanded={open}
        aria-controls={detailId}
        aria-label={c.rowLabel(r.agent || c.kinds[r.kind] || r.kind, when)}
        onClick={onToggle}
      >
        <span
          className="cell ac-when tnum"
          data-label={c.colWhen}
          title={r.at === null ? c.noTimeHint : undefined}
        >
          {when}
        </span>
        <span className="cell ac-agent" data-label={c.colAgent}>
          <span className="run-agent">{r.agent || c.kinds[r.kind]}</span>
          {(r.agent || r.model) && (
            <span className="run-sub">
              {r.agent ? c.kinds[r.kind] : ""}
              {r.agent && r.model ? " · " : ""}
              {r.model}
            </span>
          )}
        </span>
        <span className="cell ac-asked" data-label={c.colAsked}>
          {asked}
        </span>
        <span className="cell ac-where" data-label={c.colWhere}>
          <span className="ellipsis">{whereOf(r)}</span>
          {r.withheld && <span className="pill">{c.privatePill}</span>}
          {r.deleted && <span className="pill">{c.deletedPill}</span>}
        </span>
        <span className="cell ac-num tnum" data-label={c.colTouched}>
          {totals.touched}
        </span>
        <span className="cell ac-num tnum" data-label={c.colChanged}>
          {totals.changed}
        </span>
        <span className="cell ac-num tnum" data-label={c.colTokens}>
          {compactTokens(r.tokens)}
        </span>
      </button>
      {open && (
        <Detail
          id={detailId}
          row={r}
          userId={userId}
          orgId={orgId}
          onClose={() => {
            onToggle();
            button.current?.focus();
          }}
        />
      )}
    </li>
  );
}

function Names({ label, items, mono = false }: { label: string; items: string[]; mono?: boolean }) {
  if (items.length === 0) return null;
  return (
    <div className="audit-kv">
      <dt>{label}</dt>
      <dd>
        <ul className={mono ? "mono" : undefined}>
          {items.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      </dd>
    </div>
  );
}

function Detail({
  id,
  row: r,
  userId,
  orgId,
  onClose,
}: {
  id: string;
  row: AuditRow;
  userId: string;
  orgId: string;
  onClose: () => void;
}) {
  const [verdict, setVerdict] = useState<VerifyOne | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const hidden = r.withheld || r.deleted !== null;
  const k = r.counts;
  const touchedAny =
    k.filesRead + k.memoryRead + k.hosts + k.connectorsRead + k.skillsRead > 0 ||
    (r.returned?.length ?? 0) > 0;
  const changedAny = k.filesChanged + k.commands + k.sends + k.memoryWritten + k.planSteps > 0;
  const verify = () => {
    if (!r.sessionId || checking) return;
    setChecking(true);
    setFailed(false);
    governanceApi
      .verify(userId, orgId, r.sessionId)
      .then((res) => setVerdict(res.result))
      .catch(() => setFailed(true))
      .finally(() => setChecking(false));
  };
  const tools = Object.entries(r.tools).map(([name, n]) => c.toolTimes(name, n));
  return (
    <section
      id={id}
      className="audit-detail"
      aria-label={c.detailTitle(r.agent || c.kinds[r.kind] || r.kind)}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      }}
    >
      {r.withheld && <p className="small audit-note">{c.withheld}</p>}
      {r.deleted && (
        <p className="small audit-note">
          {c.deletedLine(r.deleted.reason, dayOf(r.deleted.at), r.deleted.byName ?? r.deleted.by)}
        </p>
      )}
      {r.note && <p className="small">{r.note}.</p>}
      <dl className="audit-facts">
        <div className="audit-kv">
          <dt>{c.which}</dt>
          <dd>
            {r.agent || c.kinds[r.kind]} · {c.kinds[r.kind]}
          </dd>
        </div>
        {(r.provider || r.model) && (
          <div className="audit-kv">
            <dt>{c.on}</dt>
            <dd>
              {r.provider ? copy.providers.label(r.provider) : ""}
              {r.provider && r.model ? " · " : ""}
              <span className="mono">{r.model}</span>
            </dd>
          </div>
        )}
        <div className="audit-kv">
          <dt>{c.asked}</dt>
          <dd>{r.askedBy.map((p) => p.name).join(", ") || c.nobody}</dd>
        </div>
        {r.outcome && (
          <div className="audit-kv">
            <dt>{c.outcome}</dt>
            <dd>{r.outcome}</dd>
          </div>
        )}
        <div className="audit-kv">
          <dt>{c.tokens}</dt>
          <dd className="tnum">
            {c.tokensLine(
              formatTokens(r.tokens),
              formatTokens(r.usage.input),
              formatTokens(r.usage.output),
            )}
          </dd>
        </div>
      </dl>

      {(r.kind === "turn" || touchedAny || changedAny) && (
        <div className="audit-two">
          <div>
            <h3>{c.touchedTitle}</h3>
            {!touchedAny ? (
              <p className="small muted">{c.nothingTouched}</p>
            ) : hidden ? (
              <ul className="small audit-counts">
                {k.filesRead > 0 && <li>{c.counts(c.filesRead, k.filesRead)}</li>}
                {k.skillsRead > 0 && <li>{c.counts(c.skills, k.skillsRead)}</li>}
                {k.memoryRead > 0 && <li>{c.memoryRead(k.memoryRead)}</li>}
                {r.touched.hosts.length > 0 && (
                  <li>{`${c.hosts}: ${r.touched.hosts.join(", ")}`}</li>
                )}
                {r.touched.connectors.length > 0 && (
                  <li>{`${c.connectors}: ${r.touched.connectors.join(", ")}`}</li>
                )}
              </ul>
            ) : (
              <dl>
                <Names label={c.filesRead} items={r.touched.files} mono />
                <Names label={c.hosts} items={r.touched.hosts} mono />
                <Names label={c.connectors} items={r.touched.connectors} />
                <Names label={c.skills} items={r.touched.skills} />
                {k.memoryRead > 0 && <p className="small">{c.memoryRead(k.memoryRead)}</p>}
                {(r.returned?.length ?? 0) > 0 && (
                  <div className="audit-kv audit-returned">
                    <dt>{copy.gaps.returned.title}</dt>
                    <dd>
                      <ul>
                        {(r.returned ?? []).map((x, i) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: a run's calls are listed in order and never reordered
                          <li key={i}>
                            <span className="mono">{copy.gaps.returned.call(x.tool, x.count)}</span>
                            {x.ids.length > 0 && (
                              <ul>
                                {x.ids.map((id) => (
                                  <li key={id}>{id}</li>
                                ))}
                              </ul>
                            )}
                            {x.ids.length > 0 && x.ids.length < x.count && (
                              <span className="small muted">
                                {copy.gaps.returned.more(x.ids.length, x.count)}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                      <p className="small muted foot">{copy.gaps.returned.foot}</p>
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </div>
          <div>
            <h3>{c.changedTitle}</h3>
            {!changedAny ? (
              <p className="small muted">{c.nothingChanged}</p>
            ) : hidden ? (
              <ul className="small audit-counts">
                {k.filesChanged > 0 && <li>{c.counts(c.filesChanged, k.filesChanged)}</li>}
                {k.commands > 0 && <li>{c.counts(c.commands, k.commands)}</li>}
                {k.memoryWritten > 0 && <li>{c.counts(c.memoryWritten, k.memoryWritten)}</li>}
                {k.planSteps > 0 && <li>{c.counts(c.planSteps, k.planSteps)}</li>}
                {r.changed.sends.map((s) => (
                  <li key={`${s.tool}/${s.destination}`}>{c.sendTo(s.tool, s.destination)}</li>
                ))}
                {r.deleted && k.sends > 0 && <li>{c.counts(c.sends, k.sends)}</li>}
              </ul>
            ) : (
              <dl>
                {r.changed.files.length > 0 && (
                  <div className="audit-kv">
                    <dt>{c.filesChanged}</dt>
                    <dd>
                      <ul>
                        {r.changed.files.map((f) => (
                          <li key={f.path}>
                            <span className="mono">{f.path}</span>{" "}
                            <span className="tnum muted lines">
                              {f.deleted ? c.fileDeleted : c.lines(f.added, f.removed)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </div>
                )}
                <Names label={c.commands} items={r.changed.commands} mono />
                <Names
                  label={c.sends}
                  items={r.changed.sends.map((s) => c.sendTo(s.tool, s.destination))}
                />
                <Names label={c.memoryWritten} items={r.changed.memory} />
                <Names label={c.planSteps} items={r.changed.planSteps} />
              </dl>
            )}
          </div>
        </div>
      )}

      <dl className="audit-facts">
        <Names label={c.refused} items={r.refused} mono />
        <Names
          label={c.approvals}
          items={r.approvals.map((a) =>
            c.approvalLine(
              a.call,
              c.decision[a.decision] ?? a.decision,
              a.by.map((p) => p.name).join(", "),
            ),
          )}
        />
        <Names label={c.tools} items={tools} mono />
        {r.proof && (
          <div className="audit-kv">
            <dt>{c.proof}</dt>
            <dd>
              {c.proofLine(r.proof.branch, r.proof.firstSeq, r.proof.lastSeq)}
              <span className="audit-hash">
                <span className="small muted">{c.proofFirst}</span>
                <code className="mono">{r.proof.firstId}</code>
              </span>
              <span className="audit-hash">
                <span className="small muted">{c.proofLast}</span>
                <code className="mono">{r.proof.lastId}</code>
              </span>
            </dd>
          </div>
        )}
      </dl>

      <p className="row audit-actions">
        {r.kind === "turn" && r.sessionId && r.projectId && !r.deleted && (
          <a
            className="btn sm"
            href={`${paths.session(r.projectId, r.sessionId)}${r.turn ? `?turn=${r.turn}` : ""}`}
          >
            {c.openSession}
          </a>
        )}
        {r.sessionId && !r.deleted && r.kind === "turn" && (
          <button
            type="button"
            className="btn ghost sm"
            aria-disabled={checking || undefined}
            onClick={verify}
          >
            {checking ? c.verifying : c.verifyOne}
          </button>
        )}
        <button type="button" className="btn ghost sm" onClick={onClose}>
          {c.close}
        </button>
      </p>
      {verdict && (
        <p className={`small audit-verdict${verdict.ok ? "" : " bad"}`} role="status">
          {verdict.ok
            ? c.verifiedOne(verdict.events, verdict.branches)
            : c.brokenOne(
                verdict.problem?.branch ?? "main",
                verdict.problem?.seq ?? 0,
                verdict.problem?.reason ?? "",
              )}
        </p>
      )}
      {failed && (
        <p className="small danger" role="alert">
          {c.verifyFailed}
        </p>
      )}
    </section>
  );
}
