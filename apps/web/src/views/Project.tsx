/**
 * The project page (`#/p/:project`, SCREENS.md §9): the fleet board. The lede in the manager's
 * voice, the direction composer with its constrain / steer segment and the active directions as
 * chips, the agents by crew (hollow apricot ring, serif crew name, mono claims) with one row
 * grammar (dot · serif title · owner · the agent's italic line · token meter · status · the one
 * verb the row waits for), the contention notice in the contention-handoff grammar, and the
 * team's own column: spend by session in the hand, people with the joining wash, team chat and
 * team memory with a conflict asking for a Keep.
 */
import {
  activeClaims,
  type ClaimRecord,
  type FleetContention,
  type ProjectEvent,
  type ProjectState,
  projectBudget,
  resourceKey,
  type SessionSummary,
  usageOf,
} from "@henosis/fleet";
import { compactTokens, formatTokens } from "@henosis/kernel";
import {
  type DirectiveMode,
  type SessionPolicyPatch,
  type Usage,
  type UsageReport,
  usageTotal,
} from "@henosis/protocol";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Shell, type ShellContext } from "../App.js";
import {
  api,
  type EntryRecord,
  type Me,
  type MemoryConflict,
  refOf,
  type SessionRow,
  useFetch,
} from "../api.js";
import { wsUrl } from "../client.js";
import { copy } from "../copy.js";
import { deskApi } from "../desk.js";
import { EmptyState } from "../empty.js";
import type { Identity } from "../identity.js";
import { SESSION_PAGE, useSessionPages, useThrottled, useWindow } from "../paged.js";
import { createSession, ProjectClient } from "../projectClient.js";
import { ReconnectLine } from "../reconnect.js";
import { navigate, paths } from "../router.js";
import { SpendRing, spendTone } from "../SpendRing.js";
import {
  Avatar,
  doingOf,
  ErrorLine,
  ICONS,
  Icon,
  Loader,
  Mark,
  MemoryLine,
  resourceWord,
  Status,
  TeamPill,
  toast,
  useConnectionToasts,
} from "../ui.js";
import { ProjectWork } from "../work/ProjectWork.js";
import { PrivateBadge, PrivateChoice } from "./Desk.js";
import { PolicyFields, policyOf } from "./FirstRun.js";
import { InviteRow } from "./ShareSheet.js";

interface ProjectProps {
  projectId: string;
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}

/**
 * One page per project: moving from one project to another mounts a new page with a socket of
 * its own, so the old socket closing is a goodbye and never reads as a lost connection, and
 * nothing of the last project (its board, its open form) shows under the new name.
 */
export function Project(props: ProjectProps) {
  return <ProjectPage key={props.projectId} {...props} />;
}

const NO_ERRORS: string[] = [];

function ProjectPage({ projectId, identity, me, ctx }: ProjectProps) {
  const client = useMemo(() => new ProjectClient(), []);
  const snap = useSyncExternalStore(
    (fn) => client.subscribe(fn),
    () => client.snapshot,
  );
  useEffect(() => {
    client.connect(wsUrl(), projectId, identity.userId);
    return () => client.disconnect();
  }, [client, projectId, identity.userId]);
  const s = snap.state;
  // Hook point (error-boundary-toasts): server errors and a lost socket as quiet toasts. Until
  // the project has answered, what went wrong is the page's own line, not a toast as well.
  useConnectionToasts(snap.connected, s ? snap.errors : NO_ERRORS);
  const ref = refOf(me, projectId);
  const orgId = s?.orgId || ref.orgId;
  const teamId = s?.teamId || ref.teamId;
  const name = s?.name || ref.name;
  const nameOf = (userId: string) => s?.members[userId]?.name ?? userId;
  const ownerOf = (sessionId: string) => {
    const owner = s?.sessions[sessionId]?.ownerId;
    return owner ? nameOf(owner) : sessionId;
  };
  // The board reads its sessions by page (paged.ts): the live ones and the newest page, older
  // pages when asked for. A busy ledger is read again at most every second and a half, and
  // the heavier cards (spend, work, memory) every five.
  const beat = useThrottled(s?.seq ?? -1, 1_500);
  const slow = useThrottled(s?.seq ?? -1, 5_000);
  const pages = useSessionPages(projectId, beat);
  const rowOf = new Map<string, SessionRow>(pages.rows.map((r) => [r.sessionId, r]));
  // A row as the ledger has it now where this page holds the ledger, else as the page read it;
  // a session registered since the last read is listed at once.
  const newest = pages.rows[0]?.registeredSeq ?? -1;
  const fresh =
    pages.total === null
      ? []
      : Object.values(s?.sessions ?? {}).filter(
          (x) => x.registeredSeq > newest && !rowOf.has(x.sessionId),
        );
  const sessions: SessionSummary[] = [
    ...fresh,
    ...pages.rows.map((r) => s?.sessions[r.sessionId] ?? r),
  ].sort((a, b) => b.registeredSeq - a.registeredSeq);
  const totalSessions = (pages.total ?? 0) + fresh.length;
  const liveSessions = pages.live ?? 0;
  const liveRows = { data: pages.rows, loading: pages.loading };
  // The usage report knows every session's budget (from its log); the ledger only what was reported.
  // Budgets ride on the usage rows: ask for as many sessions as one request may carry.
  const usage = useFetch(
    () => api.usage({ project: projectId }, { sessions: 500 }),
    `${projectId}:u:${slow}`,
  );
  const budgets = useMemo(
    () => new Map((usage.data?.bySession ?? []).map((r) => [r.sessionId, r.budget])),
    [usage.data],
  );
  const groups = groupSessions(sessions);
  const claims = s ? activeClaims(s) : [];
  const allContentions = Object.values(s?.contentions ?? {});
  const open = allContentions.filter((c) => !c.resolved);
  // A page of contentions at a time: the notices are tall, and a ledger can hold many.
  const contentionWindow = useWindow(open.length, CONTENTION_PAGE);
  const resolved = allContentions
    .filter((c) => c.resolved)
    .slice(-3)
    .reverse();
  const myRole = s?.members[identity.userId]?.role ?? "member";
  const lead = myRole === "lead" || myRole === "admin";
  const openSessions = sessions.filter((x) => x.open);
  const tasks = new Set(openSessions.map((x) => x.crew ?? `solo:${x.sessionId}`)).size;
  const approvalsWaiting = openSessions.reduce(
    (n, x) =>
      n +
      (x.report?.pendingApprovals ||
        (rowOf.get(x.sessionId)?.live === "awaiting_approval" ? 1 : 0)),
    0,
  );
  const plansWaiting = openSessions.filter((x) => x.report?.plan?.status === "proposed").length;
  // What waits on a person, most pressing first: the lede says every kind the board shows.
  const waiting = [
    open.length > 0 ? copy.project.contentionWaits(open.length) : null,
    approvalsWaiting > 0 ? copy.project.approvalsWait(approvalsWaiting) : null,
    plansWaiting > 0 ? copy.project.plansWait(plansWaiting) : null,
  ].filter((line): line is string => line !== null);
  // onboarding-empty-states: the new-session row's open state lives here so empty states can open it.
  // Someone who reads this project (it is another team's) is not offered a session to start:
  // the server would refuse it, so the page says who can let them in.
  const mine = me?.projects.find((p) => p.projectId === projectId);
  const readsOnly = mine?.role === "observer";
  const [newOpen, setNewOpen] = useState(() => !readsOnly && location.hash.includes("new=1"));
  // "New session" pressed again while this page is already up: the address changes and the
  // page does not, so the form is opened and brought on screen from here.
  useEffect(() => {
    const onHash = () => {
      if (!location.hash.includes("new=1") || readsOnly) return;
      setNewOpen(true);
      showNewSessionForm();
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, [readsOnly]);
  const inContention = new Set(open.flatMap((c) => c.sessionIds));

  // A project the server does not know (a mistyped or stale link): say so, with a way back,
  // instead of a board and a New session row for something that is not there.
  if (!s && pages.status === 404)
    return (
      <Shell ctx={ctx} title={copy.project.notFoundTitle}>
        <div className="column page wide">
          <EmptyState
            spot="open"
            title={copy.project.notFound}
            text={copy.project.notFoundLine(projectId)}
            action={{ label: copy.project.notFoundBack, href: paths.home() }}
          />
        </div>
      </Shell>
    );

  return (
    <Shell
      ctx={ctx}
      title={name}
      below={
        <ReconnectLine
          reconnecting={snap.reconnecting}
          retry={snap.retry}
          onTryNow={() => client.reconnectNow()}
        />
      }
    >
      <div className="column page wide">
        <div className="lede">
          <h1>{name}</h1>
          {s && (
            <p className="lede-line">
              {pages.total !== null && totalSessions > sessions.length
                ? `${copy.scale.lists.liveFirst(liveSessions, totalSessions)}.`
                : copy.project.agentsOnTasks(openSessions.length, tasks)}{" "}
              {waiting.length > 0 ? (
                <b className="hot">{waiting.join(" ")}</b>
              ) : (
                copy.project.allQuiet
              )}{" "}
              <a href={paths.management(teamId)}>{copy.project.managerView}</a>
            </p>
          )}
        </div>
        {(s || !liveRows.loading) && <ErrorLine errors={snap.errors} />}
        {pages.error && pages.status !== 404 && (
          <p className="small danger" role="alert">
            {pages.error}
          </p>
        )}
        <div className="twocol">
          <div className="maincol">
            <Direction
              state={s}
              identity={identity}
              onPost={(text, mode, scope) =>
                client.send({
                  type: "project.directive",
                  input: { text, mode, scope, supersedes: [], interrupt: false },
                  targets: "all",
                })
              }
              onWithdraw={(id) => client.send({ type: "project.withdraw", directiveId: id })}
            />
            <section className="group" aria-label={copy.project.agents}>
              <div className="row group-head">
                <h2 className="grow">
                  {copy.project.agents}
                  {s && (
                    <span className="count-word">
                      {copy.project.board(
                        pages.total !== null && totalSessions > sessions.length
                          ? totalSessions
                          : openSessions.length,
                        groups.filter(([c]) => c !== null).length,
                      )}
                    </span>
                  )}
                </h2>
              </div>
              {(!s || pages.total === null) && !snap.errors.length && !pages.error && (
                <Loader kind="shimmer" label={copy.wait.project(name, null, null)} rows={3} />
              )}
              {s && pages.total !== null && sessions.length === 0 && (
                <EmptyState
                  spot="open"
                  title={copy.project.noSessionsOn(ref.name)}
                  text={copy.project.emptyLine}
                  {...(readsOnly
                    ? {}
                    : {
                        action: { label: copy.project.startOne, onClick: () => setNewOpen(true) },
                      })}
                  ghost={
                    <>
                      <span>
                        <span className="serif">{copy.project.ghostTitle}</span>
                        <span className="s">{copy.project.ghostLine(identity.name)}</span>
                      </span>
                      <span className="mono">{copy.project.ghostBudget}</span>
                    </>
                  }
                />
              )}
              <div className="board">
                {groups.map(([crew, members]) => (
                  <div key={crew ?? "_solo"} className="crewgroup">
                    <CrewHeader
                      crew={crew}
                      n={members.length}
                      claims={claims.filter((c) =>
                        members.some((m) => m.sessionId === c.sessionId),
                      )}
                    />
                    {members.map((sess) => (
                      <BoardRow
                        key={sess.sessionId}
                        s={sess}
                        row={rowOf.get(sess.sessionId) ?? null}
                        budget={budgets.get(sess.sessionId) ?? sess.report?.budget ?? null}
                        projectId={projectId}
                        nameOf={nameOf}
                        held={inContention.has(sess.sessionId)}
                        lead={lead}
                        canCrew={lead || sess.ownerId === identity.userId}
                        crews={groups.map(([c]) => c).filter((c): c is string => Boolean(c))}
                        onCrew={(crewName) => {
                          client.send({
                            type: "project.crew",
                            sessionId: sess.sessionId,
                            crew: crewName,
                          });
                          setTimeout(() => dispatchEvent(new Event("henosis:fleet")), 300);
                        }}
                      />
                    ))}
                  </div>
                ))}
                {pages.left > 0 && (
                  <div className="list-older">
                    <span className="small muted tnum">
                      {copy.scale.lists.shownOf(
                        sessions.length,
                        totalSessions,
                        copy.scale.lists.sessions,
                      )}
                    </span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={pages.loadingOlder}
                      onClick={pages.older}
                    >
                      {pages.loadingOlder
                        ? copy.scale.lists.loadingOlder
                        : copy.scale.lists.older(Math.min(SESSION_PAGE, pages.left), pages.left)}
                    </button>
                  </div>
                )}
                {readsOnly ? (
                  <p className="rowitem small muted" data-reads-only>
                    {copy.project.readsOnly(mine?.teamName ?? null)}
                  </p>
                ) : (
                  <NewSessionRow
                    open={newOpen}
                    onOpen={setNewOpen}
                    onCreate={(id, title, policy, priv) => {
                      // A private session is private before it exists: the id is put on its
                      // maker's list first, and nothing is made if that did not hold.
                      const first = priv
                        ? deskApi.setPrivacy(identity.userId, projectId, id, { private: true })
                        : Promise.resolve(null);
                      first
                        .then(() =>
                          // A socket of its own that waits for the server's answer, so the session exists
                          // with its policy before the page opens it, even while this socket re-dials.
                          createSession(wsUrl(), {
                            projectId,
                            userId: identity.userId,
                            sessionId: id,
                            title,
                            policy,
                          }).finally(() => navigate(paths.session(projectId, id, title))),
                        )
                        .catch((e: unknown) => toast(e instanceof Error ? e.message : String(e)));
                    }}
                  />
                )}
              </div>
            </section>
            {/* every artifact has its session: what the sessions wrote, and the way back (work/ProjectWork.tsx) */}
            {s && <ProjectWork projectId={projectId} seq={slow} />}
            {(open.length > 0 || resolved.length > 0) && (
              <section className="group" id="contentions" aria-label={copy.project.contentions}>
                <h2>{copy.project.contentions}</h2>
                {open.slice(0, contentionWindow.shown).map((c) => (
                  <ContentionNotice
                    key={c.id}
                    c={c}
                    state={s}
                    lead={lead}
                    leadName={leadNameOf(s)}
                    onResolve={(winner, note) =>
                      client.send({
                        type: "fleet.resolve",
                        contentionId: c.id,
                        winnerSessionId: winner,
                        note,
                      })
                    }
                  />
                ))}
                {contentionWindow.left > 0 && (
                  <div className="list-older">
                    <span className="small muted tnum">
                      {copy.scale.lists.shownOf(
                        contentionWindow.shown,
                        open.length,
                        copy.scale.lists.contentions,
                      )}
                    </span>
                    <button type="button" className="btn ghost sm" onClick={contentionWindow.more}>
                      {copy.scale.lists.moreContentions(
                        Math.min(CONTENTION_PAGE, contentionWindow.left),
                      )}
                    </button>
                  </div>
                )}
                {resolved.map((c) => (
                  <div className="notice quiet folded" key={c.id}>
                    <span>
                      <span className="kind">{copy.project.resolvedWord}</span>{" "}
                      <span className="mono">{resourceWord(c.resource)}</span>
                      {c.winnerSessionId
                        ? ` · ${copy.project.forWinner(ownerOf(c.winnerSessionId))}`
                        : c.note
                          ? ` · ${c.note}`
                          : ""}{" "}
                      <span className="edited">{copy.stream.edited}</span>
                    </span>
                    {c.winnerSessionId && (
                      <a
                        className="btn ghost sm"
                        href={paths.session(projectId, c.winnerSessionId)}
                      >
                        {copy.project.replay}
                      </a>
                    )}
                  </div>
                ))}
              </section>
            )}
            {/* share-invite: the project id and the users.json membership instruction. */}
            <InviteRow
              projectId={projectId}
              state={s}
              me={identity.userId}
              byInvitation={me?.tenancy === "workspaces"}
            />
            {snap.brief && (
              <details className="group fold">
                <summary>
                  <h2>{copy.project.brief}</h2>
                </summary>
                <pre className="brief">{snap.brief}</pre>
              </details>
            )}
          </div>
          <aside className="sidecol">
            <SpendCard
              state={s}
              usage={usage.data}
              budgets={budgets}
              projectId={projectId}
              nameOf={nameOf}
              lead={lead}
              onBudget={(tokenBudget) =>
                client.send({ type: "project.policy", policy: { tokenBudget } })
              }
            />
            <People
              state={s}
              rows={liveRows.data ?? []}
              events={snap.events}
              me={identity.userId}
            />
            <TeamChat
              notes={s?.notes ?? []}
              me={identity.userId}
              nameOf={nameOf}
              onSay={(text) => client.send({ type: "project.note", text })}
            />
            <TeamMemory
              orgId={orgId}
              teamId={teamId}
              projectId={projectId}
              seq={slow}
              me={identity}
              onStart={() => !readsOnly && setNewOpen(true)}
            />
          </aside>
        </div>
      </div>
    </Shell>
  );
}

/** Contentions, members and memory entries drawn before "show more". */
const CONTENTION_PAGE = 10;
const PEOPLE_PAGE = 12;
const MEMORY_CARD_PAGE = 40;

function leadNameOf(s: ProjectState | null): string | null {
  const l = Object.values(s?.members ?? {}).find((m) => m.role === "lead" || m.role === "admin");
  return l?.name ?? null;
}

function statusOf(s: SessionSummary, live: SessionRow["live"], held: boolean): string {
  if (!s.open) return "closed";
  if (live) return live;
  if (held) return "blocked";
  return s.report?.status ?? "idle";
}

/** Crewed sessions first under their crew name, then the solo ones. Open before closed. */
function groupSessions(sessions: SessionSummary[]): [string | null, SessionSummary[]][] {
  const crews = new Map<string, SessionSummary[]>();
  const solo: SessionSummary[] = [];
  for (const s of sessions) {
    if (s.open && s.crew) crews.set(s.crew, [...(crews.get(s.crew) ?? []), s]);
    else solo.push(s);
  }
  const out: [string | null, SessionSummary[]][] = [...crews.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  );
  if (solo.length) out.push([null, solo.sort((a, b) => Number(b.open) - Number(a.open))]);
  return out;
}

/** The crew header as the rail draws it: hollow apricot ring, serif name, the crew's claims in mono. */
function CrewHeader({
  crew,
  n,
  claims,
}: {
  crew: string | null;
  n: number;
  claims: ClaimRecord[];
}) {
  return (
    <div className={`crewhead${crew ? "" : " solo"}`}>
      <span className="ring" aria-hidden="true" />
      <span className="serif name">{crew ?? copy.project.solo}</span>
      <span className="faint small">
        {crew ? copy.project.crewOnTask(n) : copy.project.soloLine}
      </span>
      {claims.slice(0, 3).map((c) => (
        <span className="claim mono" key={c.id}>
          {resourceWord(resourceKey(c.resource))}
        </span>
      ))}
    </div>
  );
}

/** "48.2k of 120k" · "no budget" · "spent": the spend ring's 18 px cut, then the mono number. */
function RowMeter({
  usage,
  budget,
  closed,
  what,
}: {
  usage: Usage;
  budget: number | null;
  closed: boolean;
  what: string;
}) {
  const used = usageTotal(usage);
  const tone = spendTone(used, budget);
  return (
    <span className="rowmeter" data-tone={tone}>
      {tone !== "none" && (
        <SpendRing
          size="row"
          input={usage.input}
          output={usage.output}
          budget={budget}
          what={what}
        />
      )}
      <span className="figures">
        <span className="tnum used">{compactTokens(used)}</span>
        <span className="faint small">
          {closed
            ? copy.project.spent
            : budget
              ? copy.project.ofBudget(compactTokens(budget))
              : copy.project.noBudget}
        </span>
      </span>
      {tone === "over" && <span className="small spend-state">{copy.usage.over}</span>}
      {tone === "near" && <span className="small spend-state">{copy.usage.nearing}</span>}
    </span>
  );
}

function BoardRow({
  s,
  row,
  budget,
  projectId,
  nameOf,
  held,
  lead,
  canCrew,
  crews,
  onCrew,
}: {
  s: SessionSummary;
  row: SessionRow | null;
  budget: number | null;
  projectId: string;
  nameOf: (id: string) => string;
  held: boolean;
  lead: boolean;
  canCrew: boolean;
  crews: string[];
  onCrew: (crew: string | null) => void;
}) {
  const status = statusOf(s, row?.live ?? null, held);
  const pending = s.report?.pendingApprovals ?? 0;
  const [naming, setNaming] = useState(false);
  const [crewName, setCrewName] = useState("");
  const online = (row?.people ?? []).filter((p) => p.online);
  const others = online.filter((p) => p.id !== s.ownerId).map((p) => p.name);
  const doing = row && !row.hidden ? doingOf(row) : null;
  const title = s.title || s.sessionId;
  // A private session a lead is not on the list of: it exists and spends, and opens for nobody else.
  const hidden = row?.hidden === true;
  const href = hidden ? undefined : paths.session(projectId, s.sessionId);
  // The one verb the row waits for; nothing on a running row.
  const verb: { label: string; href: string } | null = !href
    ? null
    : !s.open
      ? { label: copy.project.replay, href }
      : s.report?.plan?.status === "proposed"
        ? { label: copy.project.rate, href }
        : held && lead
          ? { label: copy.project.pickForLead, href: "#contentions" }
          : status === "awaiting_approval" || pending > 0
            ? { label: copy.team.approve, href }
            : null;
  // A proposed plan holds the session until people rate it: the row says so, not "Idle".
  const rating =
    s.open && s.report?.plan?.status === "proposed" && (status === "idle" || status === "paused");
  return (
    <div
      className={`rowitem agentrow${held ? " held" : ""}${!s.open ? " closed" : ""}`}
      data-status={status}
    >
      <span className={`dot ${rating || status === "awaiting_approval" ? "awaiting" : status}`} />
      <a className="what" href={href}>
        <span className="t serif">
          {title}
          {row && <TeamPill row={row} />}
          {row?.private && <PrivateBadge />}
        </span>
        <span className="s">
          <span className="owner">
            {nameOf(s.ownerId)}
            {others.length ? copy.project.withOthers(others) : ""}
          </span>
          {hidden && ` · ${copy.privacy.leadSees}`}
          {doing ? (
            <>
              {" · "}
              <span className="serif i">
                {doing.lead} {doing.text}
              </span>
            </>
          ) : s.report?.goal ? (
            <>
              {" · "}
              <span className="serif i">{s.report.goal}</span>
            </>
          ) : null}
          {pending > 0 && (
            <span className="warn-ink">{copy.project.approvalsWaiting(pending)}</span>
          )}
          {held && <span className="warn-ink"> · {copy.project.inContention}</span>}
        </span>
      </a>
      <RowMeter usage={usageOf(s)} budget={budget} closed={!s.open} what={title} />
      {/* status and the one verb share a track of their own, so both line up down the board:
          side by side where the board is wide, the verb under the status where it is not */}
      <span className="state">
        {rating ? (
          <span className="status awaiting">{copy.plan.status.proposed}</span>
        ) : (
          <Status status={status} />
        )}
        <span className="act">
          {verb && (
            <a className="btn ghost sm" href={verb.href}>
              {verb.label}
            </a>
          )}
          {canCrew && s.open && (
            <details className="overflow">
              <summary className="btn ghost sm icon" aria-label={copy.project.more}>
                <span aria-hidden="true">⋯</span>
              </summary>
              <div className="menu">
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={(e) => {
                    (
                      e.currentTarget.closest("details") as HTMLDetailsElement | null
                    )?.removeAttribute("open");
                    if (s.crew) onCrew(null);
                    else setNaming(true);
                  }}
                >
                  {s.crew ? copy.project.leaveCrew : copy.project.teamUp}
                </button>
              </div>
            </details>
          )}
        </span>
      </span>
      {naming && (
        <form
          className="row crewform"
          onSubmit={(e) => {
            e.preventDefault();
            if (!crewName.trim()) return;
            onCrew(crewName.trim());
            setNaming(false);
            setCrewName("");
          }}
        >
          <input
            className="input grow"
            list={`crews-${s.sessionId}`}
            aria-label={copy.project.crewName}
            placeholder={copy.project.crewNameHint}
            value={crewName}
            onChange={(e) => setCrewName(e.target.value)}
          />
          <datalist id={`crews-${s.sessionId}`}>
            {crews.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <button type="submit" className="btn primary sm" disabled={!crewName.trim()}>
            {copy.project.teamUp}
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setNaming(false)}>
            {copy.project.cancel}
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * The contention notice in the contention-handoff grammar: the stripe in `--warn`, a serif
 * sentence naming the resource, the rule line ("Both owners see this too · the lead picks"),
 * two numbered sides with the agent's one-line read, and the lead's "Cy wins / Bo wins / Dismiss".
 */
function ContentionNotice({
  c,
  state,
  lead,
  leadName,
  onResolve,
}: {
  c: FleetContention;
  state: ProjectState | null;
  lead: boolean;
  leadName: string | null;
  onResolve: (winner: string | null, note: string) => void;
}) {
  const ownerOf = (sid: string) => {
    const owner = state?.sessions[sid]?.ownerId;
    return owner ? (state?.members[owner]?.name ?? owner) : sid;
  };
  const lead_ =
    c.kind === "claim"
      ? copy.project.twoWant
      : c.kind === "merge-conflict"
        ? `${copy.project.mergeConflictOn} `
        : `${copy.project.overlapOn} `;
  return (
    <div className="notice contention">
      <span className="kind">{copy.project.contentions}</span>
      <p className="serif sentence">
        {lead_}
        <span className="mono">{resourceWord(c.resource)}</span>.
      </p>
      <p className="rule small">
        {copy.project.bothSee} · {copy.project.leadPicks(leadName)}
        {c.detail ? ` · ${c.detail}` : ""}
      </p>
      <ol className="sides">
        {c.sessionIds.map((sid) => {
          const ss = state?.sessions[sid];
          return (
            <li key={sid}>
              <span className="serif">{ss?.title ?? sid}</span>
              <span className="small muted"> · {copy.team.agentOf(ownerOf(sid))}</span>
              {ss?.report?.summary && (
                <span className="small faint i serif"> · {ss.report.summary.slice(0, 120)}</span>
              )}
            </li>
          );
        })}
      </ol>
      {lead && (
        <div className="actions">
          {c.sessionIds.map((sid) => (
            <button key={sid} type="button" className="btn sm" onClick={() => onResolve(sid, "")}>
              {copy.project.wins(ownerOf(sid))}
            </button>
          ))}
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => onResolve(null, copy.project.dismissed)}
          >
            {copy.project.dismiss}
          </button>
        </div>
      )}
    </div>
  );
}

/** Spend by session: bars in the hand (one series), the project budget line, Edit budget for a lead. */
function SpendCard({
  state,
  usage,
  budgets,
  projectId,
  nameOf,
  lead,
  onBudget,
}: {
  state: ProjectState | null;
  usage: UsageReport | null;
  budgets: Map<string, number | null>;
  projectId: string;
  nameOf: (id: string) => string;
  lead: boolean;
  onBudget: (tokenBudget: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const rows = (usage?.bySession ?? [])
    .map((r) => ({ ...r, total: r.usage.input + r.usage.output }))
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, 6);
  const max = Math.max(...rows.map((r) => r.total), 1);
  const total = usage ? usage.totals.input + usage.totals.output : 0;
  const b = state ? projectBudget(state, budgets) : null;
  const cap = b?.budget ? b.budget : null;
  const tone = spendTone(total, cap);
  // Plans: did the agents come in under their estimates?
  const plans = Object.values(state?.sessions ?? {})
    .map((s) => s.report?.plan)
    .filter((p): p is NonNullable<typeof p> => Boolean(p && p.estTokens > 0 && p.actualTokens > 0));
  const est = plans.reduce((n, p) => n + p.estTokens, 0);
  const act = plans.reduce((n, p) => n + p.actualTokens, 0);
  return (
    <section className="card spend" data-tone={tone} aria-label={copy.project.spend}>
      <div className="row">
        <span className="kicker grow">{copy.project.spend}</span>
        {b?.budget ? (
          <span className="small faint">
            {copy.project.budgetWord} <span className="tnum">{compactTokens(b.budget)}</span>
          </span>
        ) : null}
      </div>
      <div className="spend-fig">
        <SpendRing
          size="card"
          input={usage?.totals.input ?? 0}
          output={usage?.totals.output ?? 0}
          cacheRead={usage?.cache.read ?? 0}
          budget={cap}
          what={copy.project.spendWhat}
        />
        <p className="spend-words">
          <span className="spend-figures">
            <b className="tnum">{formatTokens(total)}</b>{" "}
            {cap === null
              ? copy.usage.tokens
              : `${copy.usage.of(formatTokens(cap))} ${copy.usage.tokens}`}
          </span>
          {cap !== null && (
            <span className="spend-state">
              {tone === "over"
                ? copy.usage.overBy(formatTokens(total - cap))
                : tone === "near"
                  ? copy.usage.nearing
                  : copy.usage.leftOf(formatTokens(cap - total))}
            </span>
          )}
          <span className="spend-sessions">
            {cap !== null &&
              tone === "near" &&
              `${copy.usage.leftOf(formatTokens(cap - total))} · `}
            {copy.project.sessionsCounted(usage?.sessionsTotal ?? usage?.bySession.length ?? 0)}
          </span>
        </p>
      </div>
      <ul className="handbars">
        {rows.map((r) => (
          <li key={r.sessionId}>
            <a className="bar-row" href={paths.session(projectId, r.sessionId)}>
              <span className="bar-label ellipsis">
                <span className="owner">{nameOf(r.ownerId)}</span>{" "}
                <span className="faint">{r.title || r.sessionId}</span>
              </span>
              <span className="bar-track" aria-hidden="true">
                <span className="bar-seg seg-hand" style={{ width: `${(r.total / max) * 100}%` }} />
              </span>
              <span className="bar-value tnum">{compactTokens(r.total)}</span>
            </a>
          </li>
        ))}
        {rows.length === 0 && <li className="muted small">{copy.viz.nothingYet}</li>}
      </ul>
      <p className="small foot">
        {b?.budget ? (
          <>
            {b.source === "project" ? copy.project.budgetSet : copy.project.budgetSum} ·{" "}
            {copy.project.nothingCutOff}
          </>
        ) : (
          copy.project.budgetNone
        )}
        {plans.length > 0 && est !== act && (
          <>
            <br />
            <span className={est > act ? "ok-ink" : "warn-ink"}>
              {est > act
                ? copy.project.underPlans(compactTokens(est - act))
                : copy.project.overPlans(compactTokens(act - est))}
            </span>
          </>
        )}
      </p>
      {lead && !editing && (
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => {
            setDraft(b?.source === "project" && b.budget ? String(b.budget) : "");
            setEditing(true);
          }}
        >
          {copy.project.editBudget}
        </button>
      )}
      {lead && editing && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const n = draft.trim() ? Number(draft.replace(/[^0-9]/g, "")) : null;
            if (n !== null && !(n > 0)) return;
            onBudget(n);
            setEditing(false);
          }}
        >
          <input
            className="input mono grow"
            inputMode="numeric"
            aria-label={copy.project.projectBudget}
            placeholder={copy.project.projectBudgetHint}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" className="btn primary sm">
            {copy.project.save}
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setEditing(false)}>
            {copy.project.cancel}
          </button>
        </form>
      )}
    </section>
  );
}

/** People on the project: role, who is here, and the joining wash for whoever just joined the circle. */
function People({
  state,
  rows,
  events,
  me,
}: {
  state: ProjectState | null;
  rows: SessionRow[];
  events: ProjectEvent[];
  me: string;
}) {
  const online = new Set(rows.flatMap((r) => r.people.filter((p) => p.online).map((p) => p.id)));
  // The reader and whoever is here first; a company's project lists a page of members at a time.
  const rank = (m: { userId: string }) => (m.userId === me ? 0 : online.has(m.userId) ? 1 : 2);
  const members = Object.values(state?.members ?? {})
    .filter((m) => m.present)
    .sort((a, b) => rank(a) - rank(b));
  const win = useWindow(members.length, PEOPLE_PAGE);
  // The joining wash: a join at the tail of the ledger (its last dozen events) is "just joined".
  const tail = events.slice(-12);
  let joined: { userId: string; name: string } | null = null;
  for (const e of [...tail].reverse())
    if (e.kind === "project.member.joined") {
      joined = e.payload;
      break;
    }
  const roleWord = (role: string) =>
    role === "lead"
      ? copy.project.leadWord
      : role === "admin"
        ? copy.project.adminWord
        : copy.project.memberWord;
  return (
    <section className="card" aria-label={copy.project.people}>
      <div className="row">
        <span className="kicker grow">{copy.project.people}</span>
        <span className="small faint">
          {copy.project.membersHere(members.length, [...online].length)}
        </span>
      </div>
      {joined && (
        <div className="wash">
          <Mark size={24} />
          <span className="serif">{copy.project.joinedCircle(joined.name)}</span>
        </div>
      )}
      <ul className="people">
        {members.slice(0, win.shown).map((m) => (
          <li key={m.userId}>
            <span className={`ring${online.has(m.userId) ? " on" : ""}`}>
              <Avatar id={m.userId} name={m.name} />
            </span>
            <span className="who">
              <span className="n">
                {m.name}
                {m.userId === me && <span className="faint"> {copy.project.you}</span>}
              </span>
              <span className="r">
                {roleWord(m.role)}
                {online.has(m.userId) ? ` · ${copy.team.online}` : ""}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {win.left > 0 && (
        <button type="button" className="btn ghost sm list-more" onClick={win.more}>
          {copy.scale.rail.showMore(Math.min(PEOPLE_PAGE, win.left), win.left)}
        </button>
      )}
    </section>
  );
}

/** The project's own channel: short messages between the people on it, kept in the ledger. */
function TeamChat({
  notes,
  me,
  nameOf,
  onSay,
}: {
  notes: { actor: string; text: string; seq: number }[];
  me: string;
  nameOf: (id: string) => string;
  onSay: (text: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <section className="card" aria-label={copy.project.chat}>
      <div className="row">
        <h2 className="grow kicker">{copy.project.chat}</h2>
        <span className="small faint">{copy.project.keptInLedger}</span>
      </div>
      <div className="chat">
        {notes.length === 0 && <p className="muted">{copy.project.chatEmpty}</p>}
        {notes.slice(-40).map((n) => (
          <div className={`line${n.actor === me ? " mine" : ""}`} key={n.seq}>
            <span className="who">{n.actor === me ? copy.project.chatYou : nameOf(n.actor)}</span>
            <span className="what">{n.text}</span>
          </div>
        ))}
      </div>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          const t = text.trim();
          if (!t) return;
          onSay(t);
          setText("");
        }}
      >
        <input
          className="input grow"
          aria-label={copy.project.chatSay}
          placeholder={copy.project.chatSayHint}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="btn sm" disabled={!text.trim()}>
          {copy.project.chatSend}
        </button>
      </form>
    </section>
  );
}

/**
 * The New session form, brought on screen with the caret in its first field. On a phone the
 * form sits below the fold; left there, the first box a person sees is the project's
 * direction, and a task typed into it becomes a direction for every session.
 */
function showNewSessionForm(): void {
  setTimeout(() => {
    try {
      const field = document.querySelector<HTMLInputElement>(
        `.rowitem.form input[aria-label="${copy.project.title}"]`,
      );
      (field?.closest("form") ?? field)?.scrollIntoView({ block: "center" });
      field?.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }, 0);
}

function NewSessionRow({
  open,
  onOpen: setOpen,
  onCreate,
}: {
  open: boolean;
  onOpen: (open: boolean) => void;
  onCreate: (id: string, title: string, policy: SessionPolicyPatch, priv: boolean) => void;
}) {
  const [id, setId] = useState(`s-${Date.now().toString(36)}`);
  const [title, setTitle] = useState("");
  const [planFirst, setPlanFirst] = useState(true);
  const [budget, setBudget] = useState("");
  const [priv, setPriv] = useState(false);
  // However the form came to be open (its button, an empty state, a link ending in ?new=1),
  // it is on screen and focus is in its first field, not left on the page.
  useEffect(() => {
    if (open) showNewSessionForm();
  }, [open]);
  if (!open)
    return (
      <button type="button" className="rowitem new" onClick={() => setOpen(true)}>
        <span className="row">
          <Icon d={ICONS.plus} size={14} />
          {copy.project.newSession}
        </span>
      </button>
    );
  return (
    <form
      className="rowitem form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!id.trim()) return;
        onCreate(id.trim(), title.trim() || id.trim(), policyOf(planFirst, budget), priv);
      }}
    >
      <input
        className="input grow"
        aria-label={copy.project.title}
        placeholder={copy.project.titleHint}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <input
        className="input mono"
        style={{ width: 150 }}
        aria-label={copy.project.sessionId}
        value={id}
        onChange={(e) => setId(e.target.value)}
      />
      <button type="submit" className="btn primary sm">
        {copy.project.open}
      </button>
      <PolicyFields
        planFirst={planFirst}
        budget={budget}
        onPlanFirst={setPlanFirst}
        onBudget={setBudget}
        idPrefix="project"
      />
      <PrivateChoice checked={priv} onChange={setPriv} />
    </form>
  );
}

/**
 * The direction composer: a field, the constrain / steer segment, the hint that it enters every
 * session above owner rank, a chocolate send; the active directions as chips under it (italic
 * serif mode tag on apricot wash for constrain, plain for steer; author and Withdraw on your own).
 */
function Direction({
  state,
  identity,
  onPost,
  onWithdraw,
}: {
  state: ProjectState | null;
  identity: Identity;
  onPost: (text: string, mode: DirectiveMode, scope: string) => void;
  onWithdraw: (id: string) => void;
}) {
  const [text, setText] = useState("");
  const [mode, setMode] = useState<DirectiveMode>("constrain");
  const active = Object.values(state?.directives ?? {})
    .filter((d) => d.status === "active")
    .sort((a, b) => b.seq - a.seq);
  return (
    <section className="group direction">
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          onPost(text.trim(), mode, "goal");
          setText("");
        }}
      >
        <input
          type="text"
          aria-label={copy.project.direction}
          placeholder={copy.project.directionHint}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="bar">
          <fieldset className="seg" aria-label={copy.project.directionMode}>
            {(["constrain", "steer"] as DirectiveMode[]).map((m) => (
              <button
                key={m}
                type="button"
                className={mode === m ? "on" : ""}
                aria-pressed={mode === m}
                title={m === "constrain" ? copy.project.constrainHint : copy.project.steerHint}
                onClick={() => setMode(m)}
              >
                {m === "constrain" ? copy.project.constrain : copy.project.steer}
              </button>
            ))}
          </fieldset>
          <span className="hint small faint">{copy.project.directionNote}</span>
          <div className="right">
            <button
              type="submit"
              className="send"
              aria-label={copy.project.setDirection}
              disabled={!text.trim()}
            >
              <Icon d={ICONS.send} />
            </button>
          </div>
        </div>
      </form>
      {active.length > 0 && (
        <div className="chips directions">
          {active.map((d) => {
            const mine = d.author === identity.userId;
            const author = state?.members[d.author]?.name ?? d.author;
            return (
              <span className={`chip dirchip${mine ? " mine" : ""}`} key={d.id}>
                <span className={`mode serif i ${d.input.mode}`}>{d.input.mode}</span>
                <span className="text">{d.input.text}</span>
                <Avatar id={d.author} name={author} />
                <span className="faint small">{mine ? copy.project.you : author}</span>
                {mine && (
                  <button
                    type="button"
                    className="x withdraw"
                    aria-label={copy.project.withdraw(d.input.text)}
                    onClick={() => onWithdraw(d.id)}
                  >
                    {copy.project.withdrawWord}
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}
    </section>
  );
}

function TeamMemory({
  orgId,
  teamId,
  projectId,
  seq,
  me,
  onStart,
}: {
  orgId: string;
  teamId: string;
  projectId: string;
  seq: number;
  me: Identity;
  /** The empty state's one action: open the new-session row. */
  onStart?: () => void;
}) {
  // Two small reads, not the workspace's whole memory: the project's own latest entries, and
  // the latest of the workspace (where the team's and the organisation's sit).
  const feed = useFetch(async () => {
    const [mine, latest] = await Promise.all([
      api.memory(orgId, { project: projectId, status: "active", limit: MEMORY_CARD_PAGE }),
      api.memory(orgId, { status: "active", limit: MEMORY_CARD_PAGE }),
    ]);
    const seen = new Set(mine.entries.map((e) => e.id));
    const known = new Set(mine.conflicts.map((c) => c.id));
    return {
      ...mine,
      entries: [...mine.entries, ...latest.entries.filter((e) => !seen.has(e.id))],
      conflicts: [...mine.conflicts, ...latest.conflicts.filter((c) => !known.has(c.id))],
    };
  }, `${orgId}:${projectId}:${seq}`);
  const entries = useMemo(() => {
    const all = (feed.data?.entries ?? []).filter(
      (e) =>
        e.status === "active" &&
        e.kind !== "retraction" &&
        e.kind !== "conflict" &&
        (!e.scope.projectId || e.scope.projectId === projectId) &&
        (!e.scope.teamId || e.scope.teamId === teamId),
    );
    return all.sort((a, b) => b.seq - a.seq);
  }, [feed.data, projectId, teamId]);
  const byId = new Map<string, EntryRecord>(entries.map((e) => [e.id, e]));
  const conflicts: MemoryConflict[] = (feed.data?.conflicts ?? []).filter(
    (c) => !c.resolved && c.entryIds.some((id) => byId.has(id)),
  );
  const inConflict = new Set(conflicts.flatMap((c) => c.entryIds));
  const rest = entries.filter((e) => !inConflict.has(e.id));
  const keep = (c: MemoryConflict, winnerId: string) =>
    api
      .memoryKeep(orgId, me.userId, c.id, winnerId)
      .then(() => feed.reload())
      .catch((e: unknown) =>
        toast(`${copy.memory.failed("keep")}: ${e instanceof Error ? e.message : String(e)}`),
      );
  return (
    <section className="card" aria-label={copy.project.teamMemory}>
      <div className="row">
        <h2 className="grow kicker">{copy.project.teamMemory}</h2>
        <a className="small" href={paths.memory(orgId, { team: teamId, project: projectId })}>
          {copy.project.allMemory}
        </a>
      </div>
      {feed.error && <p className="small danger">{feed.error}</p>}
      {conflicts.map((c) => {
        const sides = c.entryIds
          .map((id) => byId.get(id))
          .filter((e): e is EntryRecord => Boolean(e));
        return (
          <div className="notice contention memconflict" key={c.id}>
            <span>
              {copy.project.disagree(sides.length)}
              <span className="mono">{c.key}</span>.
            </span>
            {sides.map((e) => (
              <div className="side" key={e.id}>
                <MemoryLine e={e} conflict />
                <button type="button" className="btn sm" onClick={() => keep(c, e.id)}>
                  {copy.memory.keepThis}
                </button>
              </div>
            ))}
          </div>
        );
      })}
      {rest.length === 0 && !feed.error && feed.loading && (
        <Loader kind="shimmer" label={copy.wait.rows} rows={2} />
      )}
      {rest.length === 0 && conflicts.length === 0 && !feed.error && !feed.loading && (
        <EmptyState
          spot="memory"
          text={copy.project.memoryEmptyHint}
          action={onStart ? { label: copy.project.startSession, onClick: onStart } : null}
        />
      )}
      <div className="memlist">
        {rest.slice(0, 6).map((e) => (
          <MemoryLine key={e.id} e={e} />
        ))}
      </div>
    </section>
  );
}
