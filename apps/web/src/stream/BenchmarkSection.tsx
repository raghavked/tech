/**
 * Details → Benchmarks (docs/27_benchmarks.md): the benchmarks this session is a case of, and
 * "Add to a benchmark" for a session that has finished. A lead or an admin adds a session; a
 * private session is added only by its owner, and the section says what that shares. A session
 * that is still working, or that wrote nothing to compare a run with, shows no button.
 */
import type { SessionState } from "@henosis/kernel";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { benchmarksApi, benchPaths, type SessionBench } from "../benchmarks.js";
import { copy } from "../copy.js";
import { toast } from "../ui.js";

const c = copy.benchmarks.session;

export function BenchmarkSection({ s, me, orgId }: { s: SessionState; me: string; orgId: string }) {
  const [view, setView] = useState<SessionBench | null>(null);
  const [again, setAgain] = useState(0);
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const choice = useRef<HTMLSelectElement>(null);
  const form = useRef<HTMLFormElement>(null);
  // The form opens on a press: the choice is its first field and takes the focus. Escape puts
  // the form away and stops there, before the drawer it sits in hears the key and closes too.
  useEffect(() => {
    if (!adding) return;
    choice.current?.focus();
    const el = form.current;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setAdding(false);
      setError(null);
      // Once the form is gone the button is back: the focus returns to it.
      requestAnimationFrame(() => opener.current?.focus());
    };
    el?.addEventListener("keydown", onKey);
    return () => el?.removeEventListener("keydown", onKey);
  }, [adding]);
  const id = useId();
  // Whether the session can be a case changes when a turn ends or something starts to wait.
  const resting = s.status;
  const turn = s.turn;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `resting`, `turn` and `again` are what make the answer stale
  useEffect(() => {
    let live = true;
    benchmarksApi
      .session(orgId, me, s.sessionId)
      .then((res) => {
        if (live) setView(res);
      })
      .catch(() => {
        if (live) setView(null);
      });
    return () => {
      live = false;
    };
  }, [orgId, me, s.sessionId, resting, turn, again]);

  // A session that is in no benchmark and cannot be added says nothing: most are neither.
  if (!view || (view.in.length === 0 && !(view.ready && view.canAdd))) return null;
  const close = () => {
    setAdding(false);
    setError(null);
    requestAnimationFrame(() => opener.current?.focus());
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    benchmarksApi
      .addCase(orgId, me, {
        sessionId: s.sessionId,
        ...(target ? { benchmarkId: target } : { name: name.trim() || view.suggestedName }),
      })
      .then((res) => {
        toast(c.added(res.benchmark.name));
        setAdding(false);
        setAgain((n) => n + 1);
      })
      .catch((err: unknown) =>
        setError(`${c.failed}: ${err instanceof Error ? err.message : String(err)}`),
      )
      .finally(() => setBusy(false));
  };
  return (
    <section className="group bm-session" aria-label={c.title}>
      <h3>{c.title}</h3>
      {view.in.length > 0 && (
        <p className="small">
          {c.inLine}{" "}
          {view.in.map((b, i) => (
            <span key={b.id}>
              {i > 0 && ", "}
              <a href={benchPaths.one(orgId, b.id)}>{b.name}</a>
            </span>
          ))}
        </p>
      )}
      {view.ready && view.canAdd && !adding && (
        <button
          ref={opener}
          type="button"
          className="btn sm"
          onClick={() => {
            setTarget(view.benchmarks[0]?.id ?? "");
            setName(view.suggestedName);
            setAdding(true);
          }}
        >
          {c.add}
        </button>
      )}
      {adding && (
        <form ref={form} className="bm-session-form" aria-label={c.add} onSubmit={submit}>
          <label htmlFor={`${id}-b`}>{c.choose}</label>
          <select
            ref={choice}
            id={`${id}-b`}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {view.benchmarks.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
            <option value="">{c.newOne}</option>
          </select>
          {target === "" && (
            <>
              <label htmlFor={`${id}-n`}>{c.name}</label>
              <input
                id={`${id}-n`}
                type="text"
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
              />
            </>
          )}
          {view.private && <p className="small muted">{c.privateNote}</p>}
          {error && (
            <p className="small bm-error" role="alert">
              {error}
            </p>
          )}
          <div className="bm-actions">
            <button type="submit" className="btn primary sm" disabled={busy}>
              {c.confirm}
            </button>
            <button type="button" className="btn ghost sm" onClick={close}>
              {c.cancel}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
