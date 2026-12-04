/**
 * Settings, Workspace: what a company's IT asks for before it lets people in. Each part stands
 * alone (it reads and writes its own routes, and draws nothing when it has nothing to say), so
 * the page that holds them only places them.
 *
 * - `DirectorySyncCard`: for an admin. The address and the provisioning tokens the identity
 *   provider is given (a token is shown once), how many people the directory pushed and in
 *   which state, the people and the groups a page at a time, and what each group names: a
 *   team's members, a team's leads, or the workspace's admins.
 * - `SealingKeyLine`: for an admin. Where the secret that seals the workspace's model keys
 *   and connector credentials comes from, and whether anything is still sealed under the
 *   previous one.
 * - `ManagedMark`: the words a row of a person the directory manages carries.
 */
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useFetch, type Workspace } from "../api.js";
import { copy } from "../copy.js";
import {
  type DirectoryGroup,
  type DirectoryPersonState,
  type DirectoryToken,
  type DirectoryView,
  directoryApi,
  type GroupMap,
  liveTokens,
  scimBaseUrl,
} from "../directory.js";
import type { Identity } from "../identity.js";
import { apiUrl } from "../shell.js";
import { copyText, Icon, Loader, toast } from "../ui.js";
import { reloadMe, reloadWorkspaces, shortDate } from "../workspaces.js";
import { ListFilter, ListPager, useServerList } from "./ListTools.js";

const c = copy.directory;

/** Two arrows between two places: what the directory says, kept in step here. */
const SYNC_ICON = "M3 6h8.5M9 3.5 11.5 6 9 8.5M13 10H4.5M7 7.5 4.5 10 7 12.5";
/** A key: what seals. */
const SEAL_ICON = "M10.5 3.5a3 3 0 1 1-2.8 4.1L3 12.3V14h2v-1.5h1.5V11H8l1.1-1.1";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * A question asked in place ("Revoke Okta?"). Focus lands on the safe choice, Escape takes
 * it, and the caller puts focus back where the question came from.
 */
function Ask({
  label,
  ask,
  yes,
  danger = false,
  busy,
  onYes,
  onNo,
}: {
  label: string;
  ask: ReactNode;
  yes: string;
  danger?: boolean;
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
      className="row dir-ask"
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
        className={`btn sm ${danger ? "danger-solid" : "primary"}`}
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

/** What the row of a person the directory manages says in place of the controls it lacks. */
export function ManagedMark({ team = false }: { team?: boolean }) {
  return (
    <span className="small muted dir-managed" title={c.managedHint}>
      {team ? c.fromDirectory : c.managed}
    </span>
  );
}

// ---- directory sync ---------------------------------------------------------------------------

export function DirectorySyncCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const admin = workspace.role === "admin";
  const loaded = useFetch(
    admin ? () => directoryApi.view(me, org) : null,
    `directory:${me}:${org}`,
  );
  const [view, setView] = useState<DirectoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (loaded.data) setView(loaded.data.directory);
  }, [loaded.data]);
  if (!admin) return null;
  const head = (
    <h3>
      <Icon d={SYNC_ICON} size={14} />
      {c.title}
    </h3>
  );
  if (!view)
    return (
      <div className="ws-card dir-card" id={`directory-${org}`}>
        {head}
        {loaded.error ? (
          <p className="row">
            <span className="small danger grow" role="alert">
              {c.loadError}
            </span>
            <button type="button" className="btn sm" onClick={loaded.reload}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small dir-loading">
            <Loader kind="orbit" label={c.reading} />
            {c.reading}
          </p>
        )}
      </div>
    );
  const act = (work: () => Promise<{ directory: DirectoryView }>, then?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    work()
      .then((res) => {
        setView(res.directory);
        then?.();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  const pushed = view.counts.users > 0 || view.counts.groups > 0;
  return (
    <div className="ws-card dir-card" id={`directory-${org}`}>
      {head}
      <p className="muted">{c.intro}</p>
      {!view.available && <p className="small dir-note">{c.unavailable}</p>}
      <Address endpoint={view.endpoint} />
      <Tokens
        view={view}
        busy={busy}
        onMake={(label, done) =>
          directoryApi
            .createToken(me, org, label)
            .then((res) => {
              setView(res.directory);
              done(res.token, res.made);
            })
            .catch((err: unknown) => setError(messageOf(err)))
        }
        onRevoke={(t) =>
          act(
            () => directoryApi.revokeToken(me, org, t.id),
            () => toast(c.revoked),
          )
        }
        clear={() => setError(null)}
      />
      <p className="small tnum" aria-live="polite" data-directory="counts">
        {pushed ? c.counts(view.counts) : c.noneYet}
      </p>
      {view.counts.users > 0 && <People me={me} org={org} counts={view.counts} />}
      {view.counts.groups > 0 && (
        <Groups
          me={me}
          org={org}
          workspace={workspace}
          view={view}
          onView={setView}
          onError={setError}
        />
      )}
      {view.canListEarly && (
        <Early
          on={view.ids === "externalId"}
          busy={busy}
          onChange={(on) =>
            act(() => directoryApi.setIds(me, org, on ? "externalId" : "signin"), reloadWorkspaces)
          }
        />
      )}
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Address({ endpoint }: { endpoint: string }) {
  const id = useId();
  const url = scimBaseUrl(endpoint, location.origin, apiUrl(""));
  return (
    <div className="dir-address">
      <label className="field grow" htmlFor={id}>
        <span>{c.urlLabel}</span>
        <input
          id={id}
          className="input mono"
          readOnly
          value={url}
          onFocus={(e) => e.currentTarget.select()}
        />
      </label>
      <button
        type="button"
        className="btn sm"
        onClick={() => {
          void copyText(url).then((ok) => ok && toast(c.copied));
        }}
      >
        {c.copy}
      </button>
      <p className="small muted dir-wide">{c.urlNote}</p>
    </div>
  );
}

function Tokens({
  view,
  busy,
  onMake,
  onRevoke,
  clear,
}: {
  view: DirectoryView;
  busy: boolean;
  onMake: (label: string, done: (token: string, id: string) => void) => Promise<void>;
  onRevoke: (t: DirectoryToken) => void;
  clear: () => void;
}) {
  const [label, setLabel] = useState("");
  const [made, setMade] = useState<{ id: string; token: string } | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const labelId = useId();
  const tokenId = useId();
  const tokenField = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const tokens = liveTokens(view.tokens);
  // The token is new content the press made: focus goes to it, selected, ready to copy.
  const madeId = made?.id ?? null;
  useEffect(() => {
    if (madeId) tokenField.current?.focus();
  }, [madeId]);
  // A token that was revoked is no longer one to copy.
  const shown = made && tokens.some((t) => t.id === made.id) ? made : null;
  const make = (e: FormEvent) => {
    e.preventDefault();
    if (making || busy) return;
    setMaking(true);
    clear();
    void onMake(label.trim(), (token, id) => {
      setMade({ id, token });
      setLabel("");
    }).finally(() => setMaking(false));
  };
  return (
    <>
      <h4>{c.tokensTitle}</h4>
      {tokens.length === 0 ? (
        <p className="small muted">{c.noTokens}</p>
      ) : (
        <ul className="list" aria-label={c.tokensTitle} ref={list} tabIndex={-1}>
          {tokens.map((t) => {
            const when = shortDate(t.createdAt);
            return (
              <li className="rowitem" key={t.id} data-token={t.id}>
                <span className="ellipsis">
                  <span className="t">{c.tokenName(t.label)}</span>
                  <span className="s">
                    {c.tokenMade(t.createdByName, when)} ·{" "}
                    {t.lastUsedAt ? c.tokenUsed(shortDate(t.lastUsedAt)) : c.tokenUnused}
                  </span>
                </span>
                {asking === t.id ? (
                  <Ask
                    label={c.revoke}
                    ask={c.revokeAsk(t.label)}
                    yes={c.revoke}
                    danger
                    busy={busy}
                    onYes={() => {
                      setAsking(null);
                      onRevoke(t);
                      setTimeout(() => list.current?.focus(), 0);
                    }}
                    onNo={() => {
                      setAsking(null);
                      setTimeout(
                        () =>
                          list.current
                            ?.querySelector<HTMLElement>(`[data-token="${t.id}"] button`)
                            ?.focus(),
                        0,
                      );
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={c.revokeOne(t.label, when)}
                    onClick={() => {
                      clear();
                      setAsking(t.id);
                    }}
                  >
                    {c.revoke}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {view.available && (
        <form className="dir-tokenform" onSubmit={make}>
          <label className="field" htmlFor={labelId}>
            <span>{c.tokenLabel}</span>
            <input
              id={labelId}
              className="input"
              autoComplete="off"
              maxLength={60}
              placeholder={c.tokenLabelHint}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <button type="submit" className="btn primary" aria-disabled={making || busy || undefined}>
            {c.makeToken}
          </button>
        </form>
      )}
      {shown && (
        <div className="ws-link" role="status">
          <label className="field" htmlFor={tokenId}>
            <span>{c.tokenReady}</span>
            <input
              ref={tokenField}
              id={tokenId}
              className="input mono"
              readOnly
              value={shown.token}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          <div className="row">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                void copyText(shown.token).then((ok) => ok && toast(c.copied));
              }}
            >
              {c.copy}
            </button>
            <span className="small muted">{c.tokenNote}</span>
          </div>
        </div>
      )}
    </>
  );
}

const STATES: DirectoryPersonState[] = ["waiting", "member", "inactive", "left"];

function People({ me, org, counts }: { me: string; org: string; counts: DirectoryView["counts"] }) {
  // The people an admin looks for first: the ones who have not signed in yet, when there are any.
  const [state, setState] = useState<DirectoryPersonState>(
    counts.waiting > 0 ? "waiting" : "member",
  );
  const stateId = useId();
  const paged = useServerList(
    (q, offset, limit) =>
      directoryApi
        .people(me, org, { q, offset, limit, state })
        .then((res) => ({ rows: res.people, matched: res.matched, total: res.total })),
    `${org}:${state}:${counts.users}:${counts.members}:${counts.waiting}:${counts.inactive}`,
  );
  return (
    <>
      <h4>{c.peopleTitle}</h4>
      <p className="small muted">{c.peopleLine}</p>
      <div className="dir-filter">
        <div className="field">
          <label htmlFor={stateId}>{c.show}</label>
          <select
            id={stateId}
            className="select sm"
            value={state}
            onChange={(e) => {
              setState(e.target.value as DirectoryPersonState);
              paged.setPage(0);
            }}
          >
            {STATES.map((s) => (
              <option key={s} value={s}>
                {c.state[s]}
              </option>
            ))}
          </select>
        </div>
        <ListFilter list={paged} what={c.people} />
      </div>
      <ul
        className="list"
        aria-label={c.peopleTitle}
        aria-busy={paged.loading || undefined}
        data-directory="people"
      >
        {paged.rows.length === 0 && !paged.loading && (
          <li className="rowitem">
            <span className="small muted">{c.nobody}</span>
          </li>
        )}
        {paged.rows.map((p) => (
          <li className="rowitem" key={p.id}>
            <span className="ellipsis">
              <span className="t">{p.name}</span>
              <span className="s">{p.userName}</span>
            </span>
            <span className="small muted">{c.state[p.state]}</span>
          </li>
        ))}
      </ul>
      {paged.matched > 0 && <ListPager list={paged} what={c.people} />}
      {paged.error && (
        <p className="small danger" role="alert">
          {paged.error}
        </p>
      )}
    </>
  );
}

function Groups({
  me,
  org,
  workspace,
  view,
  onView,
  onError,
}: {
  me: string;
  org: string;
  workspace: Workspace;
  view: DirectoryView;
  onView: (view: DirectoryView) => void;
  onError: (error: string | null) => void;
}) {
  // The teams come with the groups: one a group made a moment ago is not in the page's own list yet.
  const [teams, setTeams] = useState<{ id: string; name: string }[]>(
    workspace.teams.map((t) => ({ id: t.id, name: t.name })),
  );
  const paged = useServerList(
    (q, offset, limit) =>
      directoryApi.groups(me, org, { q, offset, limit }).then((res) => {
        setTeams(res.teams);
        return { rows: res.groups, matched: res.matched, total: res.total };
      }),
    `${org}:${view.counts.groups}:${workspace.teams.length}`,
  );
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const focusRow = (id: string) =>
    setTimeout(
      () => list.current?.querySelector<HTMLElement>(`[data-group="${id}"] select`)?.focus(),
      0,
    );
  const apply = (g: DirectoryGroup, map: GroupMap) => {
    if (busy) return;
    setBusy(true);
    onError(null);
    directoryApi
      .mapGroup(me, org, g.id, map)
      .then((res) => {
        onView(res.directory);
        toast(c.mapped(g.displayName));
        paged.reload();
        // Who leads what and who is an admin follows, wherever the page shows it.
        void reloadMe();
        reloadWorkspaces();
      })
      .catch((err: unknown) => onError(messageOf(err)))
      .finally(() => {
        setBusy(false);
        setAsking(null);
        focusRow(g.id);
      });
  };
  const firstTeam = teams[0]?.id ?? "";
  return (
    <>
      <h4>{c.groupsTitle}</h4>
      <p className="small muted">{c.groupsLine}</p>
      {view.adminsMapped && <p className="small dir-note">{c.adminsNote}</p>}
      <ListFilter list={paged} what={c.groups} />
      <ul
        className="list dir-groups"
        aria-label={c.groupsTitle}
        aria-busy={paged.loading || undefined}
        ref={list}
        data-directory="groups"
      >
        {paged.rows.map((g) => {
          const teamId = g.map.kind === "admins" ? firstTeam : g.map.teamId;
          return (
            <li className="rowitem dir-group" key={g.id} data-group={g.id}>
              <span className="ellipsis">
                <span className="t">{g.displayName}</span>
                <span className="s tnum">{c.groupPeople(g.members)}</span>
              </span>
              {asking === g.id ? (
                <Ask
                  label={c.meansAdmins}
                  ask={c.adminsAsk(g.displayName, g.members)}
                  yes={c.adminsYes}
                  busy={busy}
                  onYes={() => apply(g, { kind: "admins" })}
                  onNo={() => {
                    setAsking(null);
                    focusRow(g.id);
                  }}
                />
              ) : (
                <span className="dir-means">
                  <select
                    className="select sm"
                    aria-label={c.meansLabel(g.displayName)}
                    value={g.map.kind}
                    disabled={busy}
                    onChange={(e) => {
                      const kind = e.target.value;
                      if (kind === "admins") {
                        onError(null);
                        setAsking(g.id);
                      } else if (teamId)
                        apply(g, { kind: kind === "leads" ? "leads" : "team", teamId });
                    }}
                  >
                    <option value="team">{c.meansTeam}</option>
                    <option value="leads">{c.meansLeads}</option>
                    <option value="admins">{c.meansAdmins}</option>
                  </select>
                  {g.map.kind !== "admins" && (
                    <select
                      className="select sm"
                      aria-label={c.teamLabel(g.displayName)}
                      value={g.map.teamId}
                      disabled={busy}
                      onChange={(e) => {
                        if (g.map.kind !== "admins" && e.target.value)
                          apply(g, { kind: g.map.kind, teamId: e.target.value });
                      }}
                    >
                      {teams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <ListPager list={paged} what={c.groups} />
      {paged.error && (
        <p className="small danger" role="alert">
          {paged.error}
        </p>
      )}
    </>
  );
}

function Early({
  on,
  busy,
  onChange,
}: {
  on: boolean;
  busy: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  const noteId = useId();
  return (
    <div className="dir-early">
      <label className="dir-switch" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={on}
          disabled={busy}
          aria-describedby={noteId}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{c.earlyLabel}</span>
      </label>
      <p className="small muted" id={noteId}>
        {c.earlyLine} {on ? c.earlyOn : c.earlyOff}
      </p>
    </div>
  );
}

// ---- the sealing key --------------------------------------------------------------------------

/** One line under the workspace's keys: how they are sealed. For an admin; nothing for anyone else. */
export function SealingKeyLine({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const admin = workspace.role === "admin";
  const loaded = useFetch(
    admin ? () => directoryApi.sealing(me, workspace.id) : null,
    `sealing:${me}:${workspace.id}`,
  );
  const s = loaded.data?.sealing;
  if (!admin || !s) return null;
  const c2 = c.sealing;
  return (
    <div
      className="dir-sealing"
      id={`sealing-${workspace.id}`}
      data-state={s.counts.unreadable > 0 ? "unreadable" : s.counts.previous > 0 ? "pending" : "ok"}
    >
      <h3>
        <Icon d={SEAL_ICON} size={14} />
        {c2.title}
      </h3>
      {!s.configured ? (
        <p className="small">{c2.none}</p>
      ) : (
        <>
          <p className="small">
            {c2.from[s.source]} <span className="tnum">{c2.current(s.counts.current)}</span>
          </p>
          {s.counts.previous > 0 && (
            <p className="small dir-note">{c2.pending(s.counts.previous)}</p>
          )}
          {s.counts.unreadable > 0 && (
            <p className="small danger">{c2.unreadable(s.counts.unreadable)}</p>
          )}
          {s.last && (
            <p className="small muted tnum">
              {c2.last(shortDate(new Date(s.last.at).toISOString()), s.last.rotated)}
            </p>
          )}
        </>
      )}
    </div>
  );
}
