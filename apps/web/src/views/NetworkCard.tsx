/**
 * Settings → Workspace → Network (docs/21_network_and_guard.md): what the workspace's agents
 * can reach on the web. The allowed hosts (add with one sentence per mistake, remove), the
 * mode, the guard, and for an admin the last refused attempts and who asked for which host,
 * with Allow beside each. A member reads the list and changes nothing. A link from a
 * notification (`#/settings?workspace=…&allow=…`) opens the card with the host filled in.
 */
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { Workspace } from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { ago } from "../inbox.js";
import {
  allowFromHash,
  type EgressMode,
  type GuardMode,
  type NetworkView,
  networkApi,
  reloadNetwork,
  setNetwork,
  useHash,
  useNetwork,
} from "../network.js";
import { replaceRoute } from "../router.js";
import { GLOBE, SHIELD } from "../stream/Egress.js";
import { Icon, Loader, toast } from "../ui.js";
import { ProviderCodeRow } from "./ProviderCodeRow.js";

const c = copy.network;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** "6 min ago" from an ISO time; empty when it does not read as one. */
function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : ago(at);
}

export function NetworkCard({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const me = identity.userId;
  const org = workspace.id;
  const net = useNetwork(me, org, true);
  const view = net.data;
  const card = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [host, setHost] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const errorId = useId();
  const inputId = useId();
  const admin = view?.canManage === true;

  // A link from a notification: the host is filled in, the field has focus, the card is in view.
  const hash = useHash();
  const prefilled = useRef<string | null>(null);
  useEffect(() => {
    if (!admin || prefilled.current === hash) return;
    const asked = allowFromHash(hash);
    if (!asked || (asked.workspace && asked.workspace !== org)) return;
    // Each link fills the field once; what the person types after that is theirs.
    prefilled.current = hash;
    setHost(asked.host);
    setError(null);
    card.current?.scrollIntoView({ block: "center" });
    input.current?.focus();
  }, [admin, org, hash]);

  // The card is read again when the page comes back into view: a refusal may have landed.
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "visible") reloadNetwork(me, org);
    };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [me, org]);

  /** One change at a time; the answer is the card's new state, a refusal its error line. */
  const act = (
    what: string,
    work: () => Promise<{ network: NetworkView }>,
    done?: (v: NetworkView) => void,
    focus?: () => void,
  ) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    work()
      .then((res) => {
        setNetwork(me, org, res.network);
        done?.(res.network);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        setBusy(null);
        setTimeout(() => focus?.(), 0);
      });
  };
  const focusInput = () => input.current?.focus();
  const focusIn = (selector: string) =>
    (card.current?.querySelector<HTMLElement>(selector) ?? input.current)?.focus();

  const allow = (raw: string, from: "form" | "row") => {
    const entry = raw.trim();
    if (!entry) {
      setError(c.addEmpty);
      focusInput();
      return;
    }
    act(
      `allow:${entry}`,
      () => networkApi.allow(me, org, entry),
      () => {
        toast(c.allowed(entry));
        if (from === "form") setHost("");
        // The link that filled the field in has done its work.
        if (allowFromHash(location.hash)) replaceRoute("#/settings");
      },
      focusInput,
    );
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    allow(host, "form");
  };
  const setMode = (mode: EgressMode) => {
    setOpening(false);
    act(
      "mode",
      () => networkApi.set(me, org, { mode }),
      () => toast(c.saved[mode]),
      () => focusIn(`[data-net-mode='${mode}']`),
    );
  };
  const setGuard = (guard: GuardMode) =>
    act(
      "guard",
      () => networkApi.set(me, org, { guard }),
      () => toast(c.guardSaved[guard]),
      () => focusIn(`[data-net-guard='${guard}']`),
    );

  if (!view)
    return (
      <div className="ws-card net-card" ref={card} id={`network-${org}`}>
        <h3>
          <Icon d={GLOBE} size={14} />
          {c.title}
        </h3>
        {net.error ? (
          <p className="row net-retry">
            <span className="small danger" role="alert">
              {c.loadError}
            </span>
            <button type="button" className="btn sm" onClick={() => reloadNetwork(me, org)}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small net-loading">
            <Loader kind="orbit" label={c.reading} />
            {c.reading}
          </p>
        )}
      </div>
    );

  const { egress, guard } = view;
  const waiting = [
    ...view.requests.map((r) => ({ kind: "request" as const, id: r.id, host: r.host, r })),
    ...view.refused
      // A host somebody asked for is listed once, as the request.
      .filter((r) => !(r.askable && view.requests.some((q) => q.host === r.host)))
      .map((r) => ({ kind: "refused" as const, id: r.id, host: r.host, r })),
  ];
  return (
    <div className="ws-card net-card" ref={card} id={`network-${org}`} data-mode={egress.mode}>
      <h3>
        <Icon d={GLOBE} size={14} />
        {c.title}
        <span className={`pill status ${egress.mode === "open" ? "paused" : "running"}`}>
          {c.pill[egress.mode]}
        </span>
      </h3>
      <p className="muted">{c.intro(view.strict)}</p>

      <div className="net-row">
        <span className="net-label" id={`${inputId}-mode`}>
          {c.modeLabel}
        </span>
        {admin ? (
          <fieldset className="seg" aria-labelledby={`${inputId}-mode`}>
            {(["allowlist", "open"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                data-net-mode={mode}
                className={egress.mode === mode ? "on" : ""}
                aria-pressed={egress.mode === mode}
                aria-disabled={busy !== null || undefined}
                onClick={() => {
                  if (busy || egress.mode === mode) return;
                  // Opening the network is asked once more; closing it is not.
                  if (mode === "open") setOpening(true);
                  else setMode(mode);
                }}
              >
                {c.mode[mode]}
              </button>
            ))}
          </fieldset>
        ) : (
          <span className="net-value">{c.mode[egress.mode]}</span>
        )}
        <p className="small muted net-wide">{c.modeLine[egress.mode]}</p>
      </div>
      {opening && (
        <OpenAsk
          busy={busy !== null}
          onYes={() => setMode("open")}
          onNo={() => {
            setOpening(false);
            setTimeout(() => focusIn("[data-net-mode='open']"), 0);
          }}
        />
      )}

      <h4 id={`${inputId}-hosts`}>{c.hostsTitle}</h4>
      {egress.hosts.length === 0 ? (
        <p className="muted small net-empty">
          {egress.mode === "open" ? c.hostsEmptyOpen : c.hostsEmpty}
        </p>
      ) : (
        <ul className="net-hosts" aria-labelledby={`${inputId}-hosts`}>
          {egress.hosts.map((h) => (
            <li key={h}>
              <span className="mono">{h}</span>
              {admin && (
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={c.removeLabel(h)}
                  aria-disabled={busy !== null || undefined}
                  onClick={() =>
                    act(
                      `remove:${h}`,
                      () => networkApi.remove(me, org, h),
                      () => toast(c.removed(h)),
                      focusInput,
                    )
                  }
                >
                  {c.remove}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {admin ? (
        <form className="net-add" noValidate onSubmit={submit}>
          <label className="field" htmlFor={inputId}>
            <span>{c.addLabel}</span>
            <input
              ref={input}
              id={inputId}
              className="input mono"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              inputMode="url"
              placeholder={c.addHint}
              maxLength={260}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              value={host}
              onChange={(e) => {
                setHost(e.target.value);
                if (error) setError(null);
              }}
            />
          </label>
          <button
            type="submit"
            className="btn primary"
            aria-disabled={busy !== null || !host.trim() || undefined}
          >
            {busy?.startsWith("allow:") ? (
              <>
                <Loader kind="orbit" label={c.adding} />
                {c.adding}
              </>
            ) : (
              c.add
            )}
          </button>
        </form>
      ) : (
        <p className="small muted">{c.memberLine}</p>
      )}
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
      <p className="small muted">{c.forms}</p>
      <p className="small muted">{c.never(view.strict)}</p>
      {admin && view.inherited && !view.strict && <p className="small muted">{c.inherited}</p>}

      <div className="net-row">
        <span className="net-label" id={`${inputId}-guard`}>
          <Icon d={SHIELD} size={13} />
          {c.guardLabel}
        </span>
        {admin ? (
          <fieldset className="seg" aria-labelledby={`${inputId}-guard`}>
            {(["rules", "model"] as const).map((g) => (
              <button
                key={g}
                type="button"
                data-net-guard={g}
                className={guard === g ? "on" : ""}
                aria-pressed={guard === g}
                aria-disabled={busy !== null || undefined}
                onClick={() => {
                  if (!busy && guard !== g) setGuard(g);
                }}
              >
                {c.guard[g]}
              </button>
            ))}
          </fieldset>
        ) : (
          <span className="net-value">{c.guard[guard]}</span>
        )}
        <p className="small muted net-wide">{c.guardLine[guard]}</p>
        {guard === "model" && !view.screenAvailable && (
          <p className="small net-wide net-warn">{c.screenMissing}</p>
        )}
      </div>

      <ProviderCodeRow
        view={view}
        admin={admin}
        busy={busy !== null}
        labelId={`${inputId}-code`}
        onSet={(on) =>
          act(
            "code",
            () => networkApi.set(me, org, { providerCode: on }),
            () => toast(copy.gaps.code.saved[on ? "on" : "off"]),
            () => focusIn(`[data-net-code='${on ? "on" : "off"}']`),
          )
        }
      />

      {admin && (
        <>
          <h4 id={`${inputId}-refused`}>{c.refusedTitle}</h4>
          {waiting.length === 0 ? (
            <p className="muted small net-empty">{c.refusedEmpty}</p>
          ) : (
            <ul className="net-refused" aria-labelledby={`${inputId}-refused`}>
              {waiting.map((w) => {
                const askable = w.kind === "request" || w.r.askable;
                const detail =
                  w.kind === "request"
                    ? [c.askedBy(w.r.byName), when(w.r.at)]
                    : [
                        c.refusedBy(w.r.whoName ?? w.r.who),
                        w.r.sessionTitle,
                        when(w.r.at),
                        ...(w.r.count > 1 ? [c.times(w.r.count)] : []),
                      ];
                return (
                  <li key={`${w.kind}:${w.id}`} data-askable={askable}>
                    <span className="what">
                      <span className="mono">{w.host}</span>
                      {!askable && <span className="pill">{c.neverReachable}</span>}
                      <span className="s">{detail.filter(Boolean).join(" · ")}</span>
                      {w.kind === "refused" && !askable && <span className="s">{w.r.reason}</span>}
                    </span>
                    <span className="row">
                      {askable && (
                        <button
                          type="button"
                          className="btn sm"
                          aria-label={c.allowLabel(w.host)}
                          aria-disabled={busy !== null || undefined}
                          onClick={() => allow(w.host, "row")}
                        >
                          {c.allow}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn ghost sm"
                        aria-label={c.dismissLabel(w.host)}
                        aria-disabled={busy !== null || undefined}
                        onClick={() =>
                          act(
                            `dismiss:${w.id}`,
                            () => networkApi.dismiss(me, org, w.id),
                            undefined,
                            focusInput,
                          )
                        }
                      >
                        {c.dismiss}
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** "Let agents reach any public host?": asked in the card, safe choice first in focus, Escape takes it. */
function OpenAsk({ busy, onYes, onNo }: { busy: boolean; onYes: () => void; onNo: () => void }) {
  const safe = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    safe.current?.focus();
  }, []);
  return (
    <div
      className="net-ask"
      role="alertdialog"
      aria-label={c.openAsk}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onNo();
      }}
    >
      <p>
        <b>{c.openAsk}</b> {c.openAskLine}
      </p>
      <span className="row">
        <button
          type="button"
          className="btn danger-solid sm"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onYes();
          }}
        >
          {c.openYes}
        </button>
        <button ref={safe} type="button" className="btn ghost sm" onClick={onNo}>
          {c.cancel}
        </button>
      </span>
    </div>
  );
}
