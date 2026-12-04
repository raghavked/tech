/**
 * Settings, Workspace: what a company needs of its structure. Each card stands alone (it
 * reads and writes its own routes, and draws nothing when it has nothing to say), so the page
 * that holds them only places them.
 *
 * - `TeamsCard`: who is in which team and who leads it. An admin places anyone; a team's lead
 *   places people in that team; everyone reads. The people are searched and paged, so the
 *   card is the same size for twelve people and for three hundred.
 * - `ContinuityCard`: for an admin. A workspace of three or more with one admin is asked to
 *   name a second; the private sessions of people who left can be taken over.
 * - `ScopedLimitsCard`: spend limits per team and per project, with an estimated cost beside
 *   the tokens where the provider's price is known, and a plain statement while no limit is set.
 * - `LegalHoldCard`: a hold on the workspace or a project that stops deletion until lifted.
 */
import { compactTokens } from "@henosis/kernel";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { api, useFetch, type Workspace } from "../api.js";
import { copy } from "../copy.js";
import { useManaged } from "../directory.js";
import { parseTokens, tokensField } from "../governance.js";
import type { Identity } from "../identity.js";
import {
  type Cap,
  type Costed,
  type CostedUse,
  costAt,
  dayText,
  type HoldView,
  type Orphan,
  orgApi,
  PEOPLE_PER_PAGE,
  type PeoplePage,
  type PersonPlace,
  rangeOf,
  type ScopedSpend,
  toneOf,
  usd,
  usedOf,
} from "../org.js";
import { paths } from "../router.js";
import { Icon, Loader, toast } from "../ui.js";
import { reloadMe, reloadWorkspaces } from "../workspaces.js";
import { ManagedMark } from "./DirectoryCards.js";

const c = copy.org;

/** Three people: a team. */
const TEAM_ICON =
  "M5.5 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM10.5 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM2 13c0-2 1.6-3.5 3.5-3.5S9 11 9 13M9.5 9.6c2-.4 4.5.9 4.5 3.4";
/** A key on a ring: who can manage. */
const KEY_ICON = "M10.5 3.5a3 3 0 1 1-2.8 4.1L3 12.3V14h2v-1.5h1.5V11H8l1.1-1.1";
/** Bars under a line: limits. */
const LIMIT_ICON = "M2.5 3h11M4.5 13V7M8 13V5.5M11.5 13V9";
/** A lock: what is kept. */
const HOLD_ICON = "M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3.5 7h9v6.5h-9z";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function Reading({ label }: { label: string }) {
  return (
    <p className="muted small org-loading">
      <Loader kind="orbit" label={label} />
      {label}
    </p>
  );
}

function LoadError({ label, retry }: { label: string; retry: () => void }) {
  return (
    <p className="row">
      <span className="small danger grow" role="alert">
        {label}
      </span>
      <button type="button" className="btn sm" onClick={retry}>
        {c.retry}
      </button>
    </p>
  );
}

/**
 * A question asked in place ("Take this session over?"). Focus lands on the safe choice,
 * Escape takes it, and the caller puts focus back where the question came from.
 */
function Ask({
  label,
  ask,
  yes,
  busy,
  onYes,
  onNo,
}: {
  label: string;
  ask: ReactNode;
  yes: string;
  busy: boolean;
  onYes: () => void;
  onNo: () => void;
}) {
  const safe = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    safe.current?.focus();
  }, []);
  return (
    <span
      className="row org-ask"
      role="alertdialog"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onNo();
      }}
    >
      <span className="small grow">{ask}</span>
      <button
        type="button"
        className="btn primary sm"
        aria-disabled={busy || undefined}
        onClick={() => {
          if (!busy) onYes();
        }}
      >
        {yes}
      </button>
      <button ref={safe} type="button" className="btn ghost sm" onClick={onNo}>
        {c.cancel}
      </button>
    </span>
  );
}

// ---- teams and leads ------------------------------------------------------------------------

export function TeamsCard({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const me = identity.userId;
  const org = workspace.id;
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [team, setTeam] = useState("");
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const findId = useId();
  const teamId = useId();
  const sent = useRef(false);
  const list = useRef<HTMLUListElement>(null);
  // What is typed is asked for a moment after the last key, from the first page.
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(text);
      setOffset(0);
    }, 250);
    return () => clearTimeout(t);
  }, [text]);
  const loaded = useFetch(
    () => orgApi.people(me, org, { text: query, team, offset }),
    `people:${me}:${org}:${workspace.members}:${query}:${team}:${offset}`,
  );
  const page: PeoplePage | null = loaded.data;
  // The people on this page the company's directory manages, and the teams it places them in.
  const marks = useManaged(
    me,
    org,
    (page?.people ?? []).map((p) => p.id),
  );
  const head = (
    <h3>
      <Icon d={TEAM_ICON} size={14} />
      {c.teamsTitle}
    </h3>
  );
  if (!page)
    return (
      <div className="ws-card org-card" id={`teams-${org}`}>
        {head}
        {loaded.error ? (
          <LoadError label={c.teamsLoadError} retry={loaded.reload} />
        ) : (
          <Reading label={c.teamsReading} />
        )}
      </div>
    );

  const teamName = (id: string) => page.teams.find((t) => t.id === id)?.name ?? id;
  const manages = (id: string) => page.canManage || page.leads.includes(id);
  const manageable = page.teams.filter((t) => manages(t.id));
  /** One change at a time; the list is read again after it, and focus goes back to the row. */
  const change = (work: () => Promise<unknown>, done: string, person: string) => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError(null);
    work()
      .then(() => {
        toast(done);
        loaded.reload();
        // What the person may do in each project follows, wherever the page shows it.
        void reloadMe();
        reloadWorkspaces();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        sent.current = false;
        setBusy(false);
        setTimeout(() => {
          const row = [...(list.current?.children ?? [])].find(
            (li) => (li as HTMLElement).dataset.person === person,
          );
          (row?.querySelector<HTMLElement>("select, button") ?? list.current)?.focus();
        }, 0);
      });
  };
  const range = rangeOf(page);
  const roleWord = (role: string) =>
    role === "lead" ? c.lead : role === "manager" ? c.manager : c.member;

  return (
    <div className="ws-card org-card" id={`teams-${org}`}>
      {head}
      <p className="muted">{c.teamsIntro}</p>

      <ul className="org-teams" aria-label={c.teamsList}>
        {page.teams.map((t) => (
          <li key={t.id} className="org-team" data-on={team === t.id || undefined}>
            <span className="org-team-text">
              <span className="name">{t.name}</span>
              <span className="small muted">
                {t.members === 0
                  ? c.teamOpen
                  : `${c.teamPeople(t.members)} · ${c.teamLedBy(t.leads.map((l) => l.name))}`}
              </span>
            </span>
            <button
              type="button"
              className="btn ghost sm"
              aria-pressed={team === t.id}
              aria-label={c.showTeam(t.name)}
              onClick={() => {
                setTeam(team === t.id ? "" : t.id);
                setOffset(0);
              }}
            >
              {team === t.id ? c.showing : c.show}
            </button>
          </li>
        ))}
      </ul>

      <div className="org-filter">
        <label className="field" htmlFor={findId}>
          <span>{c.find}</span>
          <input
            id={findId}
            className="input"
            type="search"
            autoComplete="off"
            placeholder={c.findHint}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <div className="field">
          <label htmlFor={teamId}>{c.filterTeam}</label>
          <select
            id={teamId}
            className="select"
            value={team}
            onChange={(e) => {
              setTeam(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">{c.everyone}</option>
            <option value="none">{c.inNoTeam}</option>
            {page.teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <ul
        className="list org-people"
        aria-label={c.peopleList}
        aria-busy={loaded.loading || undefined}
        ref={list}
        tabIndex={-1}
      >
        {page.people.length === 0 && (
          <li className="rowitem">
            <span className="small muted">{c.nobodyMatches}</span>
          </li>
        )}
        {page.people.map((p) => (
          <PersonRow
            key={p.id}
            p={p}
            self={p.id === me}
            busy={busy}
            teamName={teamName}
            manages={manages}
            roleWord={roleWord}
            locked={marks[p.id]?.teams ?? []}
            addable={manageable.filter(
              (t) => !p.teams.some((x) => x.teamId === t.id) && !marks[p.id]?.teams.includes(t.id),
            )}
            onRole={(teamIdOf, role) =>
              change(
                () => orgApi.place(me, org, teamIdOf, p.id, role),
                c.placed(p.name, teamName(teamIdOf), role),
                p.id,
              )
            }
            onOut={(teamIdOf) =>
              change(
                () => orgApi.unplace(me, org, teamIdOf, p.id),
                c.unplaced(p.name, teamName(teamIdOf)),
                p.id,
              )
            }
          />
        ))}
      </ul>
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
      <p className="row org-pager">
        <span className="small muted grow tnum" aria-live="polite">
          {c.range(range.from, range.to, range.total)}
        </span>
        <button
          type="button"
          className="btn ghost sm"
          aria-disabled={page.offset === 0 || undefined}
          onClick={() => {
            if (page.offset > 0) setOffset(Math.max(0, page.offset - PEOPLE_PER_PAGE));
          }}
        >
          {c.previous}
        </button>
        <button
          type="button"
          className="btn ghost sm"
          aria-disabled={page.next === null || undefined}
          onClick={() => {
            if (page.next !== null) setOffset(page.next);
          }}
        >
          {c.next}
        </button>
      </p>
    </div>
  );
}

function PersonRow({
  p,
  self,
  busy,
  teamName,
  manages,
  roleWord,
  locked,
  addable,
  onRole,
  onOut,
}: {
  p: PersonPlace;
  self: boolean;
  busy: boolean;
  teamName: (id: string) => string;
  manages: (id: string) => boolean;
  roleWord: (role: string) => string;
  /** The teams this person is placed in by the company's directory: not changed here. */
  locked: string[];
  addable: { id: string; name: string }[];
  onRole: (teamId: string, role: "member" | "lead") => void;
  onOut: (teamId: string) => void;
}) {
  return (
    <li className="rowitem org-person" data-person={p.id}>
      <span className="ellipsis">
        <span className="t">
          {p.name}
          {self && <span className="faint"> · {c.you}</span>}
          {p.role === "admin" && <span className="faint"> · {c.admin}</span>}
        </span>
        {p.email && <span className="s">{p.email}</span>}
      </span>
      <span className="org-places">
        {p.teams.length === 0 && addable.length === 0 && (
          <span className="small muted">{c.noTeams}</span>
        )}
        {p.teams.map((t) => {
          const name = teamName(t.teamId);
          const held = locked.includes(t.teamId);
          const can = manages(t.teamId) && !held;
          return (
            <span className="org-place" key={t.teamId}>
              <span className="org-place-team">{name}</span>
              {can ? (
                <select
                  className="select sm"
                  aria-label={c.roleIn(p.name, name)}
                  value={t.role === "member" ? "member" : "lead"}
                  disabled={busy}
                  onChange={(e) => onRole(t.teamId, e.target.value === "lead" ? "lead" : "member")}
                >
                  <option value="member">{c.member}</option>
                  <option value="lead">{c.lead}</option>
                </select>
              ) : (
                <span className="small muted">{roleWord(t.role)}</span>
              )}
              {held && <ManagedMark team />}
              {(can || (self && !held)) && (
                <button
                  type="button"
                  className="btn ghost sm org-out"
                  aria-label={self && !can ? c.leaveTeam(name) : c.takeOut(p.name, name)}
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    if (!busy) onOut(t.teamId);
                  }}
                >
                  <Icon d="M4 4l8 8M12 4l-8 8" size={12} />
                </button>
              )}
            </span>
          );
        })}
        {addable.length > 0 && (
          <select
            className="select sm org-add"
            aria-label={c.addTo(p.name)}
            value=""
            disabled={busy}
            onChange={(e) => {
              if (e.target.value) onRole(e.target.value, "member");
            }}
          >
            <option value="">{c.addToTeam}</option>
            {addable.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
      </span>
    </li>
  );
}

// ---- one admin, and a leaver's private sessions ---------------------------------------------

export function ContinuityCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const admin = workspace.role === "admin";
  const people = useFetch(
    admin ? () => orgApi.people(me, org, { limit: 200 }) : null,
    `continuity:${me}:${org}:${workspace.members}`,
  );
  const loadedOrphans = useFetch(
    admin ? () => orgApi.orphans(me, org) : null,
    `orphans:${me}:${org}:${workspace.members}`,
  );
  const [orphans, setOrphans] = useState<Orphan[] | null>(null);
  const [taken, setTaken] = useState<{ sessionId: string; projectId: string }[]>([]);
  const [choice, setChoice] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectId = useId();
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (loadedOrphans.data) setOrphans(loadedOrphans.data.orphans);
  }, [loadedOrphans.data]);
  if (!admin) return null;
  const page = people.data;
  const suggest = page?.suggestSecondAdmin ?? false;
  const left = orphans ?? [];
  // A workspace with two admins and nobody's orphaned work has nothing to be told here.
  if (!suggest && left.length === 0 && taken.length === 0) return null;
  const candidates = (page?.people ?? []).filter((p) => p.role !== "admin");
  const make = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !choice) return;
    const person = candidates.find((p) => p.id === choice);
    setBusy(true);
    setError(null);
    api
      .setWorkspaceRole(me, org, choice, "admin")
      .then(() => {
        toast(c.madeAdmin(person?.name ?? choice));
        setChoice("");
        people.reload();
        reloadWorkspaces();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  const take = (o: Orphan) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    orgApi
      .takeOver(me, org, o.sessionId)
      .then((res) => {
        setOrphans(res.orphans);
        setTaken((t) => [...t, res.taken]);
        toast(c.tookOver);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        setBusy(false);
        setAsking(null);
        setTimeout(() => card.current?.querySelector<HTMLElement>("a, button, select")?.focus(), 0);
      });
  };
  return (
    <div className="ws-card org-card" id={`continuity-${org}`} ref={card}>
      {suggest && (
        <>
          <h3>
            <Icon d={KEY_ICON} size={14} />
            {c.oneAdminTitle}
          </h3>
          <p className="muted">{c.oneAdminLine}</p>
          <form className="org-second" onSubmit={make}>
            <div className="field">
              <label htmlFor={selectId}>{c.secondAdmin}</label>
              <select
                id={selectId}
                className="select"
                value={choice}
                onChange={(e) => {
                  setChoice(e.target.value);
                  setError(null);
                }}
              >
                <option value="">{c.choosePerson}</option>
                {candidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              className="btn primary"
              aria-disabled={busy || !choice || undefined}
            >
              {c.makeAdmin}
            </button>
          </form>
          {(page?.total ?? 0) > 200 && <p className="small muted">{c.oneAdminMore}</p>}
        </>
      )}
      {(left.length > 0 || taken.length > 0) && (
        <>
          <h3>
            <Icon d={HOLD_ICON} size={14} />
            {c.orphansTitle}
          </h3>
          <p className="muted">{c.orphansLine}</p>
          <ul className="list" aria-label={c.orphansTitle}>
            {left.map((o) => (
              <li className="rowitem" key={o.sessionId}>
                <span className="ellipsis">
                  <span className="t">{c.orphanOf(o.ownerName, o.projectName)}</span>
                  <span className="s">{c.orphanShared(o.shared)}</span>
                </span>
                {asking === o.sessionId ? (
                  <Ask
                    label={c.takeOver}
                    ask={c.takeOverAsk}
                    yes={c.takeOver}
                    busy={busy}
                    onYes={() => take(o)}
                    onNo={() => setAsking(null)}
                  />
                ) : (
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={c.takeOverOne(o.ownerName, o.projectName)}
                    onClick={() => {
                      setError(null);
                      setAsking(o.sessionId);
                    }}
                  >
                    {c.takeOver}
                  </button>
                )}
              </li>
            ))}
            {taken.map((t) => (
              <li className="rowitem" key={t.sessionId}>
                <span className="ellipsis">
                  <span className="t">{c.tookOver}</span>
                </span>
                <a className="btn ghost sm" href={paths.session(t.projectId, t.sessionId)}>
                  {c.openSession}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ---- limits by team and project, with an estimated cost -------------------------------------

type Draft = Record<string, string>;
const dkey = (scope: string, period: "day" | "month") => `${scope}|${period}`;

function draftOf(view: ScopedSpend, extra: string[]): Draft {
  const d: Draft = {};
  const put = (scope: string, cap: Cap | undefined) => {
    d[dkey(scope, "day")] = tokensField(cap?.day ?? null);
    d[dkey(scope, "month")] = tokensField(cap?.month ?? null);
  };
  for (const t of view.teams) put(`teams:${t.id}`, view.policy.teams[t.id]);
  for (const p of view.projects) put(`projects:${p.id}`, view.policy.projects[p.id]);
  for (const id of extra) put(`projects:${id}`, view.policy.projects[id]);
  return d;
}

function Use({ use, period }: { use: CostedUse; period: "day" | "month" }) {
  const tone = toneOf(use);
  const cost = use.cost === null ? null : usd(use.cost);
  return (
    <span className="org-use tnum" data-tone={tone}>
      {period === "day" ? c.today(usedOf(use), cost) : c.month(usedOf(use), cost)}
      {tone === "near" && <span className="state"> · {c.near}</span>}
      {tone === "over" && <span className="state"> · {c.over}</span>}
    </span>
  );
}

export function ScopedLimitsCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const loaded = useFetch(() => orgApi.spend(me, org), `scoped-spend:${me}:${org}`);
  const [saved, setSaved] = useState<ScopedSpend | null>(null);
  const view = saved ?? loaded.data?.spend ?? null;
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Projects the admin added a row for, before they have a limit. */
  const [added, setAdded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  const errorId = useId();
  const addId = useId();
  const card = useRef<HTMLDivElement>(null);
  // The fields follow what the server holds until the person types.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new answer resets the fields; rows the admin added are read as they are then
  useEffect(() => {
    if (view?.canManage) setDraft(draftOf(view, added));
  }, [view]);
  const head = (
    <h3>
      <Icon d={LIMIT_ICON} size={14} />
      {c.scopesTitle}
    </h3>
  );
  if (!view) {
    // A member has nothing to wait for here: the card is theirs only once it has something to say.
    if (workspace.role !== "admin") return null;
    return (
      <div className="ws-card org-card" id={`scoped-${org}`}>
        {head}
        {loaded.error ? (
          <LoadError label={c.scopesLoadError} retry={loaded.reload} />
        ) : (
          <Reading label={c.scopesReading} />
        )}
      </div>
    );
  }
  const rate = view.estimate.rate;
  const estimate =
    view.estimate.asOf === null ? (
      view.workspace.month.used > 0 ? (
        <p className="small muted">{c.estimateNone}</p>
      ) : null
    ) : (
      <p className="small muted">
        {c.estimateLine(view.estimate.asOf)}
        {view.estimate.unpriced > 0 &&
          ` ${c.estimatePartial(compactTokens(view.estimate.unpriced))}`}
      </p>
    );

  if (!view.canManage) {
    // A member is told what is true of them: their own use and its cost, and whether a limit exists.
    if (!view.unset && view.mine.month.cost === null) return null;
    return (
      <div className="ws-card org-card" id={`scoped-${org}`}>
        {view.unset && <p className="org-callout">{c.noLimitMember}</p>}
        <p className="small tnum">
          {c.yourMonth(
            compactTokens(view.mine.month.used),
            view.mine.month.cost === null ? null : usd(view.mine.month.cost),
          )}
        </p>
        {estimate}
      </div>
    );
  }

  const projectName = new Map<string, { name: string; team: string }>();
  for (const t of workspace.teams)
    for (const p of t.projects) projectName.set(p.id, { name: p.name, team: t.name });
  const listed = new Set(view.projects.map((p) => p.id));
  const extra = added.filter((id) => !listed.has(id) && projectName.has(id));
  const projectRows: ({ id: string; name: string; team: string } & Partial<Costed>)[] = [
    ...view.projects.map((p) => ({
      ...p,
      team: projectName.get(p.id)?.team ?? "",
    })),
    ...extra.map((id) => ({
      id,
      name: projectName.get(id)?.name ?? id,
      team: projectName.get(id)?.team ?? "",
    })),
  ];
  const addable = [...projectName].filter(([id]) => !listed.has(id) && !extra.includes(id));
  const d = draft ?? draftOf(view, added);
  const field = (scope: string, period: "day" | "month", what: string) => {
    const k = dkey(scope, period);
    return (
      <input
        className="input tnum org-limit"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        placeholder={c.noLimit}
        aria-label={c.limitLabel(what, period)}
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
      const day = parseTokens(d[dkey(scope, "day")] ?? "");
      const month = parseTokens(d[dkey(scope, "month")] ?? "");
      const wrong =
        day === undefined ? dkey(scope, "day") : month === undefined ? dkey(scope, "month") : null;
      if (wrong) {
        setBad(wrong);
        setError(c.limitInvalid);
        card.current?.querySelector<HTMLElement>(`[data-limit='${CSS.escape(wrong)}']`)?.focus();
        return undefined;
      }
      return { day: day ?? null, month: month ?? null };
    };
    const teams: Record<string, Cap> = {};
    for (const t of view.teams) {
      const own = cap(`teams:${t.id}`);
      if (!own) return;
      if (own.day !== null || own.month !== null) teams[t.id] = own;
    }
    const projects: Record<string, Cap> = {};
    for (const p of projectRows) {
      const own = cap(`projects:${p.id}`);
      if (!own) return;
      if (own.day !== null || own.month !== null) projects[p.id] = own;
    }
    setBusy(true);
    setError(null);
    orgApi
      .setSpend(me, org, { teams, projects })
      .then((res) => {
        setSaved(res.spend);
        setAdded([]);
        toast(c.saved);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  const setSuggested = () => {
    if (busy || !view.suggested) return;
    const month = view.suggested.workspaceMonth;
    setBusy(true);
    setError(null);
    orgApi
      .setSpend(me, org, { workspace: { day: view.policy.workspace.day, month } })
      .then((res) => {
        setSaved(res.spend);
        toast(c.suggestedSet(compactTokens(month)));
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="ws-card org-card" id={`scoped-${org}`} ref={card}>
      {head}
      <p className="muted">{c.scopesIntro}</p>
      {view.unset && view.suggested && (
        <div className="org-callout" role="status">
          <p className="name">{c.noLimitTitle}</p>
          <p className="small">{c.noLimitLine}</p>
          <p className="small">
            {c.suggest(
              compactTokens(view.suggested.workspaceMonth),
              view.suggested.cost === null ? null : usd(view.suggested.cost),
            )}
          </p>
          <p className="row">
            <button
              type="button"
              className="btn sm"
              aria-disabled={busy || undefined}
              onClick={setSuggested}
            >
              {c.setSuggested}
            </button>
          </p>
        </div>
      )}
      <p className="small tnum">
        {c.thisMonth(
          compactTokens(view.workspace.month.used),
          view.workspace.month.cost === null ? null : usd(view.workspace.month.cost),
        )}
      </p>
      {estimate}

      <form className="org-limits" noValidate onSubmit={save}>
        <h4>{c.teams}</h4>
        <div className="org-grid">
          <span className="org-colhead" aria-hidden="true" />
          <span className="org-colhead" aria-hidden="true">
            {c.perDay}
          </span>
          <span className="org-colhead" aria-hidden="true">
            {c.perMonth}
          </span>
          {view.teams.map((t) => (
            <ScopeRow
              key={t.id}
              name={t.name}
              use={t}
              day={field(`teams:${t.id}`, "day", t.name)}
              month={field(`teams:${t.id}`, "month", t.name)}
            />
          ))}
        </div>

        <h4>{c.projects}</h4>
        {projectRows.length === 0 ? (
          <p className="small muted">{c.noProjectLimits}</p>
        ) : (
          <div className="org-grid">
            {projectRows.map((p) => (
              <ScopeRow
                key={p.id}
                name={p.name}
                detail={p.team ? c.inTeam(p.team) : undefined}
                use={p.day && p.month ? { day: p.day, month: p.month } : null}
                day={field(`projects:${p.id}`, "day", p.name)}
                month={field(`projects:${p.id}`, "month", p.name)}
              />
            ))}
          </div>
        )}
        {addable.length > 0 && (
          <div className="field org-addproject">
            <label htmlFor={addId}>{c.addProject}</label>
            <select
              id={addId}
              className="select"
              value=""
              onChange={(e) => {
                const id = e.target.value;
                if (!id) return;
                setAdded((a) => [...a, id]);
                setDraft({
                  ...d,
                  [dkey(`projects:${id}`, "day")]: "",
                  [dkey(`projects:${id}`, "month")]: "",
                });
                setTimeout(
                  () =>
                    card.current
                      ?.querySelector<HTMLElement>(
                        `[data-limit='${CSS.escape(dkey(`projects:${id}`, "day"))}']`,
                      )
                      ?.focus(),
                  0,
                );
              }}
            >
              <option value="">{c.chooseProject}</option>
              {addable.map(([id, p]) => (
                <option key={id} value={id}>
                  {p.name} · {p.team}
                </option>
              ))}
            </select>
          </div>
        )}

        {error && (
          <p className="small danger" role="alert" id={errorId}>
            {error}
          </p>
        )}
        <p className="row org-actions">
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
          {rate !== null && (
            <span className="small muted tnum">
              {c.rateLine(usd(costAt(1_000_000, rate) ?? 0))}
            </span>
          )}
        </p>
      </form>
    </div>
  );
}

function ScopeRow({
  name,
  detail,
  use,
  day,
  month,
}: {
  name: string;
  detail?: string | undefined;
  use: Costed | null;
  day: ReactNode;
  month: ReactNode;
}) {
  return (
    <>
      <span className="org-who">
        <span className="name">{name}</span>
        {detail && <span className="small muted">{detail}</span>}
        {use && (
          <span className="org-uses">
            <Use use={use.day} period="day" />
            <Use use={use.month} period="month" />
          </span>
        )}
      </span>
      {day}
      {month}
    </>
  );
}

// ---- legal hold -----------------------------------------------------------------------------

export function LegalHoldCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const loaded = useFetch(() => orgApi.hold(me, org), `hold:${me}:${org}`);
  const [saved, setSaved] = useState<HoldView | null>(null);
  const view = saved ?? loaded.data?.hold ?? null;
  const [scope, setScope] = useState("");
  const [reason, setReason] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scopeId = useId();
  const reasonId = useId();
  const errorId = useId();
  const reasonInput = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const admin = workspace.role === "admin";
  const head = (
    <h3>
      <Icon d={HOLD_ICON} size={14} />
      {c.holdTitle}
    </h3>
  );
  if (!view) {
    if (!admin) return null;
    return (
      <div className="ws-card org-card" id={`hold-${org}`}>
        {head}
        {loaded.error ? (
          <LoadError label={c.holdLoadError} retry={loaded.reload} />
        ) : (
          <Reading label={c.holdReading} />
        )}
      </div>
    );
  }
  const any = view.workspace !== null || view.projects.length > 0;
  // A member is told that a hold exists, since it is their sessions it keeps; nothing otherwise.
  if (!view.canManage) {
    if (!any) return null;
    return (
      <div className="ws-card org-card" id={`hold-${org}`}>
        {head}
        <p className="small">{c.holdMember}</p>
      </div>
    );
  }
  const held: { key: string; project: string | null; label: string; line: string }[] = [
    ...(view.workspace
      ? [
          {
            key: "*",
            project: null,
            label: c.holdOnWorkspace,
            line: c.holdBy(
              view.workspace.byName,
              dayText(view.workspace.at),
              view.workspace.reason,
            ),
          },
        ]
      : []),
    ...view.projects.map((p) => ({
      key: p.id,
      project: p.id,
      label: c.holdOnProject(p.name),
      line: c.holdBy(p.hold.byName, dayText(p.hold.at), p.hold.reason),
    })),
  ];
  const heldProjects = new Set(view.projects.map((p) => p.id));
  const free = workspace.teams.flatMap((t) =>
    t.projects.filter((p) => !heldProjects.has(p.id)).map((p) => ({ id: p.id, name: p.name })),
  );
  const canPlaceWorkspace = view.workspace === null;
  const place = (e: FormEvent) => {
    e.preventDefault();
    if (busy || (!canPlaceWorkspace && !scope)) return;
    if (reason.trim().length < 3) {
      setError(c.holdReasonNeeded);
      reasonInput.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    orgApi
      .setHold(me, org, { project: scope || null, on: true, reason: reason.trim() })
      .then((res) => {
        setSaved(res.hold);
        setReason("");
        setScope("");
        toast(c.holdPlaced);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  const lift = (project: string | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    orgApi
      .setHold(me, org, { project, on: false })
      .then((res) => {
        setSaved(res.hold);
        toast(c.holdLifted);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        setBusy(false);
        setAsking(null);
        setTimeout(() => card.current?.querySelector<HTMLElement>("select, button")?.focus(), 0);
      });
  };
  return (
    <div className="ws-card org-card" id={`hold-${org}`} ref={card}>
      {head}
      <p className="muted">{c.holdIntro}</p>
      {held.length === 0 ? (
        <p className="small muted">{c.holdNone}</p>
      ) : (
        <>
          <ul className="list" aria-label={c.holdTitle}>
            {held.map((h) => (
              <li className="rowitem" key={h.key}>
                <span className="ellipsis">
                  <span className="t">{h.label}</span>
                  <span className="s">{h.line}</span>
                </span>
                {asking === h.key ? (
                  <Ask
                    label={c.liftYes}
                    ask={c.liftAsk}
                    yes={c.liftYes}
                    busy={busy}
                    onYes={() => lift(h.project)}
                    onNo={() => setAsking(null)}
                  />
                ) : (
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={c.liftOne(h.label.charAt(0).toLowerCase() + h.label.slice(1))}
                    onClick={() => {
                      setError(null);
                      setAsking(h.key);
                    }}
                  >
                    {c.lift}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="small muted tnum">{c.holdKeeps(view.sessions)}</p>
        </>
      )}
      {(canPlaceWorkspace || free.length > 0) && (
        <form className="org-holdform" noValidate onSubmit={place}>
          <div className="field">
            <label htmlFor={scopeId}>{c.holdScope}</label>
            <select
              id={scopeId}
              className="select"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
            >
              {canPlaceWorkspace && <option value="">{c.wholeWorkspace}</option>}
              {!canPlaceWorkspace && <option value="">{c.chooseProject}</option>}
              {free.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <label className="field grow" htmlFor={reasonId}>
            <span>{c.holdReason}</span>
            <input
              ref={reasonInput}
              id={reasonId}
              className="input"
              autoComplete="off"
              maxLength={300}
              placeholder={c.holdReasonHint}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setError(null);
              }}
            />
          </label>
          <button
            type="submit"
            className="btn"
            aria-disabled={busy || (!canPlaceWorkspace && !scope) || undefined}
          >
            {c.place}
          </button>
        </form>
      )}
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </div>
  );
}
