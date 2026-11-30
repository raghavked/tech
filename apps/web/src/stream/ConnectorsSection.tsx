/**
 * Details → Connectors (docs/24_connectors.md): the team's tools this session's agent may use
 * right now, and the personal ones set aside while someone they are not shared with is here,
 * each with the sentence that says why. Read again whenever who is present or what is set
 * aside changes.
 */
import type { SessionState } from "@henosis/kernel";
import { useEffect, useState } from "react";
import { connectorsApi, type SessionConnectors } from "../connectors.js";
import { copy } from "../copy.js";

const c = copy.connectors.session;

export function ConnectorsSection({
  s,
  me,
  projectId,
}: {
  s: SessionState;
  me: string;
  projectId: string;
}) {
  const [view, setView] = useState<SessionConnectors | null>(null);
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  // Who is here and what the log says is set aside: when either changes, the list is read again.
  const present = Object.values(s.participants)
    .filter((p) => p.present && p.actor.kind === "human")
    .map((p) => p.actor.id)
    .sort()
    .join(",");
  const aside = (s.connectorsAside ?? []).map((a) => a.connector.id).join(",");
  const used = s.turn;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `present`, `aside`, `used` and `again` are what make the answer stale
  useEffect(() => {
    let live = true;
    connectorsApi
      .session(me, projectId, s.sessionId)
      .then((res) => {
        if (!live) return;
        setView(res);
        setFailed(false);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [me, projectId, s.sessionId, present, aside, used, again]);

  const inUse = view?.inUse ?? [];
  const set = view?.aside ?? [];
  // A session with no connector at all says nothing: most sessions have none.
  if (view && inUse.length === 0 && set.length === 0) return null;
  if (!view && !failed) return null;
  return (
    <section className="group cn-session" aria-label={c.title}>
      <h3>
        {c.title}
        <span className="sum">
          {failed && !view
            ? ""
            : [c.inUse(inUse.length), ...(set.length ? [c.aside(set.length)] : [])].join(" · ")}
        </span>
      </h3>
      {failed && !view ? (
        <p className="small muted cn-retry">
          <span role="alert">{c.loadError}</span>
          <button type="button" className="btn ghost sm" onClick={() => setAgain((n) => n + 1)}>
            {copy.connectors.retry}
          </button>
        </p>
      ) : (
        <>
          {inUse.length > 0 && (
            <ul className="chips" aria-label={c.inUseLabel}>
              {inUse.map((k) => (
                <li className="chip" key={k.id} data-status={k.status}>
                  {k.label}
                  <span className="n">{c.tools(k.tools)}</span>
                </li>
              ))}
            </ul>
          )}
          {set.length > 0 && (
            <ul className="cn-aside" aria-label={c.asideLabel}>
              {set.map((k) => (
                <li key={k.id}>
                  <b>{k.label}</b>
                  <span className="small muted">{k.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
