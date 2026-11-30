/**
 * Team skills (`#/skills/:org`, docs/22_skills.md): the workspace's library. The drafts that
 * wait for a lead come first, with Keep, Edit and Dismiss; then the list with each skill's
 * status, scope, uses and where it came from. One skill opens as a document: its body, where
 * it came from (the session, opened at that turn, and what the team corrected), the sessions
 * that used it, and its history. The editor is a plain field with a preview. Import and export
 * speak the open format: a bundle, or one SKILL.md.
 *
 * Members read and propose; leads and admins keep, edit and retire (skillsApi.ts). The page
 * shows the controls a person may use and says who can when they may not.
 */
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Shell, type ShellContext } from "../App.js";
import { type Me, useFetch } from "../api.js";
import { copy } from "../copy.js";
import { EmptyState } from "../empty.js";
import type { Identity } from "../identity.js";
import { navigate, type Route, replaceRoute } from "../router.js";
import { SkillDoc } from "../skillDoc.js";
import {
  type Skill,
  type SkillCan,
  type SkillCorrection,
  type SkillInput,
  type SkillRow,
  saveFile,
  skillDate,
  skillPaths,
  skillsApi,
  tidySkillName,
} from "../skills.js";
import { ICONS, Icon, Loader, toast } from "../ui.js";

const c = copy.skills;
type SkillsRoute = Extract<Route, { name: "skills" }>;
type Filter = "active" | "prompt" | "retired";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The workspaces a person can open skills in: theirs, or the one org of a one-org server. */
function orgsOf(me: Me | null): { id: string; name: string }[] {
  const out = new Map<string, string>();
  for (const p of me?.projects ?? []) out.set(p.orgId, p.orgName);
  if (out.size === 0 && me !== null && me.tenancy !== "workspaces")
    out.set("default", "Default org");
  return [...out.entries()].map(([id, name]) => ({ id, name }));
}

export function Skills({
  route,
  identity,
  me,
  ctx,
}: {
  route: SkillsRoute;
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}) {
  const orgs = useMemo(() => orgsOf(me), [me]);
  // A link from a session knows the project, not the workspace: find it, then go there.
  const viaProject = route.project
    ? (me?.projects.find((p) => p.projectId === route.project)?.orgId ?? orgs[0]?.id ?? null)
    : null;
  const orgId = route.orgId ?? viaProject ?? orgs[0]?.id ?? null;
  useEffect(() => {
    if (route.orgId || !orgId) return;
    replaceRoute(route.skill ? skillPaths.skill(orgId, route.skill) : skillPaths.list(orgId));
  }, [route.orgId, route.skill, orgId]);
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? orgId ?? "";
  const projects = useMemo(
    () =>
      (me?.projects ?? [])
        .filter((p) => p.orgId === orgId)
        .map((p) => ({ id: p.projectId, name: p.name })),
    [me, orgId],
  );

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
  const common = { orgId, orgName, userId: identity.userId, projects, ctx };
  if (route.skillId)
    return (
      <SkillPage key={route.skillId} {...common} skillId={route.skillId} editing={route.edit} />
    );
  return <SkillList {...common} writing={route.write} />;
}

interface Common {
  orgId: string;
  orgName: string;
  userId: string;
  projects: { id: string; name: string }[];
  ctx: ShellContext;
}

/** The page's title row: "Skills · Acme". */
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
    <div className="sk-failed" role="alert">
      <p>
        <b>{c.failed}</b> <span className="small muted">{error}</span>
      </p>
      <button type="button" className="btn sm" onClick={onRetry}>
        {c.retry}
      </button>
    </div>
  );
}

function scopeWord(skill: Pick<SkillRow, "scope">, projects: Common["projects"]): string {
  const id = skill.scope.projectId;
  if (!id) return c.scopeWorkspace;
  return c.scopeProject(projects.find((p) => p.id === id)?.name ?? id);
}

/** "from the session Rate limiter", "written by Lee", "imported from Acme". */
function cameFrom(skill: SkillRow | Skill): string {
  const o = skill.origin;
  if (o.kind === "session") return c.cameFrom.session(o.sessionTitle || o.sessionId || "");
  if (o.kind === "prompt") return c.cameFrom.prompt(o.sessionTitle || o.sessionId || "");
  if (o.kind === "import") return c.cameFrom.import(o.from);
  return c.cameFrom.hand(skill.createdByName || skill.createdBy);
}

// ---- the list ------------------------------------------------------------------------------

function SkillList({
  orgId,
  orgName,
  userId,
  projects,
  ctx,
  writing,
}: Common & { writing: boolean }) {
  const list = useFetch(() => skillsApi.list(orgId, userId), `${orgId}:${userId}`);
  const [filter, setFilter] = useState<Filter>("active");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const importButton = useRef<HTMLButtonElement>(null);
  const data = list.data;
  const can: SkillCan = data?.can ?? { propose: false, manage: false, admin: false };
  const all = data?.skills ?? [];
  const proposals = all.filter((s) => s.status === "proposed");
  const groups: Record<Filter, SkillRow[]> = {
    active: all.filter((s) => s.status === "active" && s.kind === "recipe"),
    prompt: all.filter((s) => s.status === "active" && s.kind === "prompt"),
    retired: all.filter((s) => s.status === "retired"),
  };
  const needle = q.trim().toLowerCase();
  const rows = groups[filter].filter(
    (s) =>
      !needle ||
      `${s.name} ${s.description} ${s.origin.sessionTitle} ${s.createdByName}`
        .toLowerCase()
        .includes(needle),
  );

  const act = (skill: SkillRow, what: "keep" | "retire" | "restore") => {
    setBusy(skill.id);
    skillsApi[what](orgId, userId, skill.id)
      .then(() => {
        toast(
          what === "keep"
            ? c.kept(skill.name)
            : what === "restore"
              ? c.restored(skill.name)
              : skill.status === "proposed"
                ? c.dismissed(skill.name)
                : c.retired(skill.name),
        );
        list.reload();
      })
      .catch((e: unknown) => toast(`${c.actionFailed(`${what} it`)}: ${messageOf(e)}`))
      .finally(() => setBusy(null));
  };
  const exportAll = () => {
    skillsApi
      .exportBundle(orgId, userId)
      .then((bundle) => {
        const n = (bundle as { skills?: unknown[] }).skills?.length ?? 0;
        if (n === 0) {
          toast(c.nothingToExport);
          return;
        }
        saveFile(
          `${orgId}-skills.json`,
          `${JSON.stringify(bundle, null, 2)}\n`,
          "application/json",
        );
        toast(c.exported(n));
      })
      .catch((e: unknown) => toast(`${c.actionFailed("export")}: ${messageOf(e)}`));
  };
  // The box follows the press at once; what the server did not take is put back.
  const [autoPressed, setAutoPressed] = useState<boolean | null>(null);
  const setAuto = (on: boolean) => {
    setAutoPressed(on);
    skillsApi
      .setAutoKeep(orgId, userId, on)
      .then(() => {
        toast(on ? c.autoKeepOn : c.autoKeepOff);
        list.reload();
      })
      .catch((e: unknown) => {
        setAutoPressed(null);
        toast(`${c.actionFailed("change that")}: ${messageOf(e)}`);
      });
  };

  if (writing)
    return (
      <Shell ctx={ctx} title={titleOf(orgName, c.newTitle)}>
        <div className="column page">
          <SkillEditor
            orgId={orgId}
            userId={userId}
            projects={projects}
            leads={can.manage}
            skill={null}
            onDone={(s) => navigate(skillPaths.skill(orgId, s.id))}
            onCancel={() => navigate(skillPaths.list(orgId))}
          />
        </div>
      </Shell>
    );

  return (
    <Shell
      ctx={ctx}
      title={titleOf(orgName)}
      right={
        data && (
          <>
            <button
              ref={importButton}
              type="button"
              className={`btn ghost sm${importing ? " on" : ""}`}
              aria-expanded={importing}
              aria-label={c.importButton}
              title={c.importButton}
              onClick={() => setImporting((v) => !v)}
            >
              <Icon d={ICONS.down} size={14} />
              <span className="lbl">{c.importButton}</span>
            </button>
            <button
              type="button"
              className="btn ghost sm"
              aria-label={c.exportButton}
              title={c.exportButton}
              onClick={exportAll}
            >
              <Icon d={ICONS.export} size={14} />
              <span className="lbl">{c.exportButton}</span>
            </button>
            <a
              className="btn primary sm"
              href={skillPaths.write(orgId)}
              aria-label={c.write}
              title={c.write}
            >
              <Icon d={ICONS.plus} size={14} />
              <span className="lbl">{c.write}</span>
            </a>
          </>
        )
      }
    >
      <div className="column page wide sk-page">
        <div className="lede">
          <h1>{c.title}</h1>
          <p className="lede-line">
            {data ? (
              <>
                {c.lede(groups.active.length, orgName)}{" "}
                {proposals.length > 0 && <b>{c.ledeProposed(proposals.length)}</b>}
              </>
            ) : list.error ? (
              c.what
            ) : (
              c.loading
            )}
          </p>
        </div>

        {!data && list.loading && <Loader kind="shimmer" label={c.loading} rows={4} title />}
        {!data && list.error && (
          <ReadFailed status={list.status} error={list.error} onRetry={list.reload} />
        )}

        {data && importing && (
          <ImportPanel
            orgId={orgId}
            userId={userId}
            leads={can.manage}
            onClose={() => {
              setImporting(false);
              importButton.current?.focus();
            }}
            onDone={() => {
              setImporting(false);
              list.reload();
              importButton.current?.focus();
            }}
          />
        )}

        {data && proposals.length > 0 && (
          <section className="group" aria-label={c.proposals}>
            <div className="sk-group-head">
              <h2>
                {c.proposals} <span className="tnum n">{proposals.length}</span>
              </h2>
              <p className="small muted">{c.proposalsLine}</p>
            </div>
            <ul className="sk-proposals">
              {proposals.map((p) => (
                <li className="sk-proposal" key={p.id}>
                  <div className="sk-row-main">
                    <a className="mono name" href={skillPaths.skill(orgId, p.id)}>
                      {p.name}
                    </a>
                    <span className="pill">{c.kind[p.kind] ?? p.kind}</span>
                    <p className="what">{p.description}</p>
                    <p className="small muted">
                      {cameFrom(p)}
                      {p.origin.turn ? ` · ${c.atTurn(p.origin.turn)}` : ""}
                      {" · "}
                      {skillDate(p.createdAt)}
                    </p>
                  </div>
                  {can.manage ? (
                    <div className="sk-actions">
                      <button
                        type="button"
                        className="btn primary sm"
                        disabled={busy === p.id}
                        aria-label={c.keepLabel(p.name)}
                        onClick={() => act(p, "keep")}
                      >
                        {c.keep}
                      </button>
                      <a
                        className="btn sm"
                        href={skillPaths.edit(orgId, p.id)}
                        aria-label={c.editLabel(p.name)}
                      >
                        {c.edit}
                      </a>
                      <button
                        type="button"
                        className="btn ghost sm"
                        disabled={busy === p.id}
                        aria-label={c.dismissLabel(p.name)}
                        onClick={() => act(p, "retire")}
                      >
                        {c.dismiss}
                      </button>
                    </div>
                  ) : (
                    <p className="small muted sk-waits">{c.memberWaits}</p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {data && all.length === 0 && (
          <EmptyState
            title={c.emptyTitle}
            text={c.emptyLine}
            action={{ label: c.write, onClick: () => navigate(skillPaths.write(orgId)) }}
            quiet={{ label: c.importButton, onClick: () => setImporting(true) }}
          />
        )}

        {data && all.length > 0 && (
          <section className="group" aria-label={c.all}>
            <div className="memtools">
              <fieldset className="seg" aria-label={c.filter}>
                {(["active", "prompt", "retired"] as Filter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={filter === f ? "on" : ""}
                    aria-pressed={filter === f}
                    onClick={() => setFilter(f)}
                  >
                    {c.filters[f]} <span className="tnum n">{groups[f].length}</span>
                  </button>
                ))}
              </fieldset>
              <label className="search">
                <Icon d={ICONS.search} size={14} />
                <input
                  type="search"
                  placeholder={c.search}
                  aria-label={c.search}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </label>
            </div>
            {rows.length === 0 && (
              <p className="muted sk-none">
                {needle
                  ? c.none
                  : filter === "prompt"
                    ? c.emptyPrompts
                    : filter === "retired"
                      ? c.emptyRetired
                      : c.what}
              </p>
            )}
            <ul className="sk-list" hidden={rows.length === 0}>
              {rows.map((s) => (
                <li className={`sk-row${s.status === "retired" ? " retired" : ""}`} key={s.id}>
                  <div className="sk-row-main">
                    <a className="mono name" href={skillPaths.skill(orgId, s.id)}>
                      {s.name}
                    </a>
                    <span className={`pill st-${s.status}`}>{c.status[s.status] ?? s.status}</span>
                    {s.kind === "prompt" && <span className="pill">{c.kind.prompt}</span>}
                    <p className="what">{s.description}</p>
                    <p className="small muted sk-meta">
                      <span>{scopeWord(s, projects)}</span>
                      <span>{c.uses(s.useCount)}</span>
                      <span>{cameFrom(s)}</span>
                      <span className="tnum">{c.version(s.version)}</span>
                    </p>
                  </div>
                  {can.manage && s.status === "retired" && (
                    <div className="sk-actions">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy === s.id}
                        aria-label={`${c.restore} ${s.name}`}
                        onClick={() => act(s, "restore")}
                      >
                        {c.restore}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {data && (
          <section className="sk-setting" aria-label={c.setting}>
            <label className="row">
              <input
                type="checkbox"
                checked={autoPressed ?? data.settings.autoKeep}
                disabled={!can.admin}
                onChange={(e) => setAuto(e.target.checked)}
              />
              <span>{c.autoKeep}</span>
            </label>
            <p className="small muted">
              {c.autoKeepLine} {!can.admin && c.autoKeepAdmin}
            </p>
          </section>
        )}
      </div>
    </Shell>
  );
}

// ---- import --------------------------------------------------------------------------------

function ImportPanel({
  orgId,
  userId,
  leads,
  onClose,
  onDone,
}: {
  orgId: string;
  userId: string;
  leads: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const fileId = useId();
  const pasteId = useId();
  useEffect(() => {
    file.current?.focus();
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const raw = text.trim();
    if (!raw) {
      setError(c.importEmpty);
      return;
    }
    // A bundle is JSON; anything else is read as one SKILL.md.
    let body: { bundle: unknown } | { markdown: string } = { markdown: raw };
    if (raw.startsWith("{")) {
      try {
        body = { bundle: JSON.parse(raw) };
      } catch {
        body = { markdown: raw };
      }
    }
    setBusy(true);
    setError(null);
    skillsApi
      .importBundle(orgId, userId, body)
      .then((r) => {
        toast(c.imported(r.imported.length, leads));
        onDone();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  return (
    <form
      className="sk-import"
      aria-label={c.importTitle}
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="sk-import-head">
        <h2>{c.importTitle}</h2>
        <button
          type="button"
          className="btn ghost sm icon"
          aria-label={c.close}
          title={c.close}
          onClick={onClose}
        >
          <Icon d={ICONS.close} size={14} />
        </button>
      </div>
      <p className="small muted">{c.importLine}</p>
      <label className="field" htmlFor={fileId}>
        <span>{c.importFile}</span>
        <input
          ref={file}
          id={fileId}
          type="file"
          accept=".json,.md,application/json,text/markdown,text/plain"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f)
              f.text()
                .then(setText)
                .catch(() => setError(c.importEmpty));
          }}
        />
      </label>
      <label className="field" htmlFor={pasteId}>
        <span>{c.importPaste}</span>
        <textarea
          id={pasteId}
          className="input mono"
          rows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button type="submit" className="btn primary sm" aria-disabled={busy || undefined}>
          {busy ? c.importing : c.importDo}
        </button>
        <button type="button" className="btn ghost sm" onClick={onClose}>
          {c.cancel}
        </button>
      </div>
    </form>
  );
}

// ---- one skill -----------------------------------------------------------------------------

function SkillPage({
  orgId,
  orgName,
  userId,
  projects,
  ctx,
  skillId,
  editing,
}: Common & { skillId: string; editing: boolean }) {
  const got = useFetch(
    () => skillsApi.get(orgId, userId, skillId),
    `${orgId}:${skillId}:${userId}`,
  );
  const [busy, setBusy] = useState(false);
  const skill = got.data?.skill ?? null;
  const can = got.data?.can ?? { propose: false, manage: false, admin: false };
  const act = (what: "keep" | "retire" | "restore") => {
    if (!skill) return;
    setBusy(true);
    skillsApi[what](orgId, userId, skill.id)
      .then(() => {
        toast(
          what === "keep"
            ? c.kept(skill.name)
            : what === "restore"
              ? c.restored(skill.name)
              : skill.status === "proposed"
                ? c.dismissed(skill.name)
                : c.retired(skill.name),
        );
        got.reload();
      })
      .catch((e: unknown) => toast(`${c.actionFailed(`${what} it`)}: ${messageOf(e)}`))
      .finally(() => setBusy(false));
  };
  const download = () => {
    if (!skill) return;
    skillsApi
      .markdown(orgId, userId, skill.id)
      .then((md) => saveFile("SKILL.md", md, "text/markdown"))
      .catch((e: unknown) => toast(`${c.actionFailed("download it")}: ${messageOf(e)}`));
  };
  const back = (
    <a className="sk-back small" href={skillPaths.list(orgId)}>
      <Icon d={ICONS.back} size={13} />
      {c.all}
    </a>
  );

  if (!skill)
    return (
      <Shell ctx={ctx} title={titleOf(orgName)}>
        <div className="column page">
          {back}
          {got.loading && <Loader kind="shimmer" label={c.loading} rows={4} title />}
          {got.error && (
            <ReadFailed status={got.status} error={got.error} onRetry={got.reload} missing />
          )}
        </div>
      </Shell>
    );

  if (editing)
    return (
      <Shell ctx={ctx} title={titleOf(orgName, c.editTitle(skill.name))}>
        <div className="column page">
          {back}
          {can.manage ? (
            <SkillEditor
              orgId={orgId}
              userId={userId}
              projects={projects}
              leads
              skill={skill}
              onDone={(s) => {
                // The page reads the skill again: what it shows is the version just saved.
                got.reload();
                navigate(skillPaths.skill(orgId, s.id));
              }}
              onCancel={() => navigate(skillPaths.skill(orgId, skill.id))}
            />
          ) : (
            <div role="alert">
              <EmptyState title={c.editTitle(skill.name)} text={c.notAllowedEdit} />
            </div>
          )}
        </div>
      </Shell>
    );

  const o = skill.origin;
  const earlier = skill.useCount - skill.uses.length;
  return (
    <Shell ctx={ctx} title={titleOf(orgName, skill.name)}>
      <div className="column page sk-page sk-one">
        {back}
        <div className="lede">
          <div className="sk-title">
            <h1 className="mono">{skill.name}</h1>
            <span className={`pill st-${skill.status}`}>
              {c.status[skill.status] ?? skill.status}
            </span>
            {skill.kind === "prompt" && <span className="pill">{c.kind.prompt}</span>}
          </div>
          <p className="lede-line">{skill.description}</p>
          <p className="small muted sk-meta">
            <span>{scopeWord(skill, projects)}</span>
            <span>{c.uses(skill.useCount)}</span>
            <span className="tnum">{c.version(skill.version)}</span>
          </p>
          <div className="sk-actions">
            {can.manage && skill.status === "proposed" && (
              <button
                type="button"
                className="btn primary sm"
                disabled={busy}
                onClick={() => act("keep")}
              >
                {c.keep}
              </button>
            )}
            {can.manage && (
              <a className="btn sm" href={skillPaths.edit(orgId, skill.id)}>
                {c.edit}
              </a>
            )}
            {can.manage && skill.status === "proposed" && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => act("retire")}
              >
                {c.dismiss}
              </button>
            )}
            {can.manage && skill.status === "active" && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => act("retire")}
              >
                {c.retire}
              </button>
            )}
            {can.manage && skill.status === "retired" && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => act("restore")}
              >
                {c.restore}
              </button>
            )}
            <button type="button" className="btn ghost sm" onClick={download}>
              <Icon d={ICONS.down} size={14} />
              {c.download}
            </button>
          </div>
          {!can.manage && skill.status === "proposed" && (
            <p className="small muted">{c.memberWaits}</p>
          )}
        </div>

        <section className="sk-body" aria-label={c.body}>
          <SkillDoc body={skill.body} />
        </section>

        <section className="group" aria-label={c.origin}>
          <h2>{c.origin}</h2>
          {o.kind === "hand" && (
            <p>
              {c.originHand(skill.createdByName || skill.createdBy, skillDate(skill.createdAt))}
            </p>
          )}
          {o.kind === "import" && (
            <p>
              {c.originImport(
                o.from,
                skill.createdByName || skill.createdBy,
                skillDate(skill.createdAt),
              )}
            </p>
          )}
          {(o.kind === "session" || o.kind === "prompt") && o.projectId && o.sessionId && (
            <>
              <p>
                {o.kind === "session" ? c.originSession : c.originPrompt}{" "}
                <a
                  href={skillPaths.sessionAt(o.projectId, o.sessionId, o.turn)}
                  aria-label={c.openAtTurn(o.sessionTitle || o.sessionId, o.turn)}
                >
                  <span className="serif">{o.sessionTitle || o.sessionId}</span>
                  {o.turn ? `, ${c.atTurn(o.turn)}` : ""}
                </a>
                {skill.createdAt ? ` · ${skillDate(skill.createdAt)}` : ""}
              </p>
              {o.directive && (
                <p className="sk-directive">
                  <span className="small muted">{c.directive}</span>
                  <span>{o.directive}</span>
                </p>
              )}
              {o.kind === "session" && (
                <>
                  <h3>{c.corrections}</h3>
                  {o.corrections.length === 0 ? (
                    <p className="muted">{c.noCorrections}</p>
                  ) : (
                    <ul className="sk-corrections">
                      {o.corrections.map((x) => (
                        <li key={`${x.kind}:${x.by}:${x.seq}`}>
                          <CorrectionLine x={x} />
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="small muted">
                    {o.draftedBy === "model"
                      ? c.draftedModel(o.model, o.tokens)
                      : c.draftedAssembled}
                  </p>
                </>
              )}
              {o.kind === "prompt" && o.rating !== null && (
                <p className="small muted">{c.ratedAt(o.rating)}</p>
              )}
            </>
          )}
          {skill.keptAt && (
            <p className="small muted">
              {skill.keptBy === "auto"
                ? c.keptAuto(skillDate(skill.keptAt))
                : c.keptBy(skill.keptByName || skill.keptBy || "", skillDate(skill.keptAt))}
            </p>
          )}
          {skill.status === "retired" && skill.retiredAt && (
            <p className="small muted">
              {c.retiredBy(
                skill.retiredByName || skill.retiredBy || "",
                skillDate(skill.retiredAt),
              )}
            </p>
          )}
        </section>

        <section className="group" aria-label={c.usedBy}>
          <h2>
            {c.usedBy} <span className="tnum n">{skill.useCount}</span>
          </h2>
          {skill.uses.length === 0 ? (
            <p className="muted">{c.usedNone}</p>
          ) : (
            <ul className="sk-uses">
              {[...skill.uses].reverse().map((u) => (
                <li key={`${u.sessionId}:${u.turn}:${u.at}`}>
                  <a href={skillPaths.sessionAt(u.projectId, u.sessionId, u.turn)}>
                    <span className="mono">{u.sessionId}</span>, {c.atTurn(u.turn)}
                  </a>
                  <span className="small muted">
                    {projects.find((p) => p.id === u.projectId)?.name ?? u.projectId} ·{" "}
                    {skillDate(u.at)}
                  </span>
                </li>
              ))}
              {earlier > 0 && <li className="small muted">{c.usedMore(earlier)}</li>}
            </ul>
          )}
        </section>

        <section className="group" aria-label={c.history}>
          <h2>{c.history}</h2>
          {skill.history.length === 0 ? (
            <p className="muted">{c.historyNone}</p>
          ) : (
            <ul className="sk-history">
              <li className="small muted">{c.historyCurrent(skill.version)}</li>
              {[...skill.history].reverse().map((v) => (
                <li key={v.version}>
                  <details>
                    <summary>
                      {c.historyRow(v.version, v.byName || v.by, skillDate(v.at))}
                      {v.note && <span className="muted"> · {v.note}</span>}
                    </summary>
                    <p className="small muted">{c.showVersion}</p>
                    <p className="mono small">{v.name}</p>
                    <p>{v.description}</p>
                    <SkillDoc body={v.body} className="old" />
                  </details>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Shell>
  );
}

function CorrectionLine({ x }: { x: SkillCorrection }) {
  const say = c.correction[x.kind];
  const who = x.byName || x.by;
  return (
    <>
      <span>
        {say ? say(who, x.about) : who}
        {x.turn > 0 && <span className="small muted"> · {c.atTurn(x.turn)}</span>}
      </span>
      {x.kind !== "asked" && x.text.trim() && <q>{x.text}</q>}
    </>
  );
}

// ---- the editor ----------------------------------------------------------------------------

function SkillEditor({
  orgId,
  userId,
  projects,
  leads,
  skill,
  onDone,
  onCancel,
}: {
  orgId: string;
  userId: string;
  projects: { id: string; name: string }[];
  /** Whether what is written is in use at once (a lead's) or proposed (a member's). */
  leads: boolean;
  /** The skill being edited, or null for a new one. */
  skill: Skill | null;
  onDone: (skill: Skill) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [body, setBody] = useState(skill?.body ?? "");
  const [projectId, setProjectId] = useState(skill?.scope.projectId ?? "");
  const [kind, setKind] = useState<"recipe" | "prompt">(skill?.kind ?? "recipe");
  const [note, setNote] = useState("");
  const [tab, setTab] = useState<"write" | "preview">("write");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = {
    name: useId(),
    description: useId(),
    body: useId(),
    scope: useId(),
    kind: useId(),
    note: useId(),
    error: useId(),
  };
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!name.trim() || !description.trim() || !body.trim()) {
      setError(c.needsAll);
      return;
    }
    const input: SkillInput = {
      name: name.replace(/-+$/, ""),
      description,
      body,
      projectId: projectId || null,
      ...(skill ? { note } : { kind }),
    };
    setBusy(true);
    setError(null);
    (skill
      ? skillsApi.edit(orgId, userId, skill.id, input)
      : skillsApi.create(orgId, userId, input)
    )
      .then((r) => {
        toast(
          skill
            ? c.saved(r.skill.name, r.skill.version)
            : r.skill.status === "active"
              ? c.kept(r.skill.name)
              : c.proposed(r.skill.name),
        );
        onDone(r.skill);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  return (
    <form
      className="sk-editor"
      aria-label={skill ? c.editTitle(skill.name) : c.newTitle}
      aria-describedby={error ? ids.error : undefined}
      onSubmit={submit}
    >
      <h1>{skill ? c.editTitle(skill.name) : c.newTitle}</h1>
      <div className="field">
        <label htmlFor={ids.name}>{c.name}</label>
        <input
          ref={first}
          id={ids.name}
          className="input mono"
          value={name}
          maxLength={64}
          autoComplete="off"
          aria-describedby={`${ids.name}-hint`}
          onChange={(e) => setName(tidySkillName(e.target.value))}
        />
        <span className="small muted" id={`${ids.name}-hint`}>
          {c.nameHint}
        </span>
      </div>
      <div className="field">
        <label htmlFor={ids.description}>{c.description}</label>
        <textarea
          id={ids.description}
          className="input"
          rows={3}
          maxLength={1024}
          value={description}
          aria-describedby={`${ids.description}-hint`}
          onChange={(e) => setDescription(e.target.value)}
        />
        <span className="small muted" id={`${ids.description}-hint`}>
          {c.descriptionHint}
        </span>
      </div>
      <div className="sk-pair">
        <label className="field" htmlFor={ids.scope}>
          <span>{c.scope}</span>
          <select
            id={ids.scope}
            className="select"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">{c.scopeWorkspace}</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {c.scopeProject(p.name)}
              </option>
            ))}
          </select>
        </label>
        {!skill && (
          <label className="field" htmlFor={ids.kind}>
            <span>{c.kindField}</span>
            <select
              id={ids.kind}
              className="select"
              value={kind}
              onChange={(e) => setKind(e.target.value === "prompt" ? "prompt" : "recipe")}
            >
              <option value="recipe">{c.kindRecipe}</option>
              <option value="prompt">{c.kindPrompt}</option>
            </select>
          </label>
        )}
      </div>
      <div className="field">
        <div className="sk-tabs">
          <label htmlFor={ids.body}>{c.bodyField}</label>
          <fieldset className="seg" aria-label={c.bodyView}>
            {(["write", "preview"] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={tab === t ? "on" : ""}
                aria-pressed={tab === t}
                onClick={() => setTab(t)}
              >
                {t === "write" ? c.writeTab : c.previewTab}
              </button>
            ))}
          </fieldset>
        </div>
        <textarea
          id={ids.body}
          className="input mono sk-bodyfield"
          rows={16}
          hidden={tab !== "write"}
          value={body}
          aria-describedby={`${ids.body}-hint`}
          onChange={(e) => setBody(e.target.value)}
        />
        {tab === "preview" &&
          (body.trim() ? (
            <div className="sk-body preview">
              <SkillDoc body={body} />
            </div>
          ) : (
            <p className="muted sk-body preview">{c.previewEmpty}</p>
          ))}
        <span className="small muted" id={`${ids.body}-hint`}>
          {c.bodyHint}
        </span>
      </div>
      {skill && (
        <div className="field">
          <label htmlFor={ids.note}>{c.note}</label>
          <input
            id={ids.note}
            className="input"
            value={note}
            maxLength={400}
            aria-describedby={`${ids.note}-hint`}
            onChange={(e) => setNote(e.target.value)}
          />
          <span className="small muted" id={`${ids.note}-hint`}>
            {c.noteHint}
          </span>
        </div>
      )}
      {error && (
        <p className="small danger" role="alert" id={ids.error}>
          {error}
        </p>
      )}
      <div className="row">
        <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
          {busy ? c.saving : skill ? c.save : c.saveNew(leads)}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          {c.cancel}
        </button>
      </div>
    </form>
  );
}
