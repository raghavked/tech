/**
 * The New group sheet (new-group): two halves over the shell. Left, the form: NAME with `#` as
 * a serif prefix and the live "free" check, PURPOSE, SCOPE as radio cards each stating its
 * rule, MEMBERS as one search bar over two pick lists of one shape (people, live agents) with
 * "you · creator" already in, a warn-soft note for a pick that waits on someone, and the roster
 * footer with "Create #name". Right, "How it will open": the group page in miniature, updated
 * as you pick, with three facts under it. The preview composer has no Team | Agent segment.
 * The sheet is a modal dialog: focus lands in Name, Tab stays inside, Escape closes, and focus
 * goes back to what opened it (chat/shared.tsx `useModal`).
 */
import { type ChatMember, type ChatScope, GROUP_NAME_MAX } from "@henosis/chat";
import { useEffect, useId, useRef, useState } from "react";
import { api, type ChatDirectoryListing, type Me, useFetch } from "../api.js";
import { copy } from "../copy.js";
import { initials } from "../identity.js";
import { matchName } from "../paged.js";
import { Avatar, ICONS, Icon, Mark } from "../ui.js";
import { AgentTile, Hash, joinNames, statusCls, statusWord, useModal } from "./shared.js";

/** People, and agents, a picker lists before it asks for more of the name. */
const PICK_LIMIT = 30;
/** Teams and projects offered as a group's scope before the filter takes over. */
const SCOPE_LIMIT = 12;

export interface NewGroupInput {
  name: string;
  purpose: string;
  scope: ChatScope;
  members: ChatMember[];
}

export function NewGroupSheet({
  orgId,
  orgName,
  me,
  meId,
  meName,
  directory,
  names,
  connected,
  reconnecting,
  onCheck,
  onClose,
  onCreate,
}: {
  orgId: string;
  orgName: string;
  me: Me | null;
  meId: string;
  meName: string;
  directory: ChatDirectoryListing | null;
  /** What the server said about names typed so far: true when free. */
  names: Record<string, boolean>;
  /** The chat socket is open: a group is only created while it is. */
  connected: boolean;
  /** The socket dropped and is dialling again: the sheet says so and keeps what was typed. */
  reconnecting: boolean;
  onCheck: (name: string) => void;
  onClose: () => void;
  onCreate: (input: NewGroupInput) => void;
}) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [scope, setScope] = useState("org");
  const [q, setQ] = useState("");
  const [scopeQ, setScopeQ] = useState("");
  const [liveOnly, setLiveOnly] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [just, setJust] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useModal(box, onClose);
  const projects = (me?.projects ?? []).filter((p) => p.orgId === orgId);
  const teams = [...new Map(projects.map((p) => [p.teamId, p.teamName])).entries()];
  // The lists are the server's: what is typed is asked for there, a moment after the last
  // key, and a page of matches comes back with how many there are. Until the first answer
  // (and on a server that cannot be asked) the page the chat already holds is shown.
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const found = useFetch(
    () => api.chatDirectory(orgId, { q: asked, limit: PICK_LIMIT * 2 }),
    `pick:${orgId}:${asked}`,
  );
  // The answer that goes with what is typed now; an older one is not shown under newer words.
  const fresh = found.data && asked === q.trim() ? found.data : null;
  const source = fresh ?? directory;
  // What was picked stays in hand, whatever the list shows next.
  const [kept, setKept] = useState<{
    people: Map<string, ChatDirectoryListing["people"][number]>;
    agents: Map<string, ChatDirectoryListing["agents"][number]>;
  }>(() => ({ people: new Map(), agents: new Map() }));
  const withKept = <T,>(rows: readonly T[], held: Map<string, T>, keyOf: (row: T) => string) => {
    const seen = new Set(rows.map(keyOf));
    return [...rows, ...[...held.values()].filter((r) => !seen.has(keyOf(r)))];
  };
  const people = withKept(source?.people ?? [], kept.people, (p) => p.id).filter(
    (p) => p.id !== meId,
  );
  const agents = withKept(source?.agents ?? [], kept.agents, (a) => a.sessionId);
  const nameOf = (id: string) =>
    id === meId
      ? meName
      : (people.find((p) => p.id === id)?.name ??
        directory?.people.find((p) => p.id === id)?.name ??
        id);
  const trimmed = name.trim();
  // The name check, a beat after typing stops; the answer lands in `names`.
  useEffect(() => {
    if (!trimmed) return;
    const t = setTimeout(() => onCheck(trimmed), 250);
    return () => clearTimeout(t);
  }, [trimmed, onCheck]);
  const free = trimmed ? names[trimmed] : undefined;
  const needle = q.trim().toLowerCase();
  const shownPeople = people.filter((p) => !needle || p.name.toLowerCase().includes(needle));
  const shownAgents = agents.filter(
    (a) =>
      (!needle ||
        a.title.toLowerCase().includes(needle) ||
        nameOf(a.ownerId).toLowerCase().includes(needle)) &&
      (!liveOnly || a.live === "running"),
  );
  // A typeahead, not a list of a thousand: what is picked first, then the first matches, and a
  // line that says how many more there are.
  const pickFirst = <T,>(rows: T[], keyOf: (row: T) => string): T[] => {
    const on = rows.filter((r) => picked.has(keyOf(r)));
    const off = rows.filter((r) => !picked.has(keyOf(r)));
    return [...on, ...off.slice(0, Math.max(0, PICK_LIMIT - on.length))];
  };
  const listedPeople = pickFirst(shownPeople, (p) => `human:${p.id}`);
  const listedAgents = pickFirst(shownAgents, (a) => `agent:${a.projectId}/${a.sessionId}`);
  // How many more the server has for these words than the lists show.
  const morePeople =
    Math.max(
      shownPeople.length,
      (fresh?.peopleTotal ?? 0) - (fresh?.people.some((p) => p.id === meId) ? 1 : 0),
    ) - listedPeople.length;
  const moreAgents =
    Math.max(shownAgents.length, liveOnly ? 0 : (fresh?.agentsTotal ?? 0)) - listedAgents.length;
  // The scope cards: every team and project while they fit; past that, a filter and the first
  // matches, with the one chosen always among them.
  const scopeItems = [
    ...teams.map(([id, teamName]) => ({ value: `team:${id}`, name: teamName, team: true })),
    ...projects.map((p) => ({ value: `project:${p.projectId}`, name: p.name, team: false })),
  ];
  const manyScopes = scopeItems.length > SCOPE_LIMIT;
  const scopeMatches = manyScopes
    ? scopeItems.filter((i) => matchName(scopeQ, i.name))
    : scopeItems;
  const scopeShown = manyScopes
    ? [
        ...scopeItems.filter((i) => i.value === scope),
        ...scopeMatches.filter((i) => i.value !== scope).slice(0, SCOPE_LIMIT),
      ]
    : scopeItems;
  const toggle = (key: string) => {
    // The row goes with the pick: it is still listed when the filter moves on.
    const person = people.find((p) => `human:${p.id}` === key);
    const agent = agents.find((a) => `agent:${a.projectId}/${a.sessionId}` === key);
    if (person || agent)
      setKept((k) => {
        const next = { people: new Map(k.people), agents: new Map(k.agents) };
        if (person) next.people.set(person.id, person);
        if (agent) next.agents.set(agent.sessionId, agent);
        return next;
      });
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else {
        next.add(key);
        setJust(key);
      }
      return next;
    });
  };
  const pickedPeople = people.filter((p) => picked.has(`human:${p.id}`));
  const pickedAgents = agents.filter((a) => picked.has(`agent:${a.projectId}/${a.sessionId}`));
  // An agent that waits on a person answers only once they act; an idle one starts on the mention.
  const waiting = pickedAgents.find(
    (a) => a.live === "paused" || a.live === "blocked" || a.live === "awaiting_approval",
  );
  const idle = waiting ? undefined : pickedAgents.find((a) => a.live !== "running");
  const projectScope = scope.startsWith("project:");
  const scopeOf = (): ChatScope => {
    if (scope.startsWith("team:")) return { teamId: scope.slice(5) };
    if (scope.startsWith("project:")) {
      const p = projects.find((x) => x.projectId === scope.slice(8));
      return p ? { teamId: p.teamId, projectId: p.projectId } : { projectId: scope.slice(8) };
    }
    return {};
  };
  const scopeWord = scope.startsWith("team:")
    ? (teams.find(([id]) => id === scope.slice(5))?.[1] ?? copy.chat.tagTeam)
    : scope.startsWith("project:")
      ? (projects.find((p) => p.projectId === scope.slice(8))?.name ?? "")
      : orgName;
  const canCreate = trimmed.length > 0 && free !== false && connected;
  const submit = () => {
    if (!canCreate) return;
    const members: ChatMember[] = [
      ...pickedPeople.map((p): ChatMember => ({ kind: "human", userId: p.id, name: p.name })),
      ...pickedAgents.map(
        (a): ChatMember => ({
          kind: "agent",
          projectId: a.projectId,
          sessionId: a.sessionId,
          title: a.title,
        }),
      ),
    ];
    onCreate({ name: trimmed, purpose: purpose.trim(), scope: scopeOf(), members });
    onClose();
  };
  const scopeCard = (value: string, label: string, rule: string, icon: string) => (
    <label className={`scope${scope === value ? " on" : ""}`} key={value}>
      <input
        type="radio"
        name="scope"
        value={value}
        aria-label={label}
        checked={scope === value}
        onChange={() => setScope(value)}
      />
      <span className="t">
        <Icon d={icon} size={14} />
        <span className="nm">{label}</span>
      </span>
      <span className="s">{rule}</span>
      <span className="r" aria-hidden="true" />
    </label>
  );
  const joinSentence = [...pickedPeople.map((p) => p.name), ...pickedAgents.map((a) => a.title)];
  return (
    <div className="sheet-wrap newgroup-wrap">
      <button
        type="button"
        className="sheet-dim"
        tabIndex={-1}
        aria-label={copy.chat.cancel}
        onClick={onClose}
      />
      <div
        className="sheet newgroup"
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <form
          className="form"
          aria-label={copy.chat.newGroup}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="head">
            <div>
              <h2 id={titleId}>{copy.chat.newGroup}</h2>
              <p className="sub">{copy.chat.newGroupSub}</p>
            </div>
            <button
              type="button"
              className="btn ghost icon sm x"
              aria-label={copy.chat.cancel}
              onClick={onClose}
            >
              <Icon d={ICONS.close} size={14} />
            </button>
          </div>
          <div className="body">
            <div className="two">
              <div className="field">
                <span className="lbl">{copy.chat.name}</span>
                <label className={`namefield${free === false ? " bad" : ""}`}>
                  <span className="hash" aria-hidden="true">
                    #
                  </span>
                  <input
                    aria-label={copy.chat.name}
                    placeholder={copy.chat.nameHint}
                    value={name}
                    maxLength={GROUP_NAME_MAX}
                    data-autofocus
                    onChange={(e) => setName(e.target.value)}
                  />
                  {trimmed && free === true && (
                    <span className="ok">
                      <Icon d={ICONS.check} size={13} />
                      {copy.chat.nameFree}
                    </span>
                  )}
                  {trimmed && free === false && (
                    <span className="taken">{copy.chat.nameTaken}</span>
                  )}
                </label>
                <span className="help">
                  {copy.chat.nameHelp(GROUP_NAME_MAX)}
                  <code>#{trimmed || copy.chat.nameHint}</code>.
                </span>
              </div>
              <div className="field">
                <span className="lbl">
                  {copy.chat.purpose}
                  <span className="hint">{copy.chat.optional}</span>
                </span>
                <input
                  className="input"
                  aria-label={copy.chat.purpose}
                  placeholder={copy.chat.purposeHint}
                  value={purpose}
                  maxLength={400}
                  onChange={(e) => setPurpose(e.target.value)}
                />
                <span className="help">{copy.chat.purposeHelp}</span>
              </div>
            </div>
            <fieldset className="field" aria-label={copy.chat.scope}>
              <span className="lbl">
                {copy.chat.scope}
                <span className="hint">{copy.chat.scopeHelp}</span>
              </span>
              {manyScopes && (
                <label className="list-filter">
                  <Icon d={ICONS.search} size={14} />
                  <input
                    type="search"
                    value={scopeQ}
                    aria-label={copy.scale.lists.filter(copy.scale.lists.scopes)}
                    placeholder={copy.scale.lists.filter(copy.scale.lists.scopes)}
                    onChange={(e) => setScopeQ(e.target.value)}
                  />
                </label>
              )}
              <div className="scopes">
                {scopeCard(
                  "org",
                  copy.chat.scopeOrg,
                  copy.chat.scopeOrgRule(orgName),
                  ICONS.columns,
                )}
                {scopeShown.map((i) =>
                  i.team
                    ? scopeCard(
                        i.value,
                        copy.chat.scopeTeam(i.name),
                        copy.chat.scopeTeamRule(i.name),
                        ICONS.inbox,
                      )
                    : scopeCard(
                        i.value,
                        copy.chat.scopeProject(i.name),
                        copy.chat.scopeProjectRule(i.name),
                        ICONS.file,
                      ),
                )}
              </div>
              {manyScopes && scopeMatches.length > scopeShown.length && (
                <span className="help">
                  {copy.scale.lists.moreMatches(scopeMatches.length - scopeShown.length)}
                </span>
              )}
            </fieldset>
            <div className="field members">
              <span className="lbl">
                {copy.chat.membersHead}
                <span className="hint">{copy.chat.membersHint}</span>
              </span>
              <label className="search">
                <Icon d={ICONS.search} size={14} />
                <input
                  aria-label={copy.chat.searchMembers}
                  placeholder={copy.chat.searchMembers}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                <span className="chips">
                  <button
                    type="button"
                    className={`chip${!liveOnly ? " on" : ""}`}
                    aria-pressed={!liveOnly}
                    onClick={() => setLiveOnly(false)}
                  >
                    {copy.chat.chipEveryone}
                  </button>
                  <button
                    type="button"
                    className={`chip${liveOnly ? " on" : ""}`}
                    aria-pressed={liveOnly}
                    onClick={() => setLiveOnly(true)}
                  >
                    {copy.chat.chipLive}
                  </button>
                </span>
              </label>
              <div className="picks">
                <fieldset className="picklist" aria-label={copy.chat.people}>
                  <span className="lbl">
                    {copy.chat.people}
                    <span className="hint">
                      {copy.chat.picked(
                        pickedPeople.length + 1,
                        source?.peopleInAll ?? people.length + 1,
                      )}
                    </span>
                  </span>
                  <label className="pick you">
                    <Avatar id={meId} name={meName} />
                    <span className="meta">
                      <span className="nm">{meName}</span>
                      <span className="s">{copy.chat.youOwner}</span>
                    </span>
                    <input type="checkbox" checked disabled aria-label={meName} />
                    <span className="cb" aria-hidden="true">
                      <Icon d={ICONS.check} size={13} />
                    </span>
                  </label>
                  {listedPeople.map((p) => {
                    const key = `human:${p.id}`;
                    const on = picked.has(key);
                    return (
                      <label
                        className={`pick${on ? " on" : ""}${just === key ? " just" : ""}`}
                        key={key}
                      >
                        <Avatar id={p.id} name={p.name} />
                        <span className="meta">
                          <span className="nm">{p.name}</span>
                          <span className="s">{copy.chat.inOrg(orgName)}</span>
                        </span>
                        <input
                          type="checkbox"
                          aria-label={p.name}
                          checked={on}
                          onChange={() => toggle(key)}
                        />
                        <span className="cb" aria-hidden="true">
                          <Icon d={ICONS.check} size={13} />
                        </span>
                      </label>
                    );
                  })}
                  {morePeople > 0 && (
                    <span className="help">{copy.scale.lists.moreMatches(morePeople)}</span>
                  )}
                  {directory && people.length === 0 && !needle && (
                    <span className="help">{copy.chat.nobodyToAdd}</span>
                  )}
                </fieldset>
                <fieldset className="picklist" aria-label={copy.chat.liveAgents}>
                  <span className="lbl">
                    {copy.chat.liveAgents}
                    <span className="hint">
                      {copy.chat.picked(pickedAgents.length, source?.agentsInAll ?? agents.length)}
                    </span>
                  </span>
                  {listedAgents.map((a) => {
                    const key = `agent:${a.projectId}/${a.sessionId}`;
                    const on = picked.has(key);
                    return (
                      <label
                        className={`pick${on ? " on" : ""}${just === key ? " just" : ""}`}
                        key={key}
                      >
                        <AgentTile
                          id={a.sessionId}
                          title={a.title}
                          status={a.live}
                          size="lg"
                          withDot={false}
                        />
                        <span className="meta">
                          <span className="nm">{a.title}</span>
                          <span className="s">
                            <i>{copy.chat.ownersAgent(nameOf(a.ownerId))}</i> ·{" "}
                            <span className={`st ${statusCls(a.live)}`}>
                              {statusWord(a.live).toLowerCase()}
                            </span>
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          aria-label={a.title}
                          checked={on}
                          onChange={() => toggle(key)}
                        />
                        <span className="cb" aria-hidden="true">
                          <Icon d={ICONS.check} size={13} />
                        </span>
                      </label>
                    );
                  })}
                  {moreAgents > 0 && (
                    <span className="help">{copy.scale.lists.moreMatches(moreAgents)}</span>
                  )}
                  {directory && agents.length === 0 && !needle && (
                    <span className="help">{copy.chat.noAgentsToAdd}</span>
                  )}
                </fieldset>
              </div>
              {waiting && (
                <p className="note">
                  <Icon d={ICONS.bell} size={14} />
                  <span>
                    <b>{waiting.title}</b>
                    {copy.chat.agentNote(statusWord(waiting.live), nameOf(waiting.ownerId))}
                  </span>
                </p>
              )}
              {idle && (
                <p className="note quiet">
                  <Icon d={ICONS.handoff} size={14} />
                  <span>
                    <b>{idle.title}</b>
                    {copy.chat.agentIdleNote(statusWord(idle.live))}
                  </span>
                </p>
              )}
            </div>
          </div>
          <div className="foot">
            <span className="circle">
              <span className="stack" aria-hidden="true">
                <Avatar id={meId} name={meName} />
                {pickedPeople.slice(0, 3).map((p) => (
                  <Avatar key={p.id} id={p.id} name={p.name} />
                ))}
                {pickedAgents.length > 0 && <span className="seam" />}
                {pickedAgents.slice(0, 3).map((a) => (
                  <AgentTile
                    key={a.sessionId}
                    id={a.sessionId}
                    title={a.title}
                    status={a.live}
                    size="sm"
                  />
                ))}
              </span>
              {copy.chat.inCircle(pickedPeople.length + 1, pickedAgents.length)}
            </span>
            {reconnecting && (
              <span className="small muted away" role="status">
                {copy.chat.createWhenBack}
              </span>
            )}
            <span className="right">
              <button type="button" className="btn sm" onClick={onClose}>
                {copy.chat.cancel}
              </button>
              <button type="submit" className="btn primary sm" disabled={!canCreate}>
                {copy.chat.create(trimmed || copy.chat.nameHint)}
              </button>
            </span>
          </div>
        </form>
        <aside className="pv" aria-label={copy.chat.howItOpens}>
          <div className="head">
            <span className="lbl">{copy.chat.howItOpens}</span>
            <span className="live">{copy.chat.updatesAsYouPick}</span>
          </div>
          <div className="body">
            <div className="mini">
              <div className="bar">
                <span className="nm">
                  <Hash />
                  {trimmed || copy.chat.nameHint}
                </span>
                {purpose.trim() && <span className="pp">{purpose.trim()}</span>}
                <span className="pill">{scopeWord}</span>
              </div>
              <div className="stream">
                <div className="joined">
                  <Mark size={34} settle />
                  <span className="txt">
                    <b>{meName}</b> starts #{trimmed || copy.chat.nameHint}.
                    {joinSentence.length > 0 && (
                      <>
                        {" "}
                        {joinSentence.map((n, i) => (
                          <span key={n}>
                            <b>{n}</b>
                            {i < joinSentence.length - 2
                              ? ", "
                              : i === joinSentence.length - 2
                                ? " and "
                                : ""}
                          </span>
                        ))}
                        {joinSentence.length === 1
                          ? copy.chat.joinsCircleOne
                          : copy.chat.joinCircle}
                      </>
                    )}
                  </span>
                </div>
                <div className="roster">
                  <span className="avatar">{initials(meName)}</span>
                  {pickedPeople.map((p) => (
                    <span key={p.id} className="avatar">
                      {initials(p.name)}
                    </span>
                  ))}
                  {pickedAgents.length > 0 && <span className="seam" />}
                  {pickedAgents.map((a) => (
                    <AgentTile key={a.sessionId} id={a.sessionId} title={a.title} status={a.live} />
                  ))}
                  <span className="n">
                    {copy.chat.peopleCount(pickedPeople.length + 1)} ·{" "}
                    {copy.chat.agentCount(pickedAgents.length)}
                  </span>
                </div>
                <p className="empty-line">{copy.chat.empty}</p>
              </div>
              <div className="comp">
                {(pickedAgents.length > 0 || pickedPeople.length > 0) && (
                  <div className="mention" aria-hidden="true">
                    {[
                      ...pickedAgents.slice(0, 2).map((a) => ({
                        key: a.sessionId,
                        name: a.title,
                        agent: true,
                        sub: `${copy.chat.ownersAgent(nameOf(a.ownerId))} · ${statusWord(a.live).toLowerCase()}`,
                        live: a.live,
                      })),
                      ...pickedPeople.slice(0, 1).map((p) => ({
                        key: p.id,
                        name: p.name,
                        agent: false,
                        sub: copy.chat.person,
                        live: null,
                      })),
                    ].map((it, i) => (
                      <div className={`it${i === 0 ? " on" : ""}`} key={it.key}>
                        {it.agent ? (
                          <AgentTile
                            id={it.key}
                            title={it.name}
                            status={it.live}
                            size="xs"
                            withDot={false}
                          />
                        ) : (
                          <span className="avatar xs">{initials(it.name)}</span>
                        )}
                        <span className="nm">{it.name}</span>
                        <span className="s">{it.sub}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="line">
                  {pickedAgents[0] ? (
                    <>
                      <span className="m">@{pickedAgents[0].title.slice(0, 1)}</span>
                      <span className="ph">{pickedAgents[0].title.slice(1)}, …</span>
                    </>
                  ) : (
                    <span className="ph">
                      {copy.chat.placeholder(trimmed || copy.chat.nameHint)}
                    </span>
                  )}
                </div>
                <div className="row">
                  <span className="send" aria-hidden="true">
                    <Icon d={ICONS.send} size={14} />
                  </span>
                </div>
              </div>
            </div>
            <div className="facts">
              <div className="fact">
                <Icon d={ICONS.columns} size={14} />
                <span>
                  <b>{scopeWord}</b> {projectScope ? copy.chat.factInvite : copy.chat.factFind}
                </span>
              </div>
              <div className="fact">
                <Icon d={ICONS.handoff} size={14} />
                <span>
                  {copy.chat.factMentionA}
                  <i>@{pickedAgents[0]?.title ?? copy.chat.previewAgentName}</i>
                  {copy.chat.factMentionB}
                  <i>
                    {pickedAgents[0]
                      ? copy.chat.ownersAgent(nameOf(pickedAgents[0].ownerId))
                      : copy.chat.ownersAgent(meName)}
                  </i>
                  {copy.chat.factMentionC}
                </span>
              </div>
              <div className="fact">
                <Icon d={ICONS.memory} size={14} />
                <span>{copy.chat.factKept(orgName)}</span>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

export { joinNames };
