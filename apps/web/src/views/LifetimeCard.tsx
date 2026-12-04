/**
 * Settings, Workspace, "Data": the lifetime of what waits (docs/26_governance.md). An
 * approval nobody votes on and a plan nobody rates wait for ever unless an admin gives them a
 * lifetime here. A member reads the sentence; an admin sets the hours, or none.
 */
import { type FormEvent, useId, useRef, useState } from "react";
import { getJson, sendJson, useFetch, type Workspace } from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { apiUrl } from "../shell.js";
import { toast } from "../ui.js";

interface LifetimeView {
  lifetime: { hours: number | null };
  canManage: boolean;
  defaultHours: number;
}

const urlOf = (userId: string, org: string) =>
  apiUrl(`/api/governance/${encodeURIComponent(org)}/lifetime?user=${encodeURIComponent(userId)}`);

export const lifetimeApi = {
  read: (userId: string, org: string) => getJson<LifetimeView>(urlOf(userId, org)),
  set: (userId: string, org: string, hours: number | null) =>
    sendJson<LifetimeView>("PUT", urlOf(userId, org), { hours }),
};

export function LifetimeCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const c = copy.lifetime;
  const me = identity.userId;
  const org = workspace.id;
  const loaded = useFetch(() => lifetimeApi.read(me, org), `lifetime:${me}:${org}`);
  const [saved, setSaved] = useState<LifetimeView | null>(null);
  const view = saved ?? loaded.data ?? null;
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  if (!view)
    return (
      <div className="ws-card gov-card" id={`lifetime-${org}`}>
        <h4>{c.title}</h4>
        {loaded.error ? (
          <p className="small danger" role="alert">
            {loaded.error}
          </p>
        ) : (
          <p className="small muted">{c.reading}</p>
        )}
      </div>
    );
  const hours = view.lifetime.hours;
  const text = typed ?? (hours === null ? "" : String(hours));
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const raw = text.trim();
    const n = raw === "" ? null : Number(raw);
    if (n !== null && !(Number.isInteger(n) && n >= 1 && n <= 8760)) {
      setError(c.invalid);
      input.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    lifetimeApi
      .set(me, org, n)
      .then((res) => {
        setSaved(res);
        setTyped(null);
        toast(c.saved(res.lifetime.hours));
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="ws-card gov-card" id={`lifetime-${org}`}>
      <h4>{c.title}</h4>
      {view.canManage ? (
        <form className="gov-retention" noValidate onSubmit={save}>
          <label htmlFor={inputId}>{c.label}</label>
          <input
            ref={input}
            id={inputId}
            className="input tnum gov-days"
            inputMode="numeric"
            autoComplete="off"
            placeholder={c.hint(view.defaultHours)}
            aria-invalid={error === c.invalid ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            value={text}
            onChange={(e) => {
              setTyped(e.target.value);
              if (error) setError(null);
            }}
          />
          <span className="small muted">{c.unit}</span>
          <button type="submit" className="btn sm" aria-disabled={busy || undefined}>
            {busy ? c.saving : c.save}
          </button>
        </form>
      ) : (
        <p className="small muted">{c.member}</p>
      )}
      <p className="small gov-sentence">{hours === null ? c.off : c.on(hours)}</p>
      <p className="small muted">{c.what(view.defaultHours)}</p>
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </div>
  );
}
