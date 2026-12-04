/**
 * The council (docs/19_council.md): a team's models deliberate on one task inside a group.
 * Three rooms share this file. The convene sheet (task, member models from the org's agent
 * profiles, chair, rounds, budget); the council room (the task, the table that draws the
 * council with its people at it (CouncilTable.tsx), the rounds as sections with
 * each model's answer as a card, the discussion as a stream with stance words, the chair's
 * plan as the plan card with owners and the team's ratings, the assignments as live agent
 * cards, the conclusion with each step's report and the dissent, and a token meter); and the
 * instruct room, a one-to-one with one model whose words land as steers in that agent's
 * session. Everything renders from the chat reducer's `councils`; the ratings come from the
 * chair's session. Once a council has concluded its plan is a record: no dial, no decisions.
 */
import {
  type ChatClientMessage,
  type Council,
  type CouncilMember,
  type CouncilRound,
  type CouncilSaid,
  type CouncilStep,
  councilsOf,
  type Group,
  memberName,
  owedIn,
  roundSequence,
  sameCouncilMember,
} from "@henosis/chat";
import { usageTotal } from "@henosis/protocol";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  api,
  type ChatDirectoryListing,
  type Me,
  type ModelRow,
  type SessionRow,
  useFetch,
} from "../api.js";
import {
  Confirm,
  TEXT_MAX,
  TooLong,
  useDrawerKeys,
  useModal,
  useSentDraft,
} from "../chat/shared.js";
import { HenosisClient, wsUrl } from "../client.js";
import { copy } from "../copy.js";
import {
  councilCard,
  councilSessionOf,
  councilTable,
  councilWord,
  defaultChair,
  instructionsFor,
  isManagerModel,
  memberModels,
  modelsOf,
  modelWord,
  outcomeWord,
  ownerWord,
  roundTitle,
  saidModelWord,
  toMember,
} from "../council.js";
import { EmptyState } from "../empty.js";
import { actorOf, type Identity } from "../identity.js";
import { paths } from "../router.js";
import { PlanCard } from "../stream/PlanCard.js";
import { motionNow } from "../theme.js";
import { AgentCard, Avatar, Dot, ICONS, Icon, Pill, TokenMeter } from "../ui.js";
import { CouncilTable } from "./CouncilTable.js";

/** A person's name as the group or the directory knows it; null when neither does. */
function personName(group: Group, directory: ChatDirectoryListing | null, id: string) {
  const member = group.members.find((m) => m.kind === "human" && m.userId === id);
  return (
    (member ? memberName(member) : null) ?? directory?.people.find((p) => p.id === id)?.name ?? null
  );
}

export interface ConveneInput {
  groupId: string;
  task: string;
  members: CouncilMember[];
  chair: CouncilMember;
  rounds: CouncilRound[];
  discussionRounds: number;
  budget: number | null;
}

// ---- the convene sheet ----------------------------------------------------------------------

/**
 * A modal dialog (chat/shared.tsx `useModal`): focus lands in Task, Tab stays inside, Escape
 * closes. It stays open after Convene until the council's event arrives (the page then moves
 * into its room) and says what the server refused instead of closing over it; while the socket
 * is away it keeps what was typed and waits.
 */
/** Member models the convene sheet lists at once in a workspace with more than a page of them. */
const MODEL_MATCHES = 12;

export function ConveneSheet({
  group,
  orgId,
  meId,
  directory,
  connected,
  reconnecting,
  errors,
  onClose,
  onConvene,
}: {
  group: Group;
  orgId: string;
  meId: string;
  directory: ChatDirectoryListing | null;
  /** The chat socket is open: a council is only convened while it is. */
  connected: boolean;
  reconnecting: boolean;
  /** The chat client's errors: a convene the server refuses is said here, in the sheet. */
  errors: readonly string[];
  onClose: () => void;
  onConvene: (input: ConveneInput) => void;
}) {
  // The page of member models the chat already holds. In a workspace with more models than a
  // page, the sheet finds them by name on the server, a few at a time (`big`).
  const held = useMemo(() => memberModels(directory), [directory]);
  const inAll = directory?.modelsInAll ?? directory?.modelsTotal ?? held.length;
  const big = inAll > held.length;
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const found = useFetch(
    big ? () => api.chatDirectory(orgId, { q: asked, limit: MODEL_MATCHES }) : null,
    `convene:${orgId}:${asked}`,
  );
  // The answer that goes with what is typed now; an older one is not shown under newer words.
  const fresh = big && found.data && asked === q.trim() ? found.data : null;
  // The server names the convener's own model and the chair it proposes whatever page they
  // are on; an older server's page is searched for them, as before.
  const mine = directory?.convene?.mine ?? held.find((m) => m.ownerId === meId);
  // The chair the sheet proposes: the convener's manager's agent, else the convener's own.
  const proposed = useMemo(
    () => directory?.convene?.chair ?? defaultChair(directory, meId),
    [directory, meId],
  );
  // The models picked stay in hand, whatever the list shows next.
  const [kept, setKept] = useState<Map<string, ModelRow>>(() => new Map());
  const [task, setTask] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(mine ? [mine.profileId] : []));
  const [chair, setChair] = useState<string>(proposed?.profileId ?? "");
  const [individual, setIndividual] = useState(true);
  const [discussion, setDiscussion] = useState(true);
  const [discussionRounds, setDiscussionRounds] = useState("1");
  const [synthesis, setSynthesis] = useState(true);
  const [vote, setVote] = useState(true);
  const [budget, setBudget] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const taskId = useId();
  const chairId = useId();
  const budgetId = useId();
  useModal(box, onClose);
  // The profiles arrive a moment after the sheet opens: the convener's own model is in by
  // default, and the chair is proposed once, unless the person already chose one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the list first lands
  useEffect(() => {
    if (mine) setPicked((prev) => (prev.size ? prev : new Set([mine.profileId])));
    if (proposed) setChair((prev) => prev || proposed.profileId);
  }, [mine?.profileId, proposed?.profileId]);
  // Every model the sheet can name: the ones picked, the convener's own, the proposed chair,
  // and the page on screen. A small workspace's page is all of them, as it always was.
  const listed = big ? (fresh?.models ?? held).slice(0, MODEL_MATCHES) : held;
  const models = useMemo(() => {
    const byId = new Map<string, ModelRow>();
    for (const m of [...kept.values(), ...(mine ? [mine] : []), ...listed])
      byId.set(m.profileId, m);
    if (proposed && !byId.has(proposed.profileId)) byId.set(proposed.profileId, proposed);
    return [...byId.values()];
  }, [kept, mine, proposed, listed]);
  // What the list shows: in a large workspace the picked first, then the matches.
  const shown = big
    ? [
        ...models.filter((m) => picked.has(m.profileId)),
        ...listed.filter((m) => !picked.has(m.profileId)),
      ]
    : models;
  const moreModels = big ? Math.max(0, (fresh?.modelsTotal ?? inAll) - listed.length) : 0;
  // What the server refuses while the convene is out comes back here, with the sheet as it was.
  const errorsSeen = useRef(errors);
  useEffect(() => {
    if (errorsSeen.current === errors) return;
    errorsSeen.current = errors;
    if (!sending) return;
    setSending(false);
    setError(errors[errors.length - 1] ?? null);
  }, [errors, sending]);
  // A socket that drops while the convene is out may have lost it: Convene is offered again.
  useEffect(() => {
    if (reconnecting) setSending(false);
  }, [reconnecting]);
  const toggle = (id: string) => {
    const row = models.find((m) => m.profileId === id);
    if (row) setKept((prev) => new Map(prev).set(id, row));
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const nameOf = (id: string) =>
    directory?.people.find((p) => p.id === id)?.name ??
    fresh?.people.find((p) => p.id === id)?.name ??
    id;
  const chosen = models.filter((m) => picked.has(m.profileId));
  // Any model may chair, picked or not: a chair outside the members only writes the plan.
  const chairRow = models.find((m) => m.profileId === chair) ?? proposed ?? chosen[0];
  const modelLine = (m: ModelRow) =>
    [
      m.ownerId ? copy.council.modelOf(nameOf(m.ownerId)) : copy.council.shared,
      ...(isManagerModel(m) ? [copy.council.manager] : []),
      ...(modelWord(m) ? [modelWord(m)] : []),
    ].join(" · ");
  const tooLong = task.trim().length > TEXT_MAX;
  const ready = task.trim().length > 0 && !tooLong && chosen.length > 0 && connected && !sending;
  const submit = () => {
    const t = task.trim();
    if (!t) return setError(copy.council.needsTask);
    if (chosen.length === 0 || !chairRow) return setError(copy.council.needsMembers);
    if (!ready) return;
    const rounds: CouncilRound[] = [];
    if (individual) rounds.push("individual");
    if (discussion) rounds.push("discussion");
    if (synthesis) rounds.push("synthesis");
    if (synthesis && vote) rounds.push("vote");
    if (rounds.length === 0) rounds.push("individual");
    const n = Math.max(0, Math.min(5, Number.parseInt(discussionRounds, 10) || 0));
    const b = Number.parseInt(budget, 10);
    setError(null);
    setSending(true);
    onConvene({
      groupId: group.id,
      task: t,
      members: chosen.map(toMember),
      chair: toMember(chairRow),
      rounds,
      discussionRounds: discussion ? Math.max(1, n) : 0,
      budget: Number.isFinite(b) && b > 0 ? b : null,
    });
  };
  const round = (
    label: string,
    checked: boolean,
    onChange: (on: boolean) => void,
    disabled = false,
  ) => (
    <label className={`pick${checked ? " on" : ""}${disabled ? " off" : ""}`}>
      <span className="meta">
        <span className="nm">{label}</span>
      </span>
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="cb" aria-hidden="true">
        <Icon d={ICONS.check} size={13} />
      </span>
    </label>
  );
  return (
    <div className="sheet-wrap convene-wrap">
      <button
        type="button"
        className="sheet-dim"
        tabIndex={-1}
        aria-label={copy.council.cancel}
        onClick={onClose}
      />
      <div
        className="sheet convene"
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <form
          className="form"
          aria-label={copy.council.sheet}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="head">
            <div>
              <h2 id={titleId}>{copy.council.sheet}</h2>
              <p className="sub">{copy.council.intro}</p>
            </div>
            <button
              type="button"
              className="btn ghost icon sm x"
              aria-label={copy.council.cancel}
              onClick={onClose}
            >
              <Icon d={ICONS.close} size={14} />
            </button>
          </div>
          <div className="body">
            <div className="field">
              <label className="lbl" htmlFor={taskId}>
                {copy.council.task}
              </label>
              <textarea
                id={taskId}
                className="input"
                rows={3}
                placeholder={copy.council.taskHint}
                value={task}
                aria-invalid={tooLong || undefined}
                data-autofocus
                onChange={(e) => setTask(e.target.value)}
              />
              <TooLong text={task} say={copy.council.taskTooLong} />
            </div>
            <fieldset className="field" aria-label={copy.council.members}>
              <span className="lbl">
                {copy.council.members}
                <span className="hint">{copy.chat.picked(chosen.length, inAll)}</span>
              </span>
              <span className="help">{copy.council.membersHint}</span>
              {big && (
                <label className="list-filter">
                  <Icon d={ICONS.search} size={14} />
                  <input
                    type="search"
                    aria-label={copy.loose.modelFind}
                    placeholder={copy.loose.modelFind}
                    autoComplete="off"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                  />
                </label>
              )}
              <div className="picks">
                {shown.map((m) => {
                  const on = picked.has(m.profileId);
                  return (
                    <label className={`pick model${on ? " on" : ""}`} key={m.profileId}>
                      <Avatar id={m.profileId} name={m.name} agent />
                      <span className="meta">
                        <span className="nm serif">{m.name}</span>
                        <span className="s">{modelLine(m)}</span>
                      </span>
                      <input
                        type="checkbox"
                        aria-label={m.name}
                        checked={on}
                        onChange={() => toggle(m.profileId)}
                      />
                      <span className="cb" aria-hidden="true">
                        <Icon d={ICONS.check} size={13} />
                      </span>
                    </label>
                  );
                })}
                {moreModels > 0 && (
                  <span className="help" aria-live="polite">
                    {copy.scale.lists.moreMatches(moreModels)}
                  </span>
                )}
                {big && fresh && fresh.models?.length === 0 && (
                  <span className="help" aria-live="polite">
                    {copy.loose.modelNone}
                  </span>
                )}
                {directory && models.length === 0 && (
                  <span className="help">{copy.council.noModels}</span>
                )}
              </div>
            </fieldset>
            <div className="field">
              <label className="lbl" htmlFor={chairId}>
                {copy.council.chair}
              </label>
              <select
                id={chairId}
                className="select"
                value={chairRow?.profileId ?? ""}
                onChange={(e) => setChair(e.target.value)}
              >
                {models.map((m) => (
                  <option key={m.profileId} value={m.profileId}>
                    {m.name}
                    {isManagerModel(m) ? ` · ${copy.council.manager}` : ""}
                  </option>
                ))}
              </select>
              <span className="help">{copy.council.chairHint}</span>
            </div>
            <fieldset className="field" aria-label={copy.council.rounds}>
              <span className="lbl">{copy.council.rounds}</span>
              <div className="picks rounds">
                {round(copy.council.roundIndividual, individual, setIndividual)}
                <div className="with-n">
                  {round(copy.council.roundDiscussion, discussion, setDiscussion)}
                  <input
                    className="input sm n"
                    type="number"
                    min={1}
                    max={5}
                    aria-label={copy.council.discussionRounds}
                    title={copy.council.discussionRounds}
                    value={discussionRounds}
                    disabled={!discussion}
                    onChange={(e) => setDiscussionRounds(e.target.value)}
                  />
                </div>
                {round(copy.council.roundSynthesis, synthesis, setSynthesis)}
                {round(copy.council.roundVote, synthesis && vote, setVote, !synthesis)}
              </div>
            </fieldset>
            <div className="field">
              <span className="lbl">
                <label htmlFor={budgetId}>{copy.council.budget}</label>
                <span className="hint">{copy.chat.optional}</span>
              </span>
              <input
                id={budgetId}
                className="input"
                type="number"
                min={1}
                placeholder={copy.council.budgetHint}
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
              />
            </div>
          </div>
          <div className="foot">
            {error && (
              <span className="small danger say" role="alert">
                {error}
              </span>
            )}
            {!error && reconnecting && (
              <span className="small muted say" role="status">
                {copy.council.conveneWhenBack}
              </span>
            )}
            <span className="right">
              <button type="button" className="btn sm" onClick={onClose}>
                {copy.council.cancel}
              </button>
              <button type="submit" className="btn primary sm" disabled={!ready}>
                {sending ? copy.council.starting : copy.council.start}
              </button>
            </span>
          </div>
        </form>
      </div>
    </div>
  );
}

// ---- the group's strip of councils ----------------------------------------------------------

/** The councils convened in a group, newest first, each a row into its room. */
export function CouncilStrip({
  orgId,
  group,
  councils,
}: {
  orgId: string;
  group: Group;
  councils: Record<string, Council>;
}) {
  const rows = councilsOf(councils, group.id);
  if (rows.length === 0) return null;
  return (
    <section className="council-strip" aria-label={copy.council.inGroup}>
      {rows.slice(0, 4).map((c) => (
        <a className="council-row" key={c.id} href={paths.council(orgId, group.id, c.id)}>
          <Dot status={c.status === "concluded" ? "closed" : "running"} label="" />
          <span className="t serif ellipsis">{c.task}</span>
          <span className="s small faint">{councilCard(c)}</span>
        </a>
      ))}
    </section>
  );
}

// ---- the council room -----------------------------------------------------------------------

/** Open sessions of the projects the assignments live in, polled while the room is open. */
function useAssignmentRows(projectIds: string[]): Map<string, SessionRow> {
  const [rows, setRows] = useState<Map<string, SessionRow>>(() => new Map());
  const key = projectIds.join(",");
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const load = () =>
      Promise.all(
        key.split(",").map((id) =>
          api
            .sessions(id)
            .then((rs) => rs.map((r) => [`${id}/${r.sessionId}`, r] as const))
            .catch(() => []),
        ),
      ).then((pairs) => alive && setRows(new Map(pairs.flat())));
    load();
    const every = setInterval(load, 4_000);
    return () => {
      alive = false;
      clearInterval(every);
    };
  }, [key]);
  return rows;
}

/**
 * The chair's plan session: looked up once the synthesis is in (and again until the host
 * names it), then joined so the plan card is live and the person's rating goes through.
 */
function usePlanSession(orgId: string, council: Council, identity: Identity) {
  const planned = council.synthesis !== null;
  const [tick, setTick] = useState(0);
  const lookup = useFetch(
    planned ? () => api.council(orgId, council.id) : null,
    `${council.id}/${council.synthesis?.seq ?? -1}/${tick}`,
  );
  const session = councilSessionOf(lookup.data);
  const looking = lookup.loading;
  useEffect(() => {
    if (!planned || session || looking || council.status === "concluded") return;
    const t = setTimeout(() => setTick((n) => n + 1), 2_000);
    return () => clearTimeout(t);
  }, [planned, session, looking, council.status]);
  const client = useMemo(() => new HenosisClient(), []);
  const snap = useSyncExternalStore(
    (fn) => client.subscribe(fn),
    () => client.snapshot,
  );
  const actor = useMemo(() => actorOf(identity), [identity]);
  const projectId = session?.projectId ?? null;
  const sessionId = session?.sessionId ?? null;
  useEffect(() => {
    if (!projectId || !sessionId) return;
    client.connect(wsUrl(), {
      sessionId,
      actor,
      userId: identity.userId,
      projectId,
      title: sessionId,
      ...(identity.token ? { token: identity.token } : {}),
    });
    return () => client.disconnect();
  }, [client, projectId, sessionId, actor, identity.userId, identity.token]);
  return { session, client, snap, actor };
}

export function CouncilRoom({
  orgId,
  group,
  council,
  identity,
  me,
  directory,
  onEnd,
}: {
  orgId: string;
  group: Group;
  council: Council;
  identity: Identity;
  me: Me | null;
  directory: ChatDirectoryListing | null;
  onEnd: () => void;
}) {
  const meId = identity.userId;
  const nameOf = (id: string) =>
    personName(group, directory, id) ?? (me?.user?.id === id ? me.user.name : id);
  const models = useMemo(() => memberModels(directory), [directory]);
  const rowOf = (m: CouncilMember) => models.find((x) => x.profileId === m.profileId);
  const plan = usePlanSession(orgId, council, identity);
  const assignmentProjects = useMemo(
    () => [...new Set(Object.values(council.assignments).map((a) => a.projectId))].sort(),
    [council.assignments],
  );
  const sessionRows = useAssignmentRows(assignmentProjects);
  const sequence = roundSequence(council);
  const started = council.rounds;
  const owners = useMemo(() => {
    const out: Record<string, string> = {};
    for (const st of council.synthesis?.steps ?? []) out[st.id] = st.owner.name;
    return out;
  }, [council.synthesis]);
  const planState = plan.snap.state;
  const planRecord =
    planState && council.synthesis ? (planState.plans[council.synthesis.planId] ?? null) : null;
  const steps = council.synthesis?.steps ?? [];
  const assigned = steps.filter((st) => council.assignments[st.id]);
  // The table: the same council as a drawing. Who is in the room is whoever the chair's session
  // shows online once it is open, and this person from the start; the ratings are that plan's.
  const presence = plan.snap.presence;
  const present = useMemo(() => {
    const ids = new Set([meId]);
    for (const p of presence) if (p.online && p.actor.kind === "human") ids.add(p.actor.id);
    return ids;
  }, [meId, presence]);
  const table = councilTable({
    council,
    meId,
    nameOf,
    present,
    plan: planRecord
      ? {
          status: planRecord.status,
          ratings: Object.fromEntries(
            Object.entries(planRecord.ratings).map(([id, r]) => [id, r.rating]),
          ),
        }
      : null,
  });
  const room = useRef<HTMLElement>(null);
  const [ending, setEnding] = useState(false);
  const concluded = council.status === "concluded";
  const arrive = (el: HTMLElement | null | undefined) => {
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: motionNow() === "full" ? "smooth" : "auto" });
    el.focus({ preventScroll: true });
  };
  // A seat goes to its model's latest word; a chair that only writes the plan goes to the plan.
  const goToSeat = (key: string) => {
    const words = room.current?.querySelectorAll<HTMLElement>(`[data-member="${CSS.escape(key)}"]`);
    arrive(
      words?.[words.length - 1] ??
        (key === council.chair.profileId
          ? room.current?.querySelector<HTMLElement>(".council-round.synthesis")
          : null),
    );
  };
  const goToRating = () => {
    const stars = room.current?.querySelector<HTMLElement>(
      '.council-round.synthesis [role="radiogroup"]',
    );
    arrive(
      stars?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ??
        stars?.querySelector<HTMLElement>('[role="radio"]'),
    );
  };
  return (
    <section
      className="column page council"
      aria-label={copy.council.room}
      ref={room}
      tabIndex={-1}
      data-focus-home
    >
      <header className="council-head">
        <div className="row wrap">
          <a className="small" href={paths.chat(orgId, group.id)}>
            <Icon d={ICONS.back} size={14} /> {copy.council.backToGroup}
          </a>
          <Pill kind="status" status={council.status === "concluded" ? "closed" : "running"}>
            {copy.council.status[council.status]}
          </Pill>
          <span className="small muted">{councilWord(council)}</span>
          <span className="grow" />
          <TokenMeter usage={council.usage} budget={council.budget} />
        </div>
        <h1 className="serif task">{council.task}</h1>
        <p className="small muted">
          {copy.council.convenedBy(nameOf(council.by), modelsOf(council).length)} ·{" "}
          {copy.council.chairIs(council.chair.name)}
        </p>
        {!concluded && council.by === meId && (
          <div className="row">
            <button
              type="button"
              className="btn ghost sm danger"
              aria-expanded={ending}
              onClick={() => setEnding((v) => !v)}
            >
              {copy.council.end}
            </button>
          </div>
        )}
        {!concluded && council.by === meId && ending && (
          <Confirm
            label={copy.council.endAsk}
            className="endcouncil"
            onKeep={() => setEnding(false)}
          >
            <p>
              <b>{copy.council.endAsk}</b> {copy.council.endMeans}
            </p>
            <div className="actions">
              <button
                type="button"
                className="btn sm danger-solid"
                onClick={() => {
                  setEnding(false);
                  onEnd();
                }}
              >
                {copy.council.end}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                data-keep
                onClick={() => setEnding(false)}
              >
                {copy.council.keepGoing}
              </button>
            </div>
          </Confirm>
        )}
      </header>

      <CouncilTable
        view={table}
        onSeat={goToSeat}
        onRate={goToRating}
        instructHref={
          table.mine ? paths.instruct(orgId, group.id, council.id, table.mine.profileId) : null
        }
      />

      {sequence.map((ref) => {
        const r = started.find((x) => x.round === ref.round && x.index === ref.index);
        if (ref.round === "vote") return null; // the ratings sit on the plan card
        if (ref.round === "synthesis") {
          if (!r && !council.synthesis) return null;
          return (
            <section
              className="group council-round synthesis"
              aria-label={copy.council.roundTitle.synthesis}
              tabIndex={-1}
              key={`${ref.round}/${ref.index}`}
            >
              <h2>
                {copy.council.roundTitle.synthesis}
                <span className="small faint">{copy.council.synthesis}</span>
              </h2>
              {!council.synthesis && <p className="muted">{copy.council.synthesisWaiting}</p>}
              {council.synthesis && planRecord && planState && (
                <PlanCard
                  s={planState}
                  planId={council.synthesis.planId}
                  me={plan.actor}
                  client={plan.client}
                  owners={owners}
                  closed={concluded}
                />
              )}
              {council.synthesis && !planRecord && (
                <SynthesisCard
                  steps={council.synthesis.steps}
                  opening={plan.session === null && council.status !== "concluded"}
                  session={plan.session}
                />
              )}
              {council.synthesis && council.synthesis.dissent.length > 0 && (
                <Dissent council={council} />
              )}
            </section>
          );
        }
        if (!r) return null;
        const owed = owedIn(council, ref);
        const title = roundTitle(ref.round, ref.index, council.discussionRounds);
        return (
          <section
            className={`group council-round ${ref.round}`}
            aria-label={title}
            key={`${ref.round}/${ref.index}`}
          >
            <h2>
              {title}
              <span className="small faint">
                {owed.length && council.status !== "concluded"
                  ? copy.council.roundWaiting(owed.length)
                  : copy.council.roundAllIn}
              </span>
            </h2>
            {ref.round === "individual" ? (
              <div className="council-answers">
                {r.said.map((s) => (
                  <AnswerCard
                    key={`${s.member.profileId}/${s.seq}`}
                    said={s}
                    model={saidModelWord(s, rowOf(s.member))}
                    owner={ownerWord(s.member, nameOf)}
                    nameOf={nameOf}
                  />
                ))}
                {owed.map((m) => (
                  <div
                    className="answercard waiting"
                    key={m.profileId}
                    aria-busy="true"
                    data-member={m.profileId}
                    tabIndex={-1}
                  >
                    <div className="meta">
                      <Avatar id={m.profileId} name={m.name} agent />
                      <span className="who serif">{m.name}</span>
                    </div>
                    <span className="small faint">{ownerWord(m, nameOf)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="council-stream">
                {r.said.map((s) => (
                  <DiscussionLine
                    key={`${s.member.profileId}/${s.seq}`}
                    said={s}
                    owner={ownerWord(s.member, nameOf)}
                    nameOf={nameOf}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}

      {assigned.length > 0 && (
        <section className="group council-round assignments" aria-label={copy.council.assignments}>
          <h2>{copy.council.assignments}</h2>
          <div className="council-agents">
            {assigned.map((st) => {
              const a = council.assignments[st.id];
              if (!a) return null;
              const row = sessionRows.get(`${a.projectId}/${a.sessionId}`);
              const report = council.reports[st.id];
              return (
                <div className="assignment" key={st.id}>
                  <div className="meta small">
                    <span className="serif t">{st.title}</span>
                    <span className="faint">{copy.council.assigned(st.owner.name)}</span>
                    {report && (
                      <Pill
                        kind="status"
                        status={report.status === "done" ? "done" : "blocked"}
                        size="sm"
                      >
                        {copy.council.report[report.status]}
                      </Pill>
                    )}
                  </div>
                  {row ? (
                    <AgentCard
                      row={row}
                      href={paths.session(a.projectId, a.sessionId)}
                      active={false}
                      nameOf={(id) => (id === meId ? "you" : nameOf(id))}
                    />
                  ) : (
                    <a className="agent enter" href={paths.session(a.projectId, a.sessionId)}>
                      <span className="head">
                        <Dot status="idle" />
                        <span className="t">{a.sessionId}</span>
                      </span>
                      <span className="doing">{copy.council.assignmentOpening}</span>
                    </a>
                  )}
                  {report?.text && <p className="small muted report">{report.text}</p>}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {council.status === "concluded" && (
        <section className="group council-round conclusion" aria-label={copy.council.conclusion}>
          <h2>{copy.council.conclusion}</h2>
          <div className={`notice${council.outcome === "done" ? "" : " quiet"}`}>
            <div className="head">
              <span className="serif">
                {copy.council.concluded(outcomeWord(council.outcome ?? "abandoned"))}
              </span>
              <span className="small faint">
                {copy.usage.chip(usageTotal(council.usage).toLocaleString("en-US"))}
              </span>
            </div>
            {council.summary && <p className="summary">{council.summary}</p>}
            {steps.some((st) => council.reports[st.id]) && (
              <ol className="reports" aria-label={copy.council.reports}>
                {steps.map((st) => {
                  const report = council.reports[st.id];
                  return (
                    <li key={st.id}>
                      <span className="t">
                        <span className="serif">{st.title}</span>
                        <span className="small faint">{st.owner.name}</span>
                        <Pill
                          kind="status"
                          status={report?.status === "done" ? "done" : "blocked"}
                          size="sm"
                        >
                          {report ? copy.council.report[report.status] : copy.council.noReport}
                        </Pill>
                      </span>
                      {report?.text && <span className="small muted">{report.text}</span>}
                    </li>
                  );
                })}
              </ol>
            )}
            {council.synthesis && council.synthesis.dissent.length > 0 ? (
              <Dissent council={council} />
            ) : (
              <p className="small faint">{copy.council.noDissent}</p>
            )}
          </div>
        </section>
      )}
    </section>
  );
}

function AnswerCard({
  said,
  model,
  owner,
  nameOf,
}: {
  said: CouncilSaid;
  model: string;
  owner: string;
  nameOf: (id: string) => string;
}) {
  return (
    <article
      className="answercard"
      aria-label={said.member.name}
      data-member={said.member.profileId}
      tabIndex={-1}
    >
      <div className="meta">
        <Avatar id={said.member.profileId} name={said.member.name} agent />
        <span className="who serif">{said.member.name}</span>
      </div>
      <span className="small faint">
        {owner}
        {model ? ` · ${model}` : ""}
      </span>
      <p className="text">{said.text}</p>
      <Cites said={said} nameOf={nameOf} />
    </article>
  );
}

function DiscussionLine({
  said,
  owner,
  nameOf,
}: {
  said: CouncilSaid;
  owner: string;
  nameOf: (id: string) => string;
}) {
  // The stance opens the reply on its own line; the word beside the name carries it.
  const text = said.stance
    ? said.text.replace(/^(agree|differ|add)(?:[\s:.!,-]+|$)/i, "").trim() || said.text
    : said.text;
  return (
    <div
      className={`msg agent council-line${said.stance ? ` ${said.stance}` : ""}`}
      data-member={said.member.profileId}
      tabIndex={-1}
    >
      <div className="meta">
        <Avatar id={said.member.profileId} name={said.member.name} agent />
        <span className="who serif">{said.member.name}</span>
        {said.stance && (
          <span className={`stance ${said.stance}`}>{copy.council.stance[said.stance]}</span>
        )}
        <span className="faint small">{owner}</span>
      </div>
      <div className="text">{text}</div>
      <Cites said={said} nameOf={nameOf} />
    </div>
  );
}

function Cites({ said, nameOf }: { said: CouncilSaid; nameOf: (id: string) => string }) {
  if (said.cites.length === 0) return null;
  const names = [...new Set(said.cites.map((c) => nameOf(c.by)))];
  return <span className="cite small">{copy.council.instructedBy(names.join(", "))}</span>;
}

/** The plan as the log records it, shown until the chair's session is open for the ratings. */
function SynthesisCard({
  steps,
  opening,
  session,
}: {
  steps: CouncilStep[];
  opening: boolean;
  session: { projectId: string; sessionId: string } | null;
}) {
  return (
    <section className="notice plan" aria-label={copy.plan.title}>
      <div className="head">
        <span className="serif">{copy.plan.heading(steps.length)}</span>
        <span className="small faint">
          {opening ? copy.council.planOpening : copy.council.planElsewhere}
        </span>
      </div>
      <ol className="plansteps">
        {steps.map((st) => (
          <li className="planstep pending" key={st.id}>
            <span className="step-dot" aria-hidden="true" />
            <span className="body">
              <span className="title">{st.title}</span>
              {st.detail && <span className="d small muted">{st.detail}</span>}
              <span className="owner small">{copy.council.owner(st.owner.name)}</span>
            </span>
            <span className="meta small faint">
              {st.risk} · {copy.plan.est(st.estTokens)}
            </span>
          </li>
        ))}
      </ol>
      {session && (
        <a className="small" href={paths.session(session.projectId, session.sessionId)}>
          {copy.council.planSession}
        </a>
      )}
    </section>
  );
}

function Dissent({ council }: { council: Council }) {
  const dissent = council.synthesis?.dissent ?? [];
  if (dissent.length === 0) return null;
  return (
    <section className="dissent" aria-label={copy.council.dissent}>
      <span className="kind">{copy.council.dissent}</span>
      {dissent.map((d) => (
        <div className="dissent-line" key={d.member.profileId}>
          <Avatar id={d.member.profileId} name={d.member.name} agent />
          <span>
            <span className="serif">{copy.council.dissentBy(d.member.name)}</span>
            <span className="small muted"> · {d.text}</span>
          </span>
        </div>
      ))}
    </section>
  );
}

// ---- the members panel (the drawer) ---------------------------------------------------------

export function CouncilMembersPanel({
  orgId,
  group,
  council,
  meId,
  directory,
  onClose,
}: {
  orgId: string;
  group: Group;
  council: Council;
  meId: string;
  directory: ChatDirectoryListing | null;
  onClose: () => void;
}) {
  const models = memberModels(directory);
  const nameOf = (id: string) => personName(group, directory, id) ?? id;
  useDrawerKeys(onClose);
  return (
    <>
      <button
        type="button"
        className="scrim sheet-scrim"
        tabIndex={-1}
        aria-label={copy.council.closeMembers}
        onClick={onClose}
      />
      <aside className="drawer council-members" aria-label={copy.council.panel}>
        <div className="drawer-head">
          <span className="serif">{copy.council.panel}</span>
          <span className="sub">{copy.council.modelCount(modelsOf(council).length)}</span>
          <button
            type="button"
            className="btn ghost icon sm x"
            aria-label={copy.council.closeMembers}
            onClick={onClose}
          >
            <Icon d={ICONS.close} size={14} />
          </button>
        </div>
        <section className="group">
          <h3>{copy.council.members}</h3>
          {modelsOf(council).map((m) => {
            const row = models.find((x) => x.profileId === m.profileId);
            const chair = sameCouncilMember(m, council.chair);
            const said = instructionsFor(council, m, meId).length;
            // One way in per model: its instruct room, where the private words are kept.
            return (
              <div className="member" key={m.profileId}>
                <Avatar id={m.profileId} name={m.name} agent />
                <span className="name">
                  <span className="t">
                    <span className="serif">{m.name}</span>
                    {chair && <Pill size="sm">{copy.council.chair}</Pill>}
                  </span>
                  <span className="s">
                    {ownerWord(m, nameOf)}
                    {row && isManagerModel(row) ? ` · ${copy.council.manager}` : ""}
                    {modelWord(row) ? ` · ${modelWord(row)}` : ""}
                  </span>
                  {said > 0 && (
                    <span className="s">
                      {copy.council.instructions(said)} ·{" "}
                      {copy.council.privateTo(m.userId ? nameOf(m.userId) : copy.council.shared)}
                    </span>
                  )}
                </span>
                <a
                  className="open"
                  href={paths.instruct(orgId, group.id, council.id, m.profileId)}
                  aria-label={copy.council.instructRoom(m.name)}
                >
                  {copy.council.instruct}
                </a>
              </div>
            );
          })}
        </section>
      </aside>
    </>
  );
}

// ---- the instruct room ----------------------------------------------------------------------

export function InstructRoom({
  orgId,
  group,
  council,
  member,
  meId,
  directory,
  errors,
  pending,
  onInstruct,
}: {
  orgId: string;
  group: Group;
  council: Council;
  member: CouncilMember;
  meId: string;
  directory: ChatDirectoryListing | null;
  /** The chat client's errors: an instruction the server refuses comes back into the box. */
  errors: readonly string[];
  /** What the chat client holds until the socket is back (chatClient.ts). */
  pending: readonly ChatClientMessage[];
  onInstruct: (member: CouncilMember, text: string) => void;
}) {
  const nameOf = (id: string) => personName(group, directory, id) ?? id;
  const owner = member.userId ? nameOf(member.userId) : copy.council.shared;
  const [text, setText] = useState("");
  // Said while the socket was away: shown under the rest until the server has them.
  const waiting = pending.flatMap((m) =>
    m.type === "chat.council.instruct" &&
    m.councilId === council.id &&
    m.profileId === member.profileId
      ? [m.text]
      : [],
  );
  const end = useRef<HTMLDivElement>(null);
  // The private words and the model's replies that cite this person, in the order they fell.
  const lines = useMemo(() => {
    const out: { seq: number; kind: "instruction" | "reply"; by: string; text: string }[] = [];
    for (const i of instructionsFor(council, member, meId))
      out.push({ seq: i.seq, kind: "instruction", by: i.by, text: i.text });
    for (const r of council.rounds)
      for (const s of r.said)
        if (
          sameCouncilMember(s.member, member) &&
          s.cites.some(
            (c) => c.by === meId || member.userId === meId || council.chair.userId === meId,
          )
        )
          out.push({ seq: s.seq, kind: "reply", by: member.name, text: s.text });
    return out.sort((a, b) => a.seq - b.seq);
  }, [council, member, meId]);
  const last = lines[lines.length - 1]?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when a line lands
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [last, waiting.length]);
  const closed = council.status === "concluded";
  // What was sent is remembered until it lands; a refusal puts it back if the box is empty.
  const mine = lines.filter((l) => l.kind === "instruction" && l.by === meId);
  const restore = useCallback((sent: string) => setText((now) => (now.trim() ? now : sent)), []);
  const markSent = useSentDraft(mine[mine.length - 1]?.seq ?? -1, errors, restore);
  const tooLong = text.trim().length > TEXT_MAX;
  const submit = () => {
    const t = text.trim();
    if (!t || closed || tooLong) return;
    markSent(t);
    onInstruct(member, t);
    setText("");
  };
  return (
    <>
      <section
        className="column chatcol instruct"
        aria-label={copy.council.instructRoom(member.name)}
      >
        <div className="row wrap">
          <a className="small" href={paths.council(orgId, group.id, council.id)}>
            <Icon d={ICONS.back} size={14} /> {copy.council.backToCouncil}
          </a>
          <span className="small faint">{copy.council.privateTo(owner)}</span>
        </div>
        <div className="council-intro">
          <Avatar id={member.profileId} name={member.name} agent />
          <span>
            <span className="serif">{member.name}</span>
            <span className="small muted"> · {copy.council.instructIntro(member.name, owner)}</span>
          </span>
        </div>
        {lines.length === 0 && waiting.length === 0 && (
          <EmptyState text={copy.council.instructEmpty} className="council-empty" />
        )}
        {lines.map((l) =>
          l.kind === "instruction" ? (
            <div className={`msg human${l.by === meId ? " mine" : ""}`} key={l.seq}>
              <div className="meta">
                <span className="who">{nameOf(l.by)}</span>
                <span className="faint small">{copy.council.instructLabel}</span>
              </div>
              <div className="text">{l.text}</div>
            </div>
          ) : (
            <div className="msg agent" key={l.seq}>
              <div className="meta">
                <Avatar id={member.profileId} name={member.name} agent />
                <span className="who serif">{member.name}</span>
                <span className="faint small">{copy.council.instructedCited}</span>
              </div>
              <div className="text">{l.text}</div>
            </div>
          ),
        )}
        {waiting.map((t, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: held words have no id until they are sent
          <div className="msg human mine waiting" key={i}>
            <div className="meta">
              <span className="who">{nameOf(meId)}</span>
              <span className="faint small">{copy.chat.waitingToSend}</span>
            </div>
            <div className="text">{t}</div>
          </div>
        ))}
        <div ref={end} />
      </section>
      <div className="composer-wrap">
        <form
          className="composer to-team"
          aria-label={copy.council.instructRoom(member.name)}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <textarea
            rows={1}
            aria-label={copy.council.instructLabel}
            placeholder={copy.council.instructPlaceholder(member.name)}
            value={text}
            disabled={closed}
            aria-invalid={tooLong || undefined}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="bar">
            {tooLong ? (
              <TooLong text={text} say={copy.council.instructTooLong} />
            ) : (
              <span className="small faint">{copy.council.privateTo(owner)}</span>
            )}
            <div className="right">
              <button
                type="submit"
                className="send"
                aria-label={copy.council.instructSend}
                disabled={!text.trim() || closed || tooLong}
              >
                <Icon d={ICONS.send} />
              </button>
            </div>
          </div>
        </form>
      </div>
    </>
  );
}
