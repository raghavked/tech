/**
 * The desk and private sessions on the page (docs/25_desk_and_followups.md, docs/07):
 * - `AskDesk`: the box on the home page, with the answer, its sources as links, and what the
 *   desk did when the record did not hold the answer.
 * - `DeskReply`: the desk's message in a group.
 * - `DeskInbox`: the cards at the top of the inbox: a question with its answer box, a reminder
 *   with Snooze and Not mine.
 * - `FollowupsCard`: Settings → Workspace → Follow-ups.
 * - `StaleList`: the manager's view of what is stale and who was reminded.
 * - `PrivacySection`, `PrivateBadge`, `PrivateChoice`: a session's privacy in the share sheet,
 *   on the board, and on the new-session control.
 */
import type { Message } from "@henosis/chat";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Me, Workspace } from "../api.js";
import { useFetch } from "../api.js";
import { timeOf } from "../chat/shared.js";
import { copy } from "../copy.js";
import {
  type DeskAnswer,
  type DeskQuestion,
  type DeskSource,
  deskApi,
  type FollowupPolicy,
  type FollowupsView,
  type PrivacyView,
  parseDeskMessage,
  type StaleItem,
  waitedWords,
} from "../desk.js";
import type { Identity } from "../identity.js";
import { Icon, Loader, toast } from "../ui.js";

const c = copy.desk;
const cp = copy.privacy;

/** A service bell: the desk. */
export const DESK_ICON = "M2.5 12.5h11M4 12.5a4 4 0 0 1 8 0M8 6.5v2M6.5 6.5h3";
/** A padlock: a private session. */
export const LOCK_ICON =
  "M4.5 7.5h7a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1zM5.75 7.5V5.25a2.25 2.25 0 0 1 4.5 0V7.5";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The workspaces a person's projects are in, once each. */
function orgsOf(me: Me | null): { id: string; name: string }[] {
  const out = new Map<string, string>();
  for (const p of me?.projects ?? []) if (!out.has(p.orgId)) out.set(p.orgId, p.orgName);
  return [...out].map(([id, name]) => ({ id, name }));
}

// ---- the answer -----------------------------------------------------------------------------

/** What the desk said, with each `[n]` a link to the source it names. */
export function DeskText({
  text,
  sources,
}: {
  text: string;
  sources: readonly Pick<DeskSource, "n" | "label" | "route">[];
}) {
  const parts = text.split(/(\[\d+\])/);
  return (
    <p className="desk-text">
      {parts.map((part, i) => {
        const n = part.match(/^\[(\d+)\]$/)?.[1];
        const source = n ? sources.find((s) => s.n === Number(n)) : undefined;
        return source ? (
          <a
            // biome-ignore lint/suspicious/noArrayIndexKey: runs of one text have no identity of their own
            key={i}
            className="desk-cite"
            href={source.route}
            aria-label={`${c.sources} ${source.n}: ${source.label}`}
          >
            {source.n}
          </a>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: runs of one text have no identity of their own
          <span key={i}>{part}</span>
        );
      })}
    </p>
  );
}

function SourceList({
  sources,
}: {
  sources: readonly (Pick<DeskSource, "n" | "label" | "route"> & { where?: string })[];
}) {
  if (sources.length === 0) return null;
  return (
    <ol className="desk-sources" aria-label={c.sources}>
      {sources.map((s) => (
        <li key={s.n}>
          <span className="n mono" aria-hidden="true">
            {s.n}
          </span>
          <a href={s.route}>{s.label}</a>
          {s.where && <span className="where">{s.where}</span>}
        </li>
      ))}
    </ol>
  );
}

// ---- the home page ---------------------------------------------------------------------------

type AskState =
  | { status: "idle" }
  | { status: "busy"; question: string }
  | { status: "done"; question: string; answer: DeskAnswer }
  | { status: "error"; question: string; error: string };

/** "Ask the desk" on the home page. Nothing is drawn for a person in no workspace. */
export function AskDesk({ identity, me }: { identity: Identity; me: Me | null }) {
  const orgs = useMemo(() => orgsOf(me), [me]);
  const [org, setOrg] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [state, setState] = useState<AskState>({ status: "idle" });
  const [missing, setMissing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const orgId = org && orgs.some((o) => o.id === org) ? org : (orgs[0]?.id ?? null);
  if (!orgId) return null;
  const ask = (question: string) => {
    setState({ status: "busy", question });
    deskApi
      .ask(identity.userId, orgId, question)
      .then((answer) => {
        setState({ status: "done", question, answer });
        setText("");
        // A question the desk sent to a person shows in their inbox, and in mine as waiting.
        dispatchEvent(new Event("henosis:inbox"));
      })
      .catch((e: unknown) =>
        setState({ status: "error", question, error: messageOf(e) || c.failed }),
      );
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const question = text.trim();
    if (!question) {
      setMissing(true);
      input.current?.focus();
      return;
    }
    setMissing(false);
    if (state.status !== "busy") ask(question);
  };
  return (
    <section className="card desk-ask" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>
        <Icon d={DESK_ICON} size={16} />
        {c.askTitle}
      </h2>
      <p className="muted small">{c.askLine}</p>
      <form className="desk-form" noValidate onSubmit={submit}>
        <input
          ref={input}
          className="input grow"
          aria-label={c.askLabel}
          aria-invalid={missing || undefined}
          aria-describedby={missing ? `${id}-missing` : undefined}
          placeholder={c.askPlaceholder}
          maxLength={1000}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (missing) setMissing(false);
          }}
        />
        {orgs.length > 1 && (
          <select
            className="select"
            aria-label={c.askIn}
            value={orgId}
            onChange={(e) => setOrg(e.target.value)}
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="submit"
          className="btn primary"
          aria-disabled={state.status === "busy" || undefined}
        >
          {c.ask}
        </button>
      </form>
      {missing && (
        <p className="small danger" id={`${id}-missing`} role="alert">
          {c.needsQuestion}
        </p>
      )}
      <div className="desk-result" aria-live="polite">
        {state.status === "busy" && (
          <p className="muted small desk-wait">
            <Loader kind="orbit" label={c.asking} />
            {c.asking}
          </p>
        )}
        {state.status === "error" && (
          <p className="row desk-error">
            <span className="small danger grow" role="alert">
              {state.error}
            </span>
            <button type="button" className="btn sm" onClick={() => ask(state.question)}>
              {c.retry}
            </button>
          </p>
        )}
        {state.status === "done" && (
          <div className="desk-answer" data-found={state.answer.found}>
            <p className="desk-q serif">{state.question}</p>
            <DeskText text={state.answer.text} sources={state.answer.sources} />
            <SourceList sources={state.answer.sources} />
            <p className="small faint">
              {state.answer.asked
                ? c.askedNote(state.answer.asked.toName)
                : state.answer.sources.length > 0
                  ? state.answer.by === "model"
                    ? c.byModel
                    : c.byRecord
                  : ""}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

// ---- in a group ------------------------------------------------------------------------------

/** The desk's words in a group: who it answered, what it said, and its sources as links. */
export function DeskReply({ m, replyTo }: { m: Message; replyTo: string | null }) {
  const { body, sources } = parseDeskMessage(m.text);
  const sep = <span className="dot-sep" aria-hidden="true" />;
  return (
    <div className="msg agent desk-msg">
      <div className="meta">
        <span className="avatar agent named md desk-tile" aria-hidden="true">
          <Icon d={DESK_ICON} size={14} />
        </span>
        <span className="who">{c.name}</span>
        {sources.length > 0 && <span className="faint">{c.chatMeta}</span>}
        {replyTo && (
          <>
            {sep}
            <span className="faint reply">{c.chatTo(replyTo)}</span>
          </>
        )}
        <span className="when">{timeOf(m.at)}</span>
      </div>
      <div className="body">
        <DeskText text={body} sources={sources} />
        <SourceList sources={sources} />
      </div>
    </div>
  );
}

// ---- the inbox -------------------------------------------------------------------------------

function QuestionCard({
  q,
  identity,
  orgId,
  onDone,
}: {
  q: DeskQuestion;
  identity: Identity;
  orgId: string;
  onDone: () => void;
}) {
  const [text, setText] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!text.trim()) {
      setError(c.needsAnswer);
      box.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    deskApi
      .answer(identity.userId, orgId, q.id, text.trim(), remember && q.canRemember)
      .then((res) => {
        toast(res.remembered ? c.answeredKept : c.answered);
        dispatchEvent(new Event("henosis:inbox"));
        onDone();
      })
      .catch((err: unknown) => {
        setError(messageOf(err));
        setBusy(false);
      });
  };
  return (
    <li className="desk-card question" data-question={q.id}>
      <form onSubmit={submit} noValidate>
        <p className="desk-who small">
          <Icon d={DESK_ICON} size={14} />
          <b>{q.from === "agent" ? c.fromAgent(q.asker.name) : c.fromDesk(q.asker.name)}</b>
          <span className="faint">
            {q.route === "#/inbox" ? (
              c.askedIn(q.place)
            ) : (
              <a href={q.route}>{c.askedIn(q.place)}</a>
            )}
          </span>
        </p>
        <p className="desk-q serif" id={`${id}-q`}>
          {q.question}
        </p>
        {q.why && <p className="small muted">{c.becauseYou(q.why)}</p>}
        <label className="field">
          <span>{c.answerLabel}</span>
          <textarea
            ref={box}
            className="input"
            rows={3}
            maxLength={4000}
            placeholder={c.answerPlaceholder}
            aria-describedby={`${id}-q${error ? ` ${id}-error` : ""}`}
            aria-invalid={error ? true : undefined}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (error) setError(null);
            }}
          />
        </label>
        {error && (
          <p className="small danger" id={`${id}-error`} role="alert">
            {error}
          </p>
        )}
        <div className="desk-actions">
          {q.canRemember ? (
            <label className="desk-check" title={c.rememberHint}>
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
              />
              <span>
                {c.remember}
                <span className="small faint hint">{c.rememberHint}</span>
              </span>
            </label>
          ) : (
            <span className="small faint grow">{c.noRemember}</span>
          )}
          <button type="submit" className="btn primary sm" aria-disabled={busy || undefined}>
            {busy ? c.sending : c.send}
          </button>
        </div>
      </form>
    </li>
  );
}

function ReminderRow({
  item,
  working,
  busy,
  onAct,
}: {
  item: StaleItem;
  working: boolean;
  busy: boolean;
  onAct: (action: "snooze" | "notMine") => void;
}) {
  return (
    <li className="desk-card reminder" data-reminder={item.key}>
      <p className="desk-who small">
        <span className={`desk-kind k-${item.kind}`}>{c.kinds[item.kind] ?? item.kind}</span>
        <span className="faint">
          {item.where} · {c.waited(waitedWords(item.hours, working))}
        </span>
      </p>
      <p className="desk-what">{item.what}</p>
      <div className="desk-actions">
        <a className="btn sm" href={item.route}>
          {c.open}
        </a>
        <span className="grow" />
        <button
          type="button"
          className="btn ghost sm"
          aria-disabled={busy || undefined}
          onClick={() => !busy && onAct("snooze")}
        >
          {c.snooze}
        </button>
        <button
          type="button"
          className="btn ghost sm"
          title={c.notMineHint}
          aria-disabled={busy || undefined}
          onClick={() => !busy && onAct("notMine")}
        >
          {c.notMine}
        </button>
      </div>
    </li>
  );
}

function DeskInboxOrg({ identity, orgId }: { identity: Identity; orgId: string }) {
  const me = identity.userId;
  const questions = useFetch(() => deskApi.questions(me, orgId), `desk-q:${me}:${orgId}`);
  const followups = useFetch(() => deskApi.followups(me, orgId), `desk-f:${me}:${orgId}`);
  const [busy, setBusy] = useState<string | null>(null);
  const reloadQ = questions.reload;
  const reloadF = followups.reload;
  useEffect(() => {
    const again = () => {
      reloadQ();
      reloadF();
    };
    addEventListener("henosis:inbox", again);
    return () => removeEventListener("henosis:inbox", again);
  }, [reloadQ, reloadF]);
  const toMe = questions.data?.toMe ?? [];
  const mine = questions.data?.mine ?? [];
  // A question is its own card; the reminder of it would say the same thing twice.
  const reminders = (followups.data?.mine ?? []).filter((r) => r.kind !== "question");
  const working = followups.data?.policy.workingHours ?? true;
  const act = (key: string, action: "snooze" | "notMine") => {
    setBusy(key);
    deskApi
      .act(me, orgId, key, action)
      .then(() => {
        toast(action === "snooze" ? c.snoozed : c.handed);
        dispatchEvent(new Event("henosis:inbox"));
      })
      .catch((e: unknown) => toast(messageOf(e)))
      .finally(() => setBusy(null));
  };
  if (questions.error && !questions.data)
    return (
      <p className="small danger" role="alert">
        {c.loadFailed}
      </p>
    );
  if (toMe.length + mine.length + reminders.length === 0) return null;
  return (
    <>
      {toMe.length > 0 && (
        <section className="desk-group" aria-label={c.questionsTitle}>
          <h2>
            {c.questionsTitle}
            <span className="count">{toMe.length}</span>
          </h2>
          <p className="small muted">{c.questionsWhy}</p>
          <ul className="desk-cards">
            {toMe.map((q) => (
              <QuestionCard key={q.id} q={q} identity={identity} orgId={orgId} onDone={reloadQ} />
            ))}
          </ul>
        </section>
      )}
      {reminders.length > 0 && (
        <section className="desk-group" aria-label={c.remindersTitle}>
          <h2>
            {c.remindersTitle}
            <span className="count">{reminders.length}</span>
          </h2>
          <p className="small muted">{c.remindersWhy}</p>
          <ul className="desk-cards">
            {reminders.map((r) => (
              <ReminderRow
                key={r.key}
                item={r}
                working={working}
                busy={busy === r.key}
                onAct={(action) => act(r.key, action)}
              />
            ))}
          </ul>
        </section>
      )}
      {mine.length > 0 && (
        <section className="desk-group quiet" aria-label={c.youAsked}>
          <h2>{c.youAsked}</h2>
          <ul className="desk-asked">
            {mine.map((q) => (
              <li key={q.id}>
                <span className="serif">{q.question}</span>
                <span className="small faint">{c.waitingOn(q.toName)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** The desk's cards at the top of the inbox, for every workspace the person is in. */
export function DeskInbox({ identity, me }: { identity: Identity; me: Me | null }) {
  const orgs = useMemo(() => orgsOf(me), [me]);
  if (orgs.length === 0) return null;
  return (
    <div className="desk-inbox">
      {orgs.map((o) => (
        <DeskInboxOrg key={o.id} identity={identity} orgId={o.id} />
      ))}
    </div>
  );
}

// ---- Settings → Workspace → Follow-ups -------------------------------------------------------

function HoursField({
  label,
  value,
  edit,
  onChange,
}: {
  label: string;
  value: number;
  edit: boolean;
  onChange: (v: number) => void;
}) {
  const id = useId();
  return (
    <div className="desk-row">
      <label htmlFor={id}>{label}</label>
      {edit ? (
        <span className="desk-hours">
          <input
            id={id}
            className="input sm mono"
            type="number"
            inputMode="decimal"
            min={1}
            max={720}
            step={1}
            value={Number.isFinite(value) ? value : ""}
            onChange={(e) => onChange(e.target.valueAsNumber)}
          />
          <span className="small muted">{c.hours}</span>
        </span>
      ) : (
        <span className="desk-value" id={id}>
          {c.hoursOf(value)}
        </span>
      )}
    </div>
  );
}

function Toggle({
  label,
  hint,
  checked,
  edit,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  edit: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="desk-row">
      {edit ? (
        <label className="desk-check wide">
          <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
          <span>
            {label}
            {hint && <span className="small faint hint">{hint}</span>}
          </span>
        </label>
      ) : (
        <>
          <span>
            {label}
            {hint && <span className="small faint hint">{hint}</span>}
          </span>
          <span className="desk-value">{checked ? c.yes : c.no}</span>
        </>
      )}
    </div>
  );
}

export function FollowupsCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const loaded = useFetch(() => deskApi.followups(me, org), `desk-policy:${me}:${org}`);
  const [draft, setDraft] = useState<FollowupPolicy | null>(null);
  const [view, setView] = useState<FollowupsView | null>(null);
  const [busy, setBusy] = useState<"save" | "sweep" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const current = view ?? loaded.data;
  const policy = draft ?? current?.policy ?? null;
  const edit = current?.canEdit === true;
  const head = (
    <h3>
      <Icon d={DESK_ICON} size={14} />
      {c.followTitle}
      {policy && (
        <span className={`pill status ${policy.enabled ? "running" : "paused"}`}>
          {policy.enabled ? c.yes : c.no}
        </span>
      )}
    </h3>
  );
  if (!current || !policy)
    return (
      <div className="ws-card desk-follow" id={`followups-${org}`}>
        {head}
        {loaded.error ? (
          <p className="row">
            <span className="small danger grow" role="alert">
              {c.failed}
            </span>
            <button type="button" className="btn sm" onClick={loaded.reload}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small">
            <Loader kind="orbit" label={c.reading} />
            {c.reading}
          </p>
        )}
      </div>
    );
  const set = (patch: Partial<FollowupPolicy>) => {
    setDraft({ ...policy, ...patch });
    setError(null);
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !draft) return;
    setBusy("save");
    deskApi
      // The working day is counted on the clock of whoever saves it.
      .setFollowups(me, org, { ...draft, utcOffsetMinutes: -new Date().getTimezoneOffset() })
      .then((next) => {
        setView(next);
        setDraft(null);
        toast(c.saved);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(null));
  };
  const sweep = () => {
    if (busy) return;
    setBusy("sweep");
    deskApi
      .sweep(me, org)
      .then((next) => {
        setView(next);
        toast(c.checked(next.sent));
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(null));
  };
  return (
    <div className="ws-card desk-follow" id={`followups-${org}`}>
      {head}
      <p className="muted">{c.followIntro}</p>
      <form onSubmit={save} noValidate aria-describedby={error ? errorId : undefined}>
        <Toggle
          label={c.followOn}
          checked={policy.enabled}
          edit={edit}
          onChange={(enabled) => set({ enabled })}
        />
        <HoursField
          label={c.first}
          value={policy.firstHours}
          edit={edit}
          onChange={(firstHours) => set({ firstHours })}
        />
        <HoursField
          label={c.second}
          value={policy.secondHours}
          edit={edit}
          onChange={(secondHours) => set({ secondHours })}
        />
        <HoursField
          label={c.lead}
          value={policy.leadHours}
          edit={edit}
          onChange={(leadHours) => set({ leadHours })}
        />
        <Toggle
          label={c.workingHours}
          hint={c.workingHoursHint}
          checked={policy.workingHours}
          edit={edit}
          onChange={(workingHours) => set({ workingHours })}
        />
        <Toggle
          label={c.weeklyDigest}
          checked={policy.weeklyDigest}
          edit={edit}
          onChange={(weeklyDigest) => set({ weeklyDigest })}
        />
        {error && (
          <p className="small danger" id={errorId} role="alert">
            {error}
          </p>
        )}
        {edit ? (
          <div className="desk-actions">
            <button
              type="submit"
              className="btn primary sm"
              aria-disabled={!draft || busy !== null || undefined}
            >
              {busy === "save" ? c.saving : c.save}
            </button>
            <button
              type="button"
              className="btn sm"
              aria-disabled={busy !== null || undefined}
              onClick={sweep}
            >
              {c.checkNow}
            </button>
          </div>
        ) : (
          <p className="small faint">{c.readOnly}</p>
        )}
      </form>
      <p className="small faint">{c.sweepNote}</p>
    </div>
  );
}

// ---- the manager's view ----------------------------------------------------------------------

/** How a stale thing's reminders read on one line: "reminded Bo twice · Ana was told as the lead". */
export function remindedLine(item: Pick<StaleItem, "reminded">): string {
  const people = new Map<string, number>();
  const leads: string[] = [];
  for (const r of item.reminded) {
    if (r.step === 3) {
      if (!leads.includes(r.name)) leads.push(r.name);
    } else people.set(r.name, (people.get(r.name) ?? 0) + 1);
  }
  const parts = [
    ...[...people].map(([name, times]) => c.reminded(name, times)),
    ...leads.map((name) => c.leadTold(name)),
  ];
  return parts.length ? parts.join(" · ") : c.remindedNone;
}

/** What is stale in a workspace and who was reminded. Drawn for a lead; nothing for anyone else. */
export function StaleList({ identity, orgId }: { identity: Identity; orgId: string | null }) {
  const me = identity.userId;
  const loaded = useFetch(
    orgId ? () => deskApi.followups(me, orgId) : null,
    `desk-stale:${me}:${orgId ?? ""}`,
  );
  const reload = loaded.reload;
  useEffect(() => {
    addEventListener("henosis:inbox", reload);
    return () => removeEventListener("henosis:inbox", reload);
  }, [reload]);
  const view = loaded.data;
  if (!view?.canEdit) return null;
  return (
    <section className="group desk-stale" aria-label={c.staleTitle}>
      <h2>
        {c.staleTitle}
        {view.stale.length > 0 && <span className="count">{view.stale.length}</span>}
      </h2>
      <p className="small muted">{c.staleLine}</p>
      {view.stale.length === 0 ? (
        <p className="muted quietline">{c.staleEmpty}</p>
      ) : (
        <ul className="desk-stale-list">
          {view.stale.map((s) => (
            <li key={s.key}>
              <span className={`desk-kind k-${s.kind}`}>{c.kinds[s.kind] ?? s.kind}</span>
              <span className="what">
                {/* a question lives in its person's inbox: nothing for the lead to open */}
                {s.route === "#/inbox" ? <span>{s.where}</span> : <a href={s.route}>{s.where}</a>}
                <span className="s">
                  {s.what} · {c.staleOn(s.on.map((p) => p.name).join(", "))}
                </span>
              </span>
              <span className="when small">
                <b>{c.waited(waitedWords(s.hours, view.policy.workingHours))}</b>
                <span className="faint">{remindedLine(s)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---- private sessions ------------------------------------------------------------------------

/** The "Private" mark beside a session's title. */
export function PrivateBadge({ title }: { title?: string }): ReactNode {
  return (
    <span className="pill private-pill" title={title}>
      <Icon d={LOCK_ICON} size={11} />
      {cp.badge}
    </span>
  );
}

/** The new-session control's choice: open to the project (as always) or private. */
export function PrivateChoice({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="desk-check private-choice">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <Icon d={LOCK_ICON} size={13} />
        {cp.newPrivate}
        <span className="small faint hint">{cp.newPrivateHint}</span>
      </span>
    </label>
  );
}

/** Read a session's privacy; `null` while loading, and after a refusal. */
export function usePrivacy(userId: string, projectId: string, sessionId: string) {
  const loaded = useFetch(
    () => deskApi.privacy(userId, projectId, sessionId),
    `privacy:${userId}:${projectId}:${sessionId}`,
  );
  const [view, setView] = useState<PrivacyView | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another session's answer is not this one's
  useEffect(() => setView(null), [projectId, sessionId]);
  return { view: view ?? loaded.data, error: loaded.error, loading: loaded.loading, setView };
}

/** The share sheet's section: who can find the session, and its owner's switch. */
export function PrivacySection({
  userId,
  projectId,
  sessionId,
  state,
}: {
  userId: string;
  projectId: string;
  sessionId: string;
  state: ReturnType<typeof usePrivacy>;
}) {
  const { view, setView } = state;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const id = useId();
  if (!view)
    return (
      <section className="group privacy" aria-label={cp.title}>
        <h3>{cp.title}</h3>
        <p className={`small ${state.error ? "danger" : "muted"}`}>
          {state.error ? cp.failed : cp.reading}
        </p>
      </section>
    );
  const send = (body: { private?: boolean; shared?: string[] }, done?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    deskApi
      .setPrivacy(userId, projectId, sessionId, body)
      .then((next) => {
        setView(next);
        if (done) toast(done);
        dispatchEvent(new Event("henosis:fleet"));
      })
      .catch((e: unknown) => setError(messageOf(e) || cp.failed))
      .finally(() => setBusy(false));
  };
  const shared = view.shared.map((p) => p.id);
  const candidates = view.people.filter((p) => !shared.includes(p.id));
  return (
    <section className="group privacy" aria-label={cp.title} data-private={view.private}>
      <h3>
        {cp.title}
        {view.private && <PrivateBadge />}
      </h3>
      {view.canChange ? (
        <label className="desk-check wide">
          <input
            type="checkbox"
            role="switch"
            aria-checked={view.private}
            checked={view.private}
            aria-describedby={`${id}-line`}
            disabled={busy}
            onChange={(e) =>
              send({ private: e.target.checked }, e.target.checked ? cp.madePrivate : cp.madeOpen)
            }
          />
          <span>{cp.switchLabel}</span>
        </label>
      ) : (
        <p className="small faint">{cp.notOwner}</p>
      )}
      <p className="small muted" id={`${id}-line`}>
        {view.private ? cp.privateLine : cp.openLine(projectId)}
      </p>
      {view.private ? (
        <>
          <p className="small faint">{cp.leadLine}</p>
          <h4>{cp.sharedWith}</h4>
          {view.shared.length === 0 ? (
            <p className="small muted">{view.canChange ? cp.nobody : cp.nobody.split(".")[0]}</p>
          ) : (
            <ul className="privacy-list">
              {view.shared.map((p) => (
                <li key={p.id}>
                  <span className="serif">{p.name}</span>
                  {view.canChange && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={cp.remove(p.name)}
                      disabled={busy}
                      onClick={() => send({ shared: shared.filter((x) => x !== p.id) })}
                    >
                      <Icon d="M4 4l8 8M12 4l-8 8" size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {view.canChange && candidates.length > 0 && (
            <form
              className="row privacy-add"
              onSubmit={(e) => {
                e.preventDefault();
                if (!pick) return;
                send({ shared: [...shared, pick] });
                setPick("");
              }}
            >
              <select
                className="select sm grow"
                aria-label={cp.shareWith}
                value={pick}
                onChange={(e) => setPick(e.target.value)}
              >
                <option value="">{cp.pick}</option>
                {candidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <button type="submit" className="btn sm" disabled={!pick || busy}>
                {cp.add}
              </button>
            </form>
          )}
        </>
      ) : (
        view.canChange && <p className="small faint">{cp.unsendLine}</p>
      )}
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
