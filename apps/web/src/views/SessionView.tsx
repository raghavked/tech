/**
 * The session as a room (session-view): the title row with the status and turn, the Team pill,
 * the token chip and the presence stack; the stream of the three message shapes, the plan, the
 * approvals and the join lines; the composer; and one drawer with two faces, Team | Details.
 * The scrubber under the title row folds the session back to any turn, in the client.
 *
 * The stream's parts live in src/stream: Message (the shapes, steps, the join line, the edge
 * of the past), ApprovalNotice, PlanCard, Composer, Drawer and TokenMeter.
 */
import {
  compactTokens,
  isRatingsRule,
  planWaiting,
  resumeFacts,
  ruleFor,
  type SessionState,
} from "@henosis/kernel";
import { usageTotal } from "@henosis/protocol";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Shell, type ShellContext } from "../App.js";
import { api, type Me, refOf, type SessionRow, useFetch } from "../api.js";
import { DEFAULT_RATING } from "../approvalsQueue.js";
import { PHONE_QUERY, useFrame } from "../breakpoints.js";
import { HenosisClient, wsUrl } from "../client.js";
import { copy } from "../copy.js";
import { OfflineState, useOffline, useOnline } from "../empty.js";
import { actorOf, type Identity } from "../identity.js";
import { notifyIfHidden } from "../notify.js";
import { usePaletteActions } from "../palette.js";
import { isComposing, presenceSummary } from "../presence.js";
import { publishOpenSession } from "../rail.js";
import { rememberRecent } from "../recents.js";
import {
  AsOf,
  clockOf,
  hostOf,
  ReconnectLine,
  readLastSeen,
  rememberLastSeen,
  ServerGone,
} from "../reconnect.js";
import { useRoute } from "../router.js";
import { reportPendingApprovals } from "../shell.js";
import type { ShortcutHandlers } from "../shortcuts.js";
import { ArrivalCard, ToldDrawer } from "../stream/Arrival.js";
import { describeCall } from "../stream/blocks.js";
import { Composer } from "../stream/Composer.js";
import { arrivalOf, rememberArrival } from "../stream/clock.js";
import { Drawer, type Face } from "../stream/Drawer.js";
import { Stream, type StreamHandle } from "../stream/Message.js";
import { SessionSkillCards, useSessionSkills, useTurnLink } from "../stream/SkillCards.js";
import { TokenMeter } from "../stream/TokenMeter.js";
import { finishTour, Tour, tourPending, tourStepsFor } from "../tour.js";
import {
  Avatar,
  ErrorLine,
  ICONS,
  Icon,
  Loader,
  Status,
  statusOf,
  teamOf,
  toast,
  useConnectionToasts,
  useJustJoined,
  useMediaQuery,
} from "../ui.js";
import { focusSoon, useShortcutContextPublisher } from "../useShortcuts.js";
import { isArriving } from "../welcome.js";
import {
  compose,
  type FileView,
  readWorkOpen,
  useWidth,
  workLayout,
  writeWorkOpen,
} from "../work/model.js";
import { WORK_HOME, type WorkAt, WorkPanel } from "../work/WorkPanel.js";
import { BranchCompare } from "./BranchCompare.js";
import { PrivateBadge } from "./Desk.js";
import { ExportSheet, PaperView, useExportState, usePaper } from "./Export.js";
import { ReplayScrubber, useReplay } from "./ReplayScrubber.js";
import { ShareSheet } from "./ShareSheet.js";
import { sessionCommands, shortcutContextOf } from "./sessionCommands.js";

/** Live events after which the project listing (people, status, goal) reads differently. */
const FLEET_KINDS = new Set<string>([
  "participant.joined",
  "participant.left",
  "handoff.accepted",
  "directive.submitted",
  "agent.turn.started",
  "agent.turn.ended",
  "approval.requested",
  "approval.voted",
  "plan.proposed",
  "plan.rated",
  "plan.decided",
  "session.closed",
]);

type Panel = Face | "share" | "told" | "export" | null;

/** How many of the project's latest sessions the session page reads for crews and the arrival card. */
const SESSION_MATES = 50;

export function SessionView({
  projectId,
  sessionId,
  title,
  identity,
  me,
  ctx,
}: {
  projectId: string;
  sessionId: string;
  title: string | null;
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}) {
  const client = useMemo(() => new HenosisClient(), []);
  const snap = useSyncExternalStore(
    (fn) => client.subscribe(fn),
    () => client.snapshot,
  );
  const actor = useMemo(() => actorOf(identity), [identity]);
  // onboarding-empty-states: `join` is reused by the offline state's Retry.
  const join = useCallback(
    () =>
      client.connect(wsUrl(), {
        sessionId,
        actor,
        userId: identity.userId,
        projectId,
        title: title ?? sessionId,
        ...(identity.token ? { token: identity.token } : {}),
      }),
    [client, sessionId, projectId, title, actor, identity.userId, identity.token],
  );
  useEffect(() => {
    join();
    return () => client.disconnect();
  }, [client, join]);
  // Hook point (error-boundary-toasts): server errors and a lost socket as quiet toasts. The
  // server sends the kernel's own words; a person reads them as a sentence (copy.refusal).
  const refusals = useMemo(() => snap.errors.map(copy.refusal.say), [snap.errors]);
  useConnectionToasts(snap.connected, refusals);
  // In a drawer or the compare view a refusal stays only while it is news (useRecentRefusals).
  const errors = useRecentRefusals(refusals, client, actor.id);
  const offline = useOffline(snap.connected);
  const netOnline = useOnline();

  // The tour (tour.tsx): once, on the first session opened after the first run, or from
  // Settings; never on the demo session. It starts 600 ms after the fold so its targets exist.
  const [touring, setTouring] = useState(false);
  // An approval that arrived during the tour: it ended the tour and wears the halo for a while.
  const [lit, setLit] = useState<string | null>(null);
  const folded = snap.state !== null;
  useEffect(() => {
    if (!folded || sessionId.startsWith("demo-") || !tourPending()) return;
    const t = setTimeout(() => setTouring(true), 600);
    return () => clearTimeout(t);
  }, [folded, sessionId]);
  const endTour = useCallback(
    (how: "closed" | "skipped" | "approval") => {
      setTouring(false);
      finishTour();
      if (how === "closed") toast(copy.tour.inCircle(identity.name));
      else if (how === "approval") toast(copy.tour.endedByApproval);
    },
    [identity.name],
  );
  useEffect(() => {
    if (!lit) return;
    const t = setTimeout(() => setLit(null), 6000);
    return () => clearTimeout(t);
  }, [lit]);

  // The log has no wall clock: remember when each live event reached us (stream/clock.ts).
  useEffect(() => client.onLiveEvent((e) => rememberArrival(e.id)), [client]);

  // Notifications for things that need this person, only while the tab is hidden.
  useEffect(
    () =>
      client.onLiveEvent((e) => {
        const st = client.snapshot.state;
        const who = (id: string) => st?.participants[id]?.actor.name ?? id;
        const where = st?.title || sessionId;
        // An arriving approval ends the tour: the dim lifts and the card takes the halo.
        if (e.kind === "approval.requested" && touring) {
          endTour("approval");
          setLit(e.payload.approvalId);
        }
        if (e.kind === "approval.requested")
          notifyIfHidden(
            copy.notify.approvalTitle,
            copy.notify.approvalBody(e.payload.call.name, e.payload.call.risk, where),
            e.payload.approvalId,
            "approval",
          );
        else if (e.kind === "handoff.requested" && e.payload.to === identity.userId)
          notifyIfHidden(
            copy.notify.handoffTitle,
            copy.notify.handoffBody(who(e.actor), where),
            e.payload.handoffId,
            "handoff",
          );
        else if (e.kind === "note.posted" && e.actor !== identity.userId)
          notifyIfHidden(`${who(e.actor)} ${copy.stream.toTheTeam}`, e.payload.text, e.id, "team");
        else if (e.kind === "plan.proposed")
          notifyIfHidden(
            copy.notify.planTitle,
            copy.notify.planBody(e.payload.steps.length, where),
            e.payload.planId,
            "approval",
          );
        else if (e.kind === "fleet.contention.mirrored" && !e.payload.resolved)
          notifyIfHidden(
            copy.notify.contentionTitle,
            copy.notify.contentionBody(e.payload.kind, e.payload.resource),
            e.payload.contentionId,
            "contention",
          );
      }),
    [client, identity.userId, sessionId, touring, endTour],
  );

  // What this browser last saw of the session (only the time, the status and the turn), for
  // the server-down page's "What it last saw · 14:02". The time is this browser's own clock
  // (useHeardAt): an event's `ts` is the log's logical counter and would print as 00:00.
  const seenStatus = snap.state?.status ?? null;
  const seenTurn = snap.state?.turn ?? 0;
  const seenAt = useHeardAt(snap.events.at(-1)?.id ?? null);
  useEffect(() => {
    if (!seenStatus || !seenAt) return;
    rememberLastSeen(projectId, sessionId, { at: seenAt, status: seenStatus, turn: seenTurn });
  }, [projectId, sessionId, seenStatus, seenTurn, seenAt]);

  // The sidebar's agents rail reads the project listing: tell it when who is here or what the
  // agent is doing changed, instead of leaving it to the next poll.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = client.onLiveEvent((e) => {
      if (!FLEET_KINDS.has(e.kind) || timer) return;
      timer = setTimeout(() => {
        timer = null;
        dispatchEvent(new Event("henosis:fleet"));
      }, 400);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [client]);

  const ref = refOf(me, projectId);
  const s = snap.state;
  const shownTitle = s?.title || title || sessionId;
  useEffect(() => {
    rememberRecent({ projectId, sessionId, title: shownTitle });
  }, [projectId, sessionId, shownTitle]);
  // One drawer, two faces (team-panel): `panel` is which face is up, the share sheet, or none.
  const [panel, setPanel] = useState<Panel>(null);
  const details = panel === "details";
  const setDetails = useCallback((v: boolean) => setPanel(v ? "details" : null), []);
  const toggle = (face: Panel) => setPanel((v) => (v === face ? null : face));
  // Branch compare (views/BranchCompare.tsx): the other branch shown beside this one, or null.
  const [compare, setCompare] = useState<string | null>(null);
  const phone = useMediaQuery(PHONE_QUERY);
  // This session's own row (who is here, who drives, its briefs) and a page of its project's
  // latest sessions for the crew and the arrival card: two small reads, asked again when the
  // people or the turn change, not on every event and never the project's whole list.
  const rowsKey = [
    projectId,
    sessionId,
    s?.status ?? "",
    s?.driver ?? "",
    s?.turns.length ?? -1,
    Object.keys(s?.participants ?? {}).length,
    snap.presence
      .filter((p) => p.online)
      .map((p) => p.actor.id)
      .join(","),
  ].join(":");
  const joined = s !== null;
  const rows = useFetch<SessionRow[]>(async () => {
    const page = await api.sessionsPage(projectId, { limit: SESSION_MATES }).catch(() => null);
    const listed = (page?.rows ?? []).filter((r) => !r.hidden);
    if (listed.some((r) => r.sessionId === sessionId)) return listed;
    // Not among the project's latest: an older session, read by its one row. A page that holds
    // every session and not this one means it is not registered yet; it is not asked for.
    const own =
      joined && page && page.prev !== null
        ? await api.sessionRow(projectId, sessionId, identity.userId).catch(() => null)
        : null;
    return own ? [own, ...listed] : listed;
  }, rowsKey);
  const mine = rows.data?.find((r) => r.sessionId === sessionId) ?? null;
  // A session registers a moment after it is joined: look again shortly, a few times at most.
  const looked = useRef(0);
  const missing = joined && rows.data !== null && !rows.loading && mine === null;
  const reloadRows = rows.reload;
  useEffect(() => {
    if (!missing || looked.current >= 4) return;
    const t = setTimeout(() => {
      looked.current += 1;
      reloadRows();
    }, 1_500);
    return () => clearTimeout(t);
  }, [missing, reloadRows]);
  // The rail draws this session's card from what this page knows of it (rail.ts).
  useEffect(() => {
    publishOpenSession(mine ? { projectId, row: mine } : null);
  }, [mine, projectId]);
  useEffect(() => () => publishOpenSession(null), []);
  // hook point (command-palette): this page's actions, refreshed as the session changes
  const openExport = useCallback(() => setPanel("export"), []);
  usePaletteActions(
    "session",
    useMemo(
      () => sessionCommands({ s, me: actor, client, details, setDetails, onExport: openExport }),
      [s, actor, client, details, setDetails, openExport],
    ),
  );
  // print-export: the chosen door and include list, and both documents folded from the log
  // while the panel is open (views/Export.tsx).
  const exp = useExportState();
  const paper = usePaper(
    panel === "export",
    s,
    snap.events,
    exp.door,
    exp.include,
    actor,
    s ? agentNameOf(s, (id) => s.participants[id]?.actor.name ?? id) : "",
  );
  // replay-scrubber: `viewSeq` is the seq being looked at, null for now; a pure client-side fold.
  const [viewSeq, setViewSeq] = useState<number | null>(null);
  const [scrubber, setScrubber] = useState(false);
  // The stream's handle: the strip's chip asks it for the approval that waits (GateChip).
  const stream = useRef<StreamHandle>(null);
  const toApproval = useCallback((id: string) => stream.current?.toApproval(id) ?? false, []);
  const view = useReplay(snap.events, s, viewSeq);
  const past = viewSeq !== null;
  // Team skills: a link from the library opens the session at the turn a skill came from.
  useTurnLink(view.marks, setViewSeq);
  // The drafts drawn from this session, the prompt it may offer to save, the prompts to start from.
  const skills = useSessionSkills(ref.orgId, identity.userId, sessionId, s);

  // The Work panel (work/WorkPanel.tsx): the files, the changes and the document beside the
  // stream. Beside it when the window has room for both (remembered per person); a sheet when
  // it has not, opened only when asked for. A drawer takes the room first where both cannot fit.
  const frame = useFrame();
  const bodyWidth = useWidth(".main .body");
  const drawerUp = panel !== null;
  const workAlone = workLayout(bodyWidth, false, frame);
  const workBeside = workLayout(bodyWidth, drawerUp, frame);
  const [workKept, setWorkKept] = useState(() => readWorkOpen(identity.userId));
  const [workSheet, setWorkSheet] = useState(false);
  const [workAt, setWorkAt] = useState<WorkAt>(WORK_HOME);
  const workDocks = workAlone.mode === "docked";
  const workShown =
    bodyWidth > 0 && (workDocks ? workKept && workBeside.mode === "docked" : workSheet);
  const openWork = useCallback(
    (at?: WorkAt) => {
      if (at) setWorkAt(at);
      if (workDocks) {
        setWorkKept(true);
        writeWorkOpen(identity.userId, true);
        // No room for the stream, the panel and a drawer: the drawer gives way.
        if (workBeside.mode !== "docked") setPanel(null);
      } else {
        setPanel(null);
        setWorkSheet(true);
      }
    },
    [workDocks, workBeside.mode, identity.userId],
  );
  const closeWork = useCallback(() => {
    setWorkSheet(false);
    if (workDocks) {
      setWorkKept(false);
      writeWorkOpen(identity.userId, false);
    }
  }, [workDocks, identity.userId]);
  // A drawer opened over the sheet puts the sheet away: one thing over the stream at a time.
  useEffect(() => {
    if (drawerUp) setWorkSheet(false);
  }, [drawerUp]);
  // The stable link (`?file=<path>`, `?view=changes`): opens the panel on that file or its changes.
  const route = useRoute();
  const linkFile = route.name === "session" ? route.file : null;
  const linkView = route.name === "session" ? route.view : null;
  const resume = route.name === "session" && route.resume;
  const measured = bodyWidth > 0;
  /** What this page last wrote into the address itself, so its own writing is not read back as a link. */
  const wrote = useRef<string | null>(null);
  const linkPending = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: applied when the link changes, and once the page is measured
  useEffect(() => {
    if (!measured || (!linkFile && !linkView)) return;
    if (wrote.current === `${linkFile ?? ""}|${linkView ?? ""}`) return;
    linkPending.current = true;
    const changes = linkView === "changes";
    const as: FileView | null =
      linkView === "source" || linkView === "preview" || linkView === "document" ? linkView : null;
    openWork({
      tab: changes ? "changes" : "files",
      path: changes ? null : linkFile,
      view: as,
      turn: null,
      focus: changes ? linkFile : null,
    });
  }, [linkFile, linkView, measured]);
  // The address follows the panel, so what is on screen can be pasted: the file, or its changes.
  useEffect(() => {
    if (!measured) return;
    // A link was just read: the panel opens on the next render, and the address is already right.
    if (linkPending.current) {
      linkPending.current = false;
      return;
    }
    const [pathPart = "", query = ""] = location.hash.split("?");
    const q = new URLSearchParams(query);
    const had = `${q.get("file") ?? ""}|${q.get("view") ?? ""}`;
    const file = workShown ? (workAt.tab === "changes" ? workAt.focus : workAt.path) : null;
    const how = workShown && workAt.tab === "changes" ? "changes" : null;
    wrote.current = `${file ?? ""}|${how ?? ""}`;
    if (had === wrote.current) return;
    if (file) q.set("file", file);
    else q.delete("file");
    if (how) q.set("view", how);
    else q.delete("view");
    const rest = q.toString();
    history.replaceState(history.state, "", `${pathPart}${rest ? `?${rest}` : ""}`);
  }, [measured, workShown, workAt]);
  // Resume: the recap line under the top row, and the cursor in the composer.
  const [recapUp, setRecapUp] = useState(true);
  useEffect(() => {
    if (resume && folded) compose({});
  }, [resume, folded]);
  // presence join: whoever just came online wears the ripple for a second.
  const justJoined = useJustJoined(snap.presence.filter((p) => p.online).map((p) => p.actor.id));
  // shortcuts: the "?" sheet says what each key would do right now in this session.
  useShortcutContextPublisher(
    useMemo(
      () => shortcutContextOf(s, actor.id, details, shownTitle),
      [s, actor.id, details, shownTitle],
    ),
  );

  if (!s)
    return (
      <Shell ctx={ctx} title={shownTitle}>
        <div className="column">
          {/* why the join did not happen stays said: it is the page's only explanation */}
          <ErrorLine errors={refusals} />
          {offline ? (
            // Server down takes the page: the only state that takes the mark's centre away.
            <ServerGone
              online={netOnline}
              host={hostOf(wsUrl())}
              retry={snap.retry}
              lastSeen={readLastSeen(projectId, sessionId)}
              sessionId={sessionId}
              onRetry={() => {
                if (snap.reconnecting) client.reconnectNow();
                else join();
              }}
            />
          ) : (
            <div className="centre-wait">
              {snap.connected ? (
                <Loader
                  kind="orbit"
                  stack
                  label={copy.wait.joining(
                    (mine?.people ?? [])
                      .filter((p) => p.online && p.id !== identity.userId)
                      .map((p) => p.name),
                    shownTitle,
                  )}
                  count={snap.events.length ? copy.wait.folded(snap.events.length, null) : null}
                  after8s={copy.wait.longSession}
                />
              ) : (
                <Loader
                  kind="join"
                  size={96}
                  stack
                  label={
                    snap.reconnecting
                      ? copy.wait.reconnecting(mine?.people.find((p) => p.driving)?.name ?? null)
                      : copy.wait.connecting(shownTitle)
                  }
                  after8s={copy.wait.serverSlow}
                  after30s={{ label: copy.wait.tryAgain, onClick: join }}
                />
              )}
              <p className="small muted">{copy.wait.composerMuted}</p>
            </div>
          )}
        </div>
      </Shell>
    );

  const pendingApprovals = Object.values(s.approvals).filter((a) => a.status === "pending");
  reportPendingApprovals(pendingApprovals.length);
  // "Wrote PLAN.md" in the stream opens that change: the turn it was made in, on that file.
  const openChange = (path: string, turn: number) =>
    openWork({ tab: "changes", path: null, view: null, turn, focus: path });
  const comparing =
    compare && compare !== s.branch && (compare === "main" || compare in s.branches)
      ? compare
      : null;
  const online = snap.presence.filter((p) => p.online);
  const name = (id: string) => s.participants[id]?.actor.name ?? id;
  const agentName = agentNameOf(s, name);
  // Keyboard shortcuts (shortcuts.ts): what each key means on this page.
  const offered = Object.values(s.handoffs).find(
    (h) => h.status === "pending" && h.to === actor.id,
  );
  const waiting = pendingApprovals[0];
  // Under a release gate a plain Approve carries the default rating; the notice offers the stars.
  const waitingRated = waiting
    ? isRatingsRule(ruleFor(s.policy.approvals, waiting.call.risk))
    : false;
  const planWaits = planWaiting(s);
  const running = s.status === "running";
  const shortcuts: ShortcutHandlers = {
    steer: () => focusSoon(".composer textarea"),
    approve: () =>
      waiting &&
      client.send({
        type: "vote",
        approvalId: waiting.id,
        vote: "approve",
        note: "",
        ...(waitingRated ? { rating: DEFAULT_RATING } : {}),
      }),
    deny: () =>
      waiting && client.send({ type: "vote", approvalId: waiting.id, vote: "deny", note: "" }),
    handoff: () => {
      if (offered) client.send({ type: "handoff.accept", handoffId: offered.id });
      else {
        setPanel("team");
        focusSoon('.drawer button[data-shortcut="handoff"]');
      }
    },
    fork: () => {
      setPanel("details");
      focusSoon('.drawer input[aria-label="New branch name"]');
    },
    details: () => toggle("details"),
  };
  const team = mine ? teamOf(mine) : null;
  const withNames = team?.with.map((p) => p.name) ?? [];
  const plan = s.activePlanId ? s.plans[s.activePlanId] : undefined;
  const liveStep = liveStepOf(s);
  const marksAt = view.marks.findIndex((m) => viewSeq !== null && viewSeq <= m.endSeq);
  // The phone's top block (mobile-session): the subtitle's status word, the Team button carrying
  // the "with Bo" pill, and the strip with the tokens, the crew and the gate's survival chip.
  const spent = usageTotal(s.usage);
  // When this browser saw the session begin: a wall clock for a session it watched start, null
  // for one it holds as history (the log's `ts` is a counter and never a time of day).
  const first = snap.events[0];
  const startedAt = first ? arrivalOf(first.id) : null;
  const budget = s.policy.tokenBudget;
  const spentPct = budget ? Math.min(100, Math.round((spent / budget) * 100)) : 0;

  return (
    <Shell
      ctx={ctx}
      title={
        <>
          <span className="ellipsis serif">{shownTitle}</span>
          <Status status={s.status}>
            <span className="turn"> · {copy.stream.turn(s.turn)}</span>
          </Status>
          {team && (
            <span className={`pill ${team.team ? "team" : "solo"}`}>
              {team.team ? copy.session.teamWith(withNames) : copy.session.solo}
            </span>
          )}
          {mine?.private && <PrivateBadge title={copy.privacy.privateLine} />}
          <TokenMeter
            usage={s.usage}
            budget={s.policy.tokenBudget}
            live={running}
            session={shownTitle}
            turn={s.turn}
            onDetails={() => setPanel("details")}
          />
          {planWaits && <span className="pill planning">{copy.plan.planning}</span>}
        </>
      }
      subtitle={
        <>
          <b className={`st-${statusOf(s.status).cls}`}>{statusOf(s.status).label}</b>
          {" · "}
          {copy.stream.turn(s.turn)}
          {" · "}
          {copy.session.drives(s.driver ? name(s.driver) : null)}
        </>
      }
      right={
        <>
          {/* presence dims to 45 % with "as of HH:MM" while the socket is down: we no longer know who is here */}
          {!snap.connected && <AsOf ts={seenAt} />}
          <fieldset
            className={`stack${snap.connected ? "" : " stale"}`}
            aria-label={copy.session.presentSummary(presenceSummary(snap.presence, s.driver))}
            title={
              presenceSummary(snap.presence, s.driver) +
              (snap.connected ? "" : copy.session.asOf(clockOf(seenAt)))
            }
          >
            {online.slice(0, 4).map((p) => (
              <Avatar
                key={p.actor.id}
                id={p.actor.id}
                name={p.actor.name}
                driver={s.driver === p.actor.id}
                joined={justJoined.has(p.actor.id)}
                title={
                  copy.session.avatarTitle(p.actor.name, p.role, s.driver === p.actor.id) +
                  (isComposing(p.status) ? copy.session.writing : "")
                }
              />
            ))}
            {online.length > 4 && (
              <span className="avatar" title={presenceSummary(snap.presence, s.driver)}>
                {copy.session.more(online.length - 4)}
              </span>
            )}
          </fieldset>
          <button
            type="button"
            className={`btn ghost sm share${panel === "share" ? " on" : ""}`}
            aria-pressed={panel === "share"}
            onClick={() => toggle("share")}
          >
            <Icon d={ICONS.link} size={14} />
            <span className="lbl">{copy.session.share}</span>
          </button>
          {/* the work beside the conversation: files, changes, the document (work/WorkPanel.tsx) */}
          <button
            type="button"
            className={`btn sm work${workShown ? " on" : ""}`}
            aria-pressed={workShown}
            aria-label={copy.work.open}
            title={copy.work.openTitle(Object.keys((view.state ?? s).workspace).length)}
            onClick={() => (workShown ? closeWork() : openWork())}
          >
            <Icon d={ICONS.workspace} size={14} />
            <span className="lbl">{copy.work.open}</span>
            <span className="n tnum" aria-hidden="true">
              {Object.keys((view.state ?? s).workspace).length}
            </span>
          </button>
          {/* desktop-compact: below 960 the words go and the icons stay (styles.css .lbl) */}
          <button
            type="button"
            className={`btn sm${panel === "team" ? " on" : ""}${team?.team ? " team" : ""}`}
            aria-pressed={panel === "team"}
            aria-label={copy.session.team}
            title={copy.session.teamTitle(online.length)}
            onClick={() => toggle("team")}
          >
            <Icon d={ICONS.group} size={14} />
            {/* the phone folds the title's Team pill into this button: "Team · with Bo" */}
            <span className="lbl">
              {phone && team?.team ? copy.session.teamWith(withNames) : copy.session.team}
            </span>
            <span className="n tnum" aria-hidden="true">
              {online.length}
            </span>
          </button>
          <button
            type="button"
            className={`btn sm${details ? " on" : ""}`}
            aria-pressed={details}
            aria-label={copy.session.details}
            title={copy.session.details}
            onClick={() => toggle("details")}
          >
            <Icon d={ICONS.brief} size={14} />
            <span className="lbl">{copy.session.details}</span>
            <span className="kbd key" aria-hidden="true">
              i
            </span>
          </button>
        </>
      }
      below={
        <>
          <div className="strip">
            {phone && (
              <>
                <span
                  className={`tok${spentPct >= 100 ? " over" : spentPct >= 80 ? " warn" : ""}`}
                  title={copy.session.tokensTitle}
                >
                  <span className="mono">
                    {compactTokens(spent)}
                    {budget ? ` / ${compactTokens(budget)}` : ""}
                  </span>
                  <i className="hair" style={{ "--spent": `${spentPct}%` } as CSSProperties} />
                </span>
                {mine?.crew && <span className="crew serif">{mine.crew}</span>}
              </>
            )}
            <GateChip count={pendingApprovals.length} id={waiting?.id} onFind={toApproval} />
          </div>
          <ReconnectLine
            reconnecting={snap.reconnecting}
            retry={snap.retry}
            asOf={seenAt}
            onTryNow={() => client.reconnectNow()}
          />
          {resume && recapUp && (
            <p className="work-recap small" role="status">
              <span className="pill">{copy.work.resumed}</span>
              <span className="grow">
                {copy.work.recap({
                  ...resumeFacts(s),
                  status: statusOf(s.status).label.toLowerCase(),
                })}
              </span>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  client.send({ type: "brief" });
                  setPanel("details");
                }}
              >
                {copy.work.readBrief}
              </button>
              <button
                type="button"
                className="btn ghost sm icon"
                aria-label={copy.work.dismissRecap}
                title={copy.work.dismissRecap}
                onClick={() => setRecapUp(false)}
              >
                <Icon d={ICONS.close} size={13} />
              </button>
            </p>
          )}
          {!comparing && (
            <ReplayScrubber
              marks={view.marks}
              viewSeq={viewSeq}
              pinned={scrubber}
              steps={plan ? plan.steps.map((st) => st.title) : []}
              onView={setViewSeq}
            />
          )}
        </>
      }
      shortcuts={shortcuts}
      onCloseDrawer={() => {
        setPanel(null);
        setWorkSheet(false);
      }}
      drawer={withWork(
        workShown ? (
          <WorkPanel
            projectId={projectId}
            s={view.state ?? s}
            events={view.events}
            me={actor}
            client={client}
            connected={snap.connected}
            past={past}
            layout={workDocks ? workBeside : workAlone}
            ownScrim={frame !== "overlay"}
            at={workAt}
            onAt={setWorkAt}
            onClose={closeWork}
            errors={errors}
            agentName={agentName}
          />
        ) : null,
        panel === "share" ? (
          <ShareSheet
            s={s}
            me={actor}
            client={client}
            projectId={projectId}
            errors={errors}
            onClose={() => setPanel(null)}
            onExport={openExport}
          />
        ) : panel === "export" && paper ? (
          <ExportSheet
            s={s}
            me={actor}
            client={client}
            connected={snap.connected}
            model={paper}
            door={exp.door}
            onDoor={exp.setDoor}
            include={exp.include}
            onInclude={exp.setInclude}
            onClose={() => setPanel(null)}
          />
        ) : panel === "told" ? (
          <ToldDrawer
            s={s}
            rows={rows.data ?? []}
            mine={mine}
            projectName={ref.name}
            orgId={ref.orgId}
            teamId={ref.teamId}
            projectId={projectId}
            at={startedAt}
            me={actor}
            onClose={() => setPanel(null)}
          />
        ) : panel === "team" || panel === "details" ? (
          <Drawer
            face={panel}
            onFace={setPanel}
            onClose={() => setPanel(null)}
            s={s}
            me={actor}
            client={client}
            presence={snap.presence}
            rows={rows.data ?? []}
            reload={rows.reload}
            projectId={projectId}
            orgId={ref.orgId}
            teamId={ref.teamId}
            brief={snap.brief}
            errors={errors}
            onCompare={(b) => {
              setCompare(b);
              if (phone) setPanel(null);
            }}
            onShare={() => setPanel("share")}
            onTold={() => setPanel("told")}
            replay={{
              marks: view.marks,
              viewSeq,
              pinned: scrubber,
              onPin: () => setScrubber((v) => !v),
              onView: setViewSeq,
            }}
          />
        ) : null,
      )}
    >
      {comparing ? (
        <BranchCompare
          s={s}
          me={actor}
          client={client}
          projectId={projectId}
          other={comparing}
          onOther={setCompare}
          onClose={() => setCompare(null)}
          errors={errors}
        />
      ) : panel === "export" && paper ? (
        <PaperView model={paper} door={exp.door} s={s} />
      ) : (
        <>
          <div className={past ? "past" : undefined}>
            <Stream
              handle={stream}
              events={view.events}
              s={view.state ?? s}
              me={actor}
              client={client}
              agentName={agentName}
              past={past ? { marks: view.marks, at: marksAt } : null}
              lit={lit}
              onOpenChange={openChange}
              arrival={
                !past && isArriving(s) ? (
                  <ArrivalCard
                    s={s}
                    rows={rows.data ?? []}
                    mine={mine}
                    projectId={projectId}
                    at={startedAt}
                    me={actor}
                    onTold={() => setPanel("told")}
                  />
                ) : null
              }
            />
          </div>
          {!past && <SessionSkillCards skills={skills} orgId={ref.orgId} />}
          {touring && <Tour steps={tourStepsFor(s)} onEnd={endTour} />}
          <Composer
            s={s}
            me={actor}
            client={client}
            connected={snap.connected}
            queued={snap.queued}
            presence={snap.presence}
            agentName={agentName}
            planWaits={planWaits}
            liveStep={running ? liveStep : null}
            prompts={
              skills.data?.prompts.length ? { list: skills.data.prompts, orgId: ref.orgId } : null
            }
            readonly={past ? { onReturn: () => setViewSeq(null) } : null}
          />
        </>
      )}
    </Shell>
  );
}

/** The Work panel and a drawer side by side in the shell's drawer slot; null when neither is up. */
function withWork(work: ReactNode, drawer: ReactNode): ReactNode {
  if (!work && !drawer) return null;
  return (
    <>
      {work}
      {drawer}
    </>
  );
}

/** "Ana's agent": the stream's name for the agent (the rail card carries the session title). */
function agentNameOf(s: SessionState, name: (id: string) => string): string {
  if (s.ownerId && s.participants[s.ownerId]) return copy.team.agentOf(name(s.ownerId));
  const agent = Object.values(s.participants).find((p) => p.actor.kind === "agent");
  return agent?.actor.name ?? copy.session.theAgent;
}

/** What the agent is doing right now, for the composer's hint: the step with no result yet. */
function liveStepOf(s: SessionState): string | null {
  const t = s.currentTurn;
  if (!t) return null;
  const done = new Set(t.toolResults.map((r) => r.callId));
  const call = t.toolCalls.find((c) => !done.has(c.id));
  return call ? describeCall(call).doing : null;
}

/**
 * When the newest event this browser holds reached it, on this browser's own clock: the arrival
 * of a live event (stream/clock.ts), or the moment the history came in. The log's `ts` is a
 * logical counter (0, 1, 2…) and reads as the epoch, so "the stream is as of 14:02", the stamp
 * beside the presence stack and "What it last saw" all take this instead.
 */
function useHeardAt(lastEventId: string | null): number | null {
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    if (lastEventId) setAt(arrivalOf(lastEventId) ?? Date.now());
  }, [lastEventId]);
  return at;
}

/** How long a refusal stays said in a drawer or the compare view when nothing answers it. */
const REFUSAL_MS = 8_000;

/**
 * The refusals worth showing beside the work: the server's errors while they are news. They go
 * when this person's next act lands in the log (it answers the refusal) or after `REFUSAL_MS`,
 * so an old "no" never sits at the top of Details through everything that followed.
 */
function useRecentRefusals(refusals: string[], client: HenosisClient, meId: string): string[] {
  const [shown, setShown] = useState<string[]>([]);
  useEffect(() => {
    setShown(refusals);
    if (refusals.length === 0) return;
    const t = setTimeout(() => setShown([]), REFUSAL_MS);
    return () => clearTimeout(t);
  }, [refusals]);
  useEffect(() => {
    return client.onLiveEvent((e) => {
      if (e.actor === meId) setShown([]);
    });
  }, [client, meId]);
  return shown;
}

/**
 * The gate's survival rule: once the pending approval has scrolled out of view (or the windowed
 * stream has unmounted it), a chip in the strip under the top row says how many wait, taps back
 * to it wherever it is in the log, and lands the keyboard on it.
 */
function GateChip({
  count,
  id,
  onFind,
}: {
  count: number;
  id: string | undefined;
  /** Scroll the stream to the approval's row when it is outside the window (no element yet). */
  onFind: (approvalId: string) => boolean;
}) {
  const [away, setAway] = useState(false);
  useEffect(() => {
    if (!id) return;
    const find = () => document.querySelector<HTMLElement>(`[data-approval="${CSS.escape(id)}"]`);
    let raf = 0;
    const check = () => {
      raf = 0;
      const el = find();
      const scroller = el?.closest(".scroll");
      if (!el || !scroller) {
        setAway(true);
        return;
      }
      const r = el.getBoundingClientRect();
      const v = scroller.getBoundingClientRect();
      setAway(r.bottom < v.top + 8 || r.top > v.bottom - 8);
    };
    const queue = () => {
      if (!raf) raf = requestAnimationFrame(check);
    };
    addEventListener("scroll", queue, true);
    addEventListener("resize", queue);
    // rows mount and unmount with the window (VirtualList), so the DOM says when to look again
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(queue);
    const scroller = document.querySelector(".scroll");
    if (mo && scroller) mo.observe(scroller, { childList: true, subtree: true });
    queue();
    return () => {
      removeEventListener("scroll", queue, true);
      removeEventListener("resize", queue);
      mo?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [id]);
  if (!id || count === 0 || !away) return null;
  const back = () => {
    const find = () => document.querySelector<HTMLElement>(`[data-approval="${CSS.escape(id)}"]`);
    // Into the middle of the view with focus on the notice, so the dial, Approve and the 1–5
    // keys are the next thing a keyboard reaches (the chip itself goes once the gate shows).
    const land = (el: HTMLElement) => {
      el.scrollIntoView({ block: "center" });
      el.focus({ preventScroll: true });
    };
    const mounted = find();
    if (mounted) {
      land(mounted);
      return;
    }
    // Outside the stream's window the row has no element. The list scrolls to where its layout
    // puts the row; it mounts over the next frames, is measured, and is then centred for good.
    if (!onFind(id)) return;
    let waited = 0;
    let landed = 0;
    const settle = () => {
      const el = find();
      if (el) {
        land(el);
        landed += 1;
      } else waited += 1;
      if (landed < 3 && waited < 60) requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
  };
  return (
    <button type="button" className="chip gatechip" onClick={back}>
      <span className="tnum">{count}</span> {copy.approval.waitsForYou(count)}
    </button>
  );
}
