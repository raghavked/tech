/**
 * Team skills in a session (docs/22_skills.md): the card for a skill drafted from this session
 * (Keep, Edit, Dismiss, and what it was drawn from), the offer to save a prompt that worked
 * first time, the small line a used skill leaves in the stream, and the composer's picker of
 * saved prompts. The data comes from GET /api/skills/:org/session/:session, read again when
 * the session comes to rest.
 */
import type { SessionState } from "@henosis/kernel";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { copy } from "../copy.js";
import type { TurnMark } from "../replay.js";
import {
  dismissOffer,
  offerDismissed,
  promptNameOf,
  type SavedPrompt,
  type SessionSkills,
  type SkillRow,
  skillPaths,
  skillsApi,
  tidySkillName,
  turnOfHash,
} from "../skills.js";
import { ICONS, Icon, Loader, toast } from "../ui.js";
import type { Step } from "./blocks.js";

const c = copy.skills;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface SessionSkillsState {
  data: SessionSkills | null;
  reload: () => void;
  userId: string;
  sessionId: string;
  branch: string;
}

/**
 * What the session shows of the library. Read when the session is joined and again each time
 * it comes to rest (a turn ended, something was said while idle): that is when the server
 * drafts. While a model is writing a draft, it is asked again until the draft is there.
 */
export function useSessionSkills(
  orgId: string,
  userId: string,
  sessionId: string,
  s: SessionState | null,
): SessionSkillsState {
  const [data, setData] = useState<SessionSkills | null>(null);
  const branch = s?.branch ?? "main";
  const resting = s !== null && s.currentTurn === null;
  // What changes when the session rests anew: turns ended, words said, votes cast.
  const restKey = s
    ? `${branch}:${s.turns.length}:${s.notes.length}:${Object.keys(s.directives).length}:${s.status}`
    : "";
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = useCallback(() => {
    skillsApi
      .session(orgId, userId, sessionId, branch)
      .then((d) => {
        if (alive.current) setData(d);
      })
      .catch(() => {
        // No library here for this person (an older server, a workspace they left): no cards.
        if (alive.current) setData(null);
      });
  }, [orgId, userId, sessionId, branch]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `restKey` is the trigger; it names the rest the read belongs to
  useEffect(() => {
    if (!resting) return;
    // The server looks a moment after the last word; a second read catches a slow one.
    const soon = setTimeout(load, 450);
    const later = setTimeout(load, 2500);
    return () => {
      clearTimeout(soon);
      clearTimeout(later);
    };
  }, [resting, restKey, load]);
  const drafting = data?.drafting === true;
  useEffect(() => {
    if (!drafting) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [drafting, load]);
  return { data, reload: load, userId, sessionId, branch };
}

/**
 * A link from the library opens a session at a turn (`?turn=N` on its route): once the turn's
 * mark is known the reader is taken there, once, as the scrubber would.
 */
export function useTurnLink(marks: TurnMark[], onView: (seq: number | null) => void): void {
  const done = useRef(false);
  const wanted = turnOfHash(typeof location === "undefined" ? "" : location.hash);
  useEffect(() => {
    if (done.current || wanted === null || marks.length === 0) return;
    const mark = marks.find((m) => m.turn === wanted);
    if (!mark) return;
    done.current = true;
    // The newest turn is "now": nothing to look back at.
    if (mark !== marks[marks.length - 1]) onView(mark.endSeq);
  }, [marks, wanted, onView]);
}

/** What a draft was drawn from, in a few words: its signals, without repeats. */
function drawnFrom(skill: SkillRow): string {
  const kinds = [...new Set(skill.origin.corrections.map((x) => x.kind))];
  return kinds.map((k) => c.card.signals[k] ?? k).join(", ");
}

/** The cards between the stream and the composer; nothing when there is nothing to say. */
export function SessionSkillCards({
  skills,
  orgId,
}: {
  skills: SessionSkillsState;
  orgId: string;
}) {
  const { data, reload, userId, sessionId, branch } = skills;
  const [busy, setBusy] = useState<string | null>(null);
  const [keptNow, setKeptNow] = useState<ReadonlySet<string>>(() => new Set());
  const [hidden, setHidden] = useState(0);
  // A card that arrives while the reader is at the end of the stream is brought into view, as
  // a new message is: the composer sits over the end of the column otherwise.
  const region = useRef<HTMLElement>(null);
  const shows = data
    ? `${data.proposals.map((p) => p.id).join()}|${data.kept.length}|${data.offer?.directiveId ?? ""}|${data.drafting}`
    : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shows` names what the region holds
  useLayoutEffect(() => {
    const el = region.current;
    const scroller = el?.closest(".scroll");
    if (!el || !scroller) return;
    const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (below <= el.offsetHeight + 120) scroller.scrollTop = scroller.scrollHeight;
  }, [shows, keptNow, hidden]);
  if (!data) return null;
  const offer =
    data.offer && !offerDismissed(sessionId, data.offer.directiveId) ? data.offer : null;
  // A skill kept from this card, or kept automatically, says so once in the session it came from.
  const kept = data.kept.filter(
    (k) => keptNow.has(k.id) || (k.keptBy === "auto" && !offerDismissed(sessionId, k.id)),
  );
  if (data.proposals.length === 0 && kept.length === 0 && !offer && !data.drafting) return null;
  const act = (skill: SkillRow, what: "keep" | "retire") => {
    setBusy(skill.id);
    (what === "keep"
      ? skillsApi.keep(orgId, userId, skill.id)
      : skillsApi.retire(orgId, userId, skill.id)
    )
      .then(() => {
        if (what === "keep") setKeptNow((prev) => new Set([...prev, skill.id]));
        toast(what === "keep" ? c.kept(skill.name) : c.dismissed(skill.name));
        reload();
      })
      .catch((e: unknown) =>
        toast(`${c.actionFailed(what === "keep" ? "keep it" : "dismiss it")}: ${messageOf(e)}`),
      )
      .finally(() => setBusy(null));
  };
  return (
    <section className="column sk-cards" aria-label={c.card.region} ref={region}>
      {data.drafting && (
        <p className="sk-card quiet" role="status">
          <Loader kind="orbit" label={c.card.drafting} />
          {c.card.drafting}
        </p>
      )}
      {data.proposals.map((p) => (
        <article className="sk-card" key={p.id} aria-label={`${c.card.title} ${p.name}`}>
          <p className="sk-card-head">
            <span className="kind">{c.card.title}</span>{" "}
            <a className="mono name" href={skillPaths.skill(orgId, p.id)}>
              {p.name}
            </a>
          </p>
          <p className="sk-card-what">{p.description}</p>
          <p className="small muted">
            {c.card.drawnFrom} {drawnFrom(p) || c.card.signals.asked}
            {p.origin.turn ? ` · ${c.atTurn(p.origin.turn)}` : ""}
          </p>
          {data.can.manage ? (
            <p className="sk-actions">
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
            </p>
          ) : (
            <p className="small muted">{c.memberWaits}</p>
          )}
        </article>
      ))}
      {kept.map((k) => (
        <p className="sk-card quiet" key={k.id} role="status">
          <Icon d={ICONS.check} size={14} />
          <span className="grow">
            {c.card.keptLine(k.name)} <a href={skillPaths.skill(orgId, k.id)}>{c.card.open}</a>
          </span>
          {k.keptBy === "auto" && (
            <button
              type="button"
              className="btn ghost sm icon"
              aria-label={c.close}
              title={c.close}
              onClick={() => {
                dismissOffer(sessionId, k.id);
                setHidden((n) => n + 1);
              }}
            >
              <Icon d={ICONS.close} size={12} />
            </button>
          )}
        </p>
      ))}
      {offer && (
        <PromptOfferCard
          directive={offer.directive}
          rating={offer.rating}
          leads={data.can.manage}
          onSave={(name) =>
            skillsApi.savePrompt(orgId, userId, sessionId, branch, name).then((r) => {
              toast(c.card.promptSaved(r.skill.name, r.skill.status === "active"));
              reload();
            })
          }
          onDismiss={() => {
            dismissOffer(sessionId, offer.directiveId);
            setHidden((n) => n + 1);
          }}
        />
      )}
    </section>
  );
}

function PromptOfferCard({
  directive,
  rating,
  leads,
  onSave,
  onDismiss,
}: {
  directive: string;
  rating: number;
  leads: boolean;
  onSave: (name: string) => Promise<void>;
  onDismiss: () => void;
}) {
  const id = useId();
  const [name, setName] = useState(() => promptNameOf(directive));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="sk-card"
      aria-label={c.card.promptTitle}
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        onSave(name)
          .catch((err: unknown) => setError(messageOf(err)))
          .finally(() => setBusy(false));
      }}
    >
      <p className="sk-card-head">
        <span className="kind">{c.card.promptTitle}</span>
      </p>
      <blockquote className="sk-card-quote">{directive}</blockquote>
      <p className="small muted">{c.card.promptLine(rating)}</p>
      <p className="sk-actions">
        <label className="sr-only" htmlFor={id}>
          {c.card.promptName}
        </label>
        <input
          id={id}
          className="input sm mono"
          value={name}
          maxLength={64}
          placeholder={c.card.promptName}
          onChange={(e) => setName(tidySkillName(e.target.value))}
        />
        <button type="submit" className="btn primary sm" aria-disabled={busy || undefined}>
          {c.card.savePrompt}
        </button>
        <button type="button" className="btn ghost sm" onClick={onDismiss}>
          {c.card.notNow}
        </button>
      </p>
      {!leads && <p className="small muted">{c.memberWaits}</p>}
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** "Used the skill rate-limiter": the one small line a read skill leaves; it opens the skill. */
export function SkillUsedLine({ step, projectId }: { step: Step; projectId: string }) {
  let name = "";
  try {
    name = String((JSON.parse(step.args) as { name?: unknown }).name ?? "");
  } catch {
    name = "";
  }
  if (step.ok === false)
    return (
      <p className="sk-used failed small">
        <Icon d={ICONS.memory} size={13} />
        {c.usedTried} <span className="mono">{name}</span>
        <span className="faint"> · {step.result}</span>
      </p>
    );
  return (
    <p className="sk-used small">
      <Icon d={ICONS.memory} size={13} />
      {c.used}{" "}
      <a className="mono" href={skillPaths.fromProject(projectId, name)}>
        {name}
      </a>
    </p>
  );
}

export interface PromptSource {
  list: SavedPrompt[];
  orgId: string;
}

/**
 * The composer's way to start from a saved prompt: a chip beside "steer · goal" that opens a
 * short list with a filter. Picking one puts its words in the field, to be read and changed
 * before they are sent. Escape closes it and focus goes back to the chip.
 */
export function PromptPicker({
  source,
  onPick,
}: {
  source: PromptSource;
  onPick: (body: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const chip = useRef<HTMLButtonElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const close = useCallback(() => {
    setOpen(false);
    setQ("");
    chip.current?.focus();
  }, []);
  useEffect(() => {
    if (open) filter.current?.focus();
  }, [open]);
  const needle = q.trim().toLowerCase();
  const shown = source.list.filter(
    (p) => !needle || `${p.name} ${p.description} ${p.body}`.toLowerCase().includes(needle),
  );
  return (
    <>
      <button
        ref={chip}
        type="button"
        className={`chip sk-prompts${open ? " on" : ""}`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={c.prompts.title}
        onClick={() => setOpen((v) => !v)}
      >
        {c.prompts.button}
        <Icon d={ICONS.chevron} size={11} className="chev" />
      </button>
      {open && (
        <section
          className="sk-prompts-pop"
          id={panelId}
          aria-label={c.prompts.title}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            close();
          }}
        >
          <div className="sk-prompts-head">
            <input
              ref={filter}
              className="input sm"
              type="search"
              value={q}
              placeholder={c.prompts.filter}
              aria-label={c.prompts.filter}
              onChange={(e) => setQ(e.target.value)}
            />
            <a className="small" href={skillPaths.list(source.orgId)}>
              {c.prompts.manage}
            </a>
          </div>
          {shown.length === 0 && <p className="small muted">{c.prompts.none}</p>}
          <ul className="sk-prompts-list">
            {shown.slice(0, 20).map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  aria-label={c.prompts.use(p.name)}
                  onClick={() => {
                    onPick(p.body);
                    setOpen(false);
                    setQ("");
                  }}
                >
                  <span className="mono name">{p.name}</span>
                  <span className="what">{p.body}</span>
                  {p.byName && <span className="small faint">{c.prompts.by(p.byName)}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
