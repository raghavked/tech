/**
 * The workspace firewall and the guard in a session (docs/21_network_and_guard.md): the notice
 * under a step the firewall refused, with the one thing a person can do about it; the guard's
 * reason on an approval it raised; and, in Details, the hosts the session has reached.
 */
import type { SessionState } from "@henosis/kernel";
import type { Actor, GuardNote } from "@henosis/protocol";
import { useEffect, useRef, useState } from "react";
import { copy } from "../copy.js";
import { allowHref, isAllowed, networkApi, reloadNetwork, useNetwork } from "../network.js";
import { Icon, Loader } from "../ui.js";
import { useWorkspaces, workspaceOfProject } from "../workspaces.js";
import type { Block } from "./blocks.js";

const c = copy.network;

/** The 16-grid globe and shield (not in ICONS: that set is shared). */
export const GLOBE =
  "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c1.7 1.6 2.6 3.6 2.6 6S9.7 12.4 8 14c-1.7-1.6-2.6-3.6-2.6-6S6.3 3.6 8 2z";
export const SHIELD = "M8 1.75l5 1.9v4.1c0 3-1.9 5.2-5 6.5-3.1-1.3-5-3.5-5-6.5v-4.1z";

/** Refusals an admin's "allow" can lift (packages/runner/src/egress.ts `refusalAskable`). */
const ASKABLE = new Set(["not_allowed", "port"]);

/**
 * A step the firewall refused: the sentence, and what a person here can do. An admin goes to
 * the setting with the host filled in; anyone else asks the admins, who get a notification.
 * A refusal no setting lifts (an inside address, a bad scheme) says so and offers nothing.
 */
export function EgressNotice({
  b,
  s,
  me,
}: {
  b: Extract<Block, { kind: "egress" }>;
  s: SessionState;
  me: Actor;
}) {
  const workspaces = useWorkspaces(me.id);
  const workspace = workspaceOfProject(workspaces.data, s.projectId);
  const askable = ASKABLE.has(b.code) && Boolean(b.host);
  const net = useNetwork(askable && workspace ? me.id : null, workspace?.id ?? null);
  const [state, setState] = useState<"idle" | "asking" | "asked" | "nobody">("idle");
  const [error, setError] = useState<string | null>(null);
  const said = useRef<HTMLParagraphElement>(null);
  const allowedNow = askable && isAllowed(net.data, b.host);
  // The answer to a press takes the button's place: focus follows it there.
  useEffect(() => {
    if (state === "asked" || state === "nobody") said.current?.focus();
  }, [state]);
  const ask = () => {
    if (!workspace || state === "asking") return;
    setState("asking");
    setError(null);
    networkApi
      .ask(me.id, workspace.id, { host: b.host, sessionId: s.sessionId, name: me.name })
      .then((res) => setState(res.notified > 0 ? "asked" : "nobody"))
      .catch((err: unknown) => {
        setState("idle");
        setError(err instanceof Error ? err.message : String(err));
        // The host may have been allowed meanwhile: read the list again.
        reloadNetwork(me.id, workspace.id);
      });
  };
  const guard = b.code === "guard";
  return (
    <section className={`notice egress${askable ? "" : " quiet"}`} aria-label={c.notice.label}>
      <span className="kind net-kind">
        <Icon d={guard ? SHIELD : GLOBE} size={13} />
        {guard ? c.notice.guardKicker : c.notice.kicker}
      </span>
      <p className="ask">{b.reason}</p>
      {askable && workspace && (
        <div className="actions">
          {allowedNow ? (
            <p className="note" role="status">
              {c.notice.allowedNow(b.host)}
            </p>
          ) : workspace.role === "admin" ? (
            <a className="btn sm" href={allowHref(workspace.id, b.host)}>
              {c.notice.allow(b.host)}
            </a>
          ) : state === "asked" || state === "nobody" ? (
            <p className="note" role="status" tabIndex={-1} ref={said}>
              {state === "asked" ? c.notice.asked(workspace.name) : c.notice.askedNobody}
            </p>
          ) : (
            <button
              type="button"
              className="btn sm"
              aria-disabled={state === "asking" || undefined}
              onClick={ask}
            >
              {state === "asking" && <Loader kind="orbit" label={c.notice.asking} />}
              {c.notice.ask(b.host)}
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** Why the guard held a call for a person, inside the approval it raised. */
export function GuardReason({ guard }: { guard: GuardNote }) {
  return (
    <div className="guard-reason" role="note" aria-label={c.held.label}>
      <span className="kind net-kind">
        <Icon d={SHIELD} size={13} />
        {c.held.kicker[guard.by]}
      </span>
      <p>{guard.reason}</p>
      {guard.screen && (
        <p className="screen">
          <b>{c.held.screen}</b> {guard.screen}
        </p>
      )}
    </div>
  );
}

/** "a", "a and b", "a, b and c". */
function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Details: the hosts this session has reached, and what the guard knows it has read. */
export function NetworkSection({ s }: { s: SessionState }) {
  const reached = s.egress?.reached ?? [];
  const refused = s.egress?.refused ?? [];
  const priv = (s.taint?.private ?? []).map((t) => t.label);
  const web = s.taint?.untrusted ?? [];
  const sum = [
    reached.length ? c.drawer.reached(reached.length) : c.drawer.none,
    ...(refused.length ? [c.drawer.refused(refused.length)] : []),
  ].join(" · ");
  return (
    <section className="group net-reached" aria-label={c.drawer.title}>
      <h3>
        {c.drawer.title}
        <span className="sum">{sum}</span>
      </h3>
      {reached.length === 0 ? (
        <p className="muted small">{c.drawer.empty}</p>
      ) : (
        <ul className="chips" aria-label={c.drawer.reached(reached.length)}>
          {reached.map((h) => (
            <li className="chip mono" key={h}>
              {h}
            </li>
          ))}
        </ul>
      )}
      {priv.length > 0 ? (
        <p className="small muted taint">
          <Icon d={SHIELD} size={13} />
          {c.drawer.private(listOf(priv))}
        </p>
      ) : (
        web.length > 0 && (
          <p className="small muted taint">
            <Icon d={SHIELD} size={13} />
            {c.drawer.read}
          </p>
        )
      )}
    </section>
  );
}
