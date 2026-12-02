/**
 * Settings → Workspace, "Model keys": one row per provider the workspace can connect
 * (Anthropic, OpenAI, Google Gemini, and its own OpenAI-compatible endpoint). An admin
 * connects a key, checks it, replaces it, disconnects it, picks the provider's default model
 * from the provider's own list and chooses which provider is the workspace default; a member
 * reads which providers are connected and what agents run on, never which key.
 * The server is packages/server/src/providersApi.ts.
 */
import { useEffect, useId, useRef, useState } from "react";
import { api, type ProvidersView, type ProviderView, useFetch, type Workspace } from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { ICONS, Icon, Loader, toast } from "../ui.js";
import { reloadWorkspaces, shortDate } from "../workspaces.js";
import { Confirm } from "./WorkspaceSettings.js";

const c = copy.providers;
const w = copy.workspace;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const reasonOf = (e: unknown): string | null =>
  typeof (e as { reason?: unknown } | null)?.reason === "string"
    ? (e as { reason: string }).reason
    : null;

export function ModelKeys({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const fetched = useFetch(() => api.providers(identity.userId, workspace.id), workspace.id);
  const [view, setView] = useState<ProvidersView | null>(null);
  useEffect(() => {
    if (fetched.data) setView(fetched.data);
  }, [fetched.data]);
  /** What a write answered is what the card shows; the rest of the app reads the workspace again. */
  const apply = (next: ProvidersView) => {
    setView(next);
    reloadWorkspaces();
  };
  const anyRefused = view?.providers.some(
    (p) => p.connected && (p.status === "refused" || p.status === "unreadable"),
  );
  const connected = view?.providers.filter((p) => p.connected) ?? [];
  return (
    <div
      className="ws-card pv-card"
      data-state={anyRefused ? "refused" : connected.length ? "ok" : "none"}
    >
      <h3>
        <Icon d={ICONS.key} size={14} />
        {c.title}
      </h3>
      {!view && !fetched.error && <Loader kind="shimmer" label={c.loading} rows={2} />}
      {!view && fetched.error && (
        <p className="row pv-failed" role="alert">
          <span className="small danger grow">{c.failed}</span>
          <button type="button" className="btn sm" onClick={fetched.reload}>
            {c.retry}
          </button>
        </p>
      )}
      {view && (
        <>
          <p className="muted">{introOf(view, workspace.name)}</p>
          {view.canManage && !view.storage && <p className="small danger">{w.noStorage}</p>}
          {(view.canManage || connected.length > 0) && (
            <ul className="pv-list" aria-label={c.title}>
              {(view.canManage ? view.providers : connected).map((p) => (
                <ProviderRow
                  key={p.provider}
                  provider={p}
                  view={view}
                  workspace={workspace}
                  identity={identity}
                  apply={apply}
                  // Nothing connected yet: the first provider's form is already open.
                  startOpen={connected.length === 0 && p.provider === view.providers[0]?.provider}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** The sentence under the title: what the workspace's agents run on, and why. */
function introOf(view: ProvidersView, name: string): string {
  const waiting = view.providers.find((p) => p.connected && p.needsModel);
  if (view.source === "workspace") return c.runningLine(view.running.label, view.running.model);
  if (view.offline && view.providers.some((p) => p.connected)) return c.offlineLine;
  if (waiting && view.canManage) return c.needsModelLine(waiting.label);
  if (view.source === "server") return c.serverLine(view.running.model);
  return view.canManage ? c.demoLine : c.demoMember(name);
}

function ProviderRow({
  provider: p,
  view,
  workspace,
  identity,
  apply,
  startOpen,
}: {
  provider: ProviderView;
  view: ProvidersView;
  workspace: Workspace;
  identity: Identity;
  apply: (next: ProvidersView) => void;
  startOpen: boolean;
}) {
  // The form is open when the person opened it; before they chose, the first provider's is
  // open while nothing is connected, and closes by itself once something is.
  const [chose, setOpen] = useState<boolean | null>(null);
  const open = chose ?? (startOpen && !p.connected);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; field: "key" | "url" | null } | null>(null);
  const errorId = useId();
  const row = useRef<HTMLLIElement>(null);
  // After a press that swaps the controls under it, focus goes to the control that took their
  // place instead of the page. The swap may wait on a render, so the wish is kept for a moment
  // and granted by whichever render first draws the control.
  const wanted = useRef<{ selector: string; until: number } | null>(null);
  const grant = () => {
    const want = wanted.current;
    if (!want) return;
    if (Date.now() > want.until) {
      wanted.current = null;
      return;
    }
    const el = row.current?.querySelector<HTMLElement>(want.selector);
    if (!el) return;
    wanted.current = null;
    el.focus();
  };
  useEffect(grant);
  const focusIn = (selector: string) => {
    wanted.current = { selector, until: Date.now() + 4000 };
    setTimeout(grant, 0);
  };
  const act = (
    what: string,
    work: () => Promise<ProvidersView>,
    after: (ok: boolean, res: ProvidersView | null, field: "key" | "url" | null) => void,
    said?: (res: ProvidersView) => string,
  ) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    work()
      .then((res) => {
        apply(res);
        // A check that did not pass answers what the provider said beside the new state.
        if (res.error) setError({ text: res.error, field: null });
        else if (said) toast(said(res));
        after(!res.error, res, null);
      })
      .catch((err: unknown) => {
        const reason = reasonOf(err);
        const field = reason === "endpoint" || reason === "unreachable" ? "url" : "key";
        setError({ text: messageOf(err), field: what === "connect" ? field : null });
        after(false, null, field);
      })
      .finally(() => setBusy(null));
  };
  const manage = view.canManage && view.storage;
  const showForm = manage && open;
  // A key this server kept without asking the provider (its provider calls are switched off):
  // "ok" there means stored, so the row does not call it working.
  const unchecked = p.connected && p.status === "ok" && view.offline;
  const state = !p.connected
    ? "none"
    : p.status !== "ok"
      ? p.status
      : p.needsModel
        ? "needs-model"
        : unchecked
          ? "unchecked"
          : "ok";
  const onlyOne = view.providers.filter((x) => x.connected).length <= 1;
  return (
    <li className="pv-row" data-provider={p.provider} data-state={state} ref={row}>
      <div className="pv-head">
        <span className="pv-name">
          <span className="serif">{p.label}</span>
        </span>
        <span className="pv-pills">
          {p.connected && p.isDefault && (
            <span className="pill" title={c.isDefaultHint}>
              {c.isDefault}
            </span>
          )}
          {p.connected ? (
            <span
              className={`pill status ${
                state === "ok"
                  ? "running"
                  : state === "refused" || state === "unreadable"
                    ? "blocked"
                    : "paused"
              }`}
            >
              {state === "refused"
                ? c.refused(p.label)
                : state === "unreadable"
                  ? w.unreadable
                  : state === "unchecked"
                    ? w.unchecked
                    : state === "needs-model"
                      ? view.canManage
                        ? c.needsModel
                        : c.noModel
                      : w.working}
            </span>
          ) : (
            !showForm && <span className="small muted">{c.notConnected}</span>
          )}
          {!p.connected && manage && !open && (
            <button
              type="button"
              className="btn sm"
              data-pv="connect"
              aria-label={c.connectLabel(p.label)}
              onClick={() => {
                setOpen(true);
                setError(null);
                focusIn(".pv-form input");
              }}
            >
              {c.connectOne}
            </button>
          )}
        </span>
      </div>
      {p.provider === "custom" && p.connected && p.baseUrl && (
        <p className="small muted mono pv-url">{c.customAt(p.baseUrl)}</p>
      )}
      {p.provider === "custom" && !p.connected && view.canManage && (
        <p className="small muted">{c.customIntro}</p>
      )}
      {p.connected && (
        <p className="ws-key">
          <span className="mono">{p.last4 ? w.connected(p.last4) : w.connectedPlain}</span>
          {(p.addedByName ?? p.addedBy) && (
            <span className="small muted">
              {w.connectedBy(p.addedByName ?? p.addedBy ?? "", shortDate(p.addedAt))}
            </span>
          )}
        </p>
      )}
      {state === "refused" && <p className="small danger">{c.refusedLine(p.label)}</p>}
      {state === "unreadable" && <p className="small danger">{c.unreadableLine}</p>}
      {state === "needs-model" && view.canManage && (
        <p className="small muted">{c.needsModelLine(p.label)}</p>
      )}
      {showForm && (
        <KeyForm
          provider={p}
          view={view}
          busy={busy === "connect"}
          error={error}
          errorId={errorId}
          onEdit={() => setError(null)}
          // The first provider's form, open before anything is connected, has nothing to go back to.
          onCancel={
            p.connected || !startOpen
              ? () => {
                  setOpen(false);
                  setError(null);
                  focusIn(p.connected ? "[data-pv='replace']" : "[data-pv='connect']");
                }
              : undefined
          }
          onSubmit={(body) =>
            act(
              "connect",
              () => api.putProvider(identity.userId, workspace.id, p.provider, body),
              (ok, res, field) => {
                if (!ok) return focusIn(field === "url" ? "[data-pv='url']" : "[data-pv='key']");
                setOpen(false);
                const now = res?.providers.find((x) => x.provider === p.provider);
                focusIn(now?.needsModel ? "[data-pv='model']" : "[data-pv='check']");
              },
            )
          }
        />
      )}
      {p.connected && manage && !open && (
        <>
          {state !== "unreadable" && (
            <ModelPick
              provider={p}
              view={view}
              workspace={workspace}
              identity={identity}
              apply={apply}
              onError={(text) => setError(text ? { text, field: null } : null)}
              onReady={grant}
            />
          )}
          {asking ? (
            <Confirm
              className="ws-ask"
              label={c.disconnectLabel(p.label)}
              ask={c.disconnectAsk(p.label, onlyOne)}
              yes={w.disconnectYes}
              no={w.keep}
              busy={busy !== null}
              onNo={() => {
                setAsking(false);
                focusIn("[data-pv='disconnect']");
              }}
              onYes={() =>
                act(
                  "disconnect",
                  () => api.removeProvider(identity.userId, workspace.id, p.provider),
                  (ok) => {
                    setAsking(false);
                    focusIn(ok ? "[data-pv='connect']" : "[data-pv='disconnect']");
                  },
                )
              }
            />
          ) : (
            <p className="row ws-actions">
              {state !== "unreadable" && (
                <button
                  type="button"
                  className="btn sm"
                  data-pv="check"
                  aria-label={c.checkLabel(p.label)}
                  aria-disabled={busy !== null || undefined}
                  onClick={() =>
                    act(
                      "check",
                      () => api.checkProvider(identity.userId, workspace.id, p.provider),
                      () => undefined,
                      // Nothing was asked of the provider where its calls are switched off.
                      (res) => (res.offline ? w.checkedOffline : w.checked),
                    )
                  }
                >
                  {busy === "check" ? <Loader kind="orbit" name={c.connecting(p.label)} /> : null}
                  {w.check}
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                data-pv="replace"
                aria-label={c.replaceLabel(p.label)}
                onClick={() => {
                  setOpen(true);
                  setError(null);
                  focusIn(p.provider === "custom" ? "[data-pv='url']" : "[data-pv='key']");
                }}
              >
                {w.replace}
              </button>
              {!p.isDefault && (
                <button
                  type="button"
                  className="btn sm"
                  data-pv="default"
                  aria-label={c.makeDefaultLabel(p.label)}
                  aria-disabled={busy !== null || undefined}
                  onClick={() =>
                    act(
                      "default",
                      () => api.setDefaultProvider(identity.userId, workspace.id, p.provider),
                      () => focusIn("[data-pv='check']"),
                      () => c.madeDefault(p.label),
                    )
                  }
                >
                  {c.makeDefault}
                </button>
              )}
              <button
                type="button"
                className="btn ghost sm"
                data-pv="disconnect"
                aria-label={c.disconnectLabel(p.label)}
                onClick={() => setAsking(true)}
              >
                {w.disconnect}
              </button>
            </p>
          )}
        </>
      )}
      {p.connected && !view.canManage && p.model && (
        <p className="small muted">{w.runsOn(p.model)}</p>
      )}
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error.text}
        </p>
      )}
    </li>
  );
}

function KeyForm({
  provider: p,
  view,
  busy,
  error,
  errorId,
  onSubmit,
  onEdit,
  onCancel,
}: {
  provider: ProviderView;
  view: ProvidersView;
  busy: boolean;
  /** The row's error while it is about a field of this form. */
  error: { text: string; field: "key" | "url" | null } | null;
  errorId: string;
  onSubmit: (body: { key?: string; baseUrl?: string; name?: string }) => void;
  onEdit: () => void;
  onCancel?: (() => void) | undefined;
}) {
  const custom = p.provider === "custom";
  const [key, setKey] = useState("");
  const [url, setUrl] = useState(p.baseUrl ?? "");
  // A custom endpoint's name is the row's label once its workspace gave it one.
  const [name, setName] = useState(custom && p.connected ? p.label : "");
  const id = useId();
  const keyInput = useRef<HTMLInputElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  // A connected custom endpoint can be moved or renamed with the key it has.
  const keyOptional = custom && p.connected;
  const ready = (keyOptional || key.trim() !== "") && (!custom || url.trim() !== "");
  const label = custom ? name.trim() || p.label : p.label;
  return (
    <form
      className="ws-keyform pv-form"
      noValidate
      // Escape puts the form away where there is something to go back to.
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !onCancel) return;
        e.preventDefault();
        onCancel();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        if (custom && !url.trim()) return urlInput.current?.focus();
        if (!keyOptional && !key.trim()) return keyInput.current?.focus();
        onSubmit({
          ...(key.trim() ? { key: key.trim() } : {}),
          ...(custom ? { baseUrl: url.trim(), name: name.trim() } : {}),
        });
      }}
    >
      {custom && (
        <div className="pv-fields">
          <label className="field" htmlFor={`${id}-name`}>
            <span>{c.customName}</span>
            <input
              id={`${id}-name`}
              className="input"
              autoComplete="off"
              maxLength={40}
              placeholder={c.customNameHint}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="field" htmlFor={`${id}-url`}>
            <span>{c.customUrl}</span>
            <input
              ref={urlInput}
              id={`${id}-url`}
              className="input mono"
              data-pv="url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              required
              placeholder={c.customUrlHint}
              aria-invalid={error?.field === "url" ? true : undefined}
              aria-describedby={error?.field === "url" ? errorId : `${id}-urlhint`}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (error) onEdit();
              }}
            />
          </label>
          <p className="small muted pv-wide" id={`${id}-urlhint`}>
            {view.privateEndpoints ? c.customPrivate : c.customPublic}
          </p>
        </div>
      )}
      <label className="field" htmlFor={`${id}-key`}>
        <span>{c.keyLabel(custom ? c.label("custom") : p.label)}</span>
        <input
          ref={keyInput}
          id={`${id}-key`}
          className="input mono"
          data-pv="key"
          type="password"
          autoComplete="off"
          spellCheck={false}
          required={!keyOptional}
          placeholder={keyOptional ? c.keyKeep : c.keyHint(p.provider)}
          aria-invalid={error?.field === "key" ? true : undefined}
          aria-describedby={error?.field === "key" ? errorId : undefined}
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            if (error) onEdit();
          }}
        />
      </label>
      <p className="small muted">{custom ? c.keyPromiseCustom : c.keyPromise(p.label)}</p>
      {!custom && c.keyWhere(p.provider) && (
        <p className="small muted">
          {c.keyWhereLead(p.label)}{" "}
          <a href={c.keyWhere(p.provider)?.href} target="_blank" rel="noreferrer">
            {c.keyWhere(p.provider)?.text}
          </a>
          . {c.keyWhereTail}
        </p>
      )}
      <div className="row">
        <button type="submit" className="btn primary" aria-disabled={busy || !ready || undefined}>
          {busy ? (
            <>
              <Loader kind="orbit" name={c.connecting(label)} />
              {c.connecting(label)}
            </>
          ) : (
            w.connect
          )}
        </button>
        {onCancel && (
          <button type="button" className="btn ghost" onClick={onCancel}>
            {w.cancel}
          </button>
        )}
      </div>
    </form>
  );
}

/**
 * A provider's default model, picked from the provider's own list. Where the provider lists
 * nothing here (its calls are switched off, or it could not be reached) the id is typed.
 */
function ModelPick({
  provider: p,
  view,
  workspace,
  identity,
  apply,
  onError,
  onReady,
}: {
  provider: ProviderView;
  view: ProvidersView;
  workspace: Workspace;
  identity: Identity;
  apply: (next: ProvidersView) => void;
  onError: (message: string | null) => void;
  /** The picker is drawn (its list arrived): the row may give it the focus it was keeping. */
  onReady: () => void;
}) {
  const models = useFetch(
    () => api.providerModels(identity.userId, workspace.id, p.provider),
    `${workspace.id}:${p.provider}:${p.addedAt}:${p.baseUrl ?? ""}`,
  );
  const [saving, setSaving] = useState(false);
  const [typed, setTyped] = useState(p.model);
  const id = useId();
  const settled = Boolean(models.data || models.error);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `onReady` is the row's own, read as it is when the list settles
  useEffect(() => {
    if (settled) onReady();
  }, [settled]);
  const list = models.data?.models ?? [];
  // The model in use stays in the list even when the provider no longer names it.
  const options =
    p.model && !list.some((x) => x.id === p.model)
      ? [{ id: p.model, name: p.model }, ...list]
      : list;
  const save = (model: string) => {
    if (saving) return;
    setSaving(true);
    onError(null);
    api
      .putProvider(identity.userId, workspace.id, p.provider, { model })
      .then((next) => {
        apply(next);
        if (model) toast(c.modelSaved(model));
      })
      .catch((err: unknown) => onError(messageOf(err)))
      .finally(() => setSaving(false));
  };
  const detail = c.modelDetail(p.label);
  // Anthropic always has a default of its own to offer; the others have what they list.
  const pickable = p.defaultModel !== null || list.length > 0;
  if (!settled) return <Loader kind="shimmer" label={c.loading} rows={1} className="pv-model" />;
  if (pickable)
    return (
      <div className="pv-model pv-modelrow">
        <span className="pv-modelword">
          <span className="t">{c.modelRow}</span>
          <span className="small muted">{detail}</span>
        </span>
        <select
          className="select sm"
          data-pv="model"
          aria-label={c.modelLabel(p.label)}
          aria-busy={saving || undefined}
          value={p.model}
          onChange={(e) => save(e.target.value)}
        >
          {p.defaultModel !== null ? (
            <option value="">{c.modelProviderDefault(p.label, p.defaultModel)}</option>
          ) : (
            !p.model && <option value="">{c.modelPick}</option>
          )}
          {options.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name === x.id ? x.id : `${x.name} (${x.id})`}
            </option>
          ))}
        </select>
      </div>
    );
  return (
    <form
      className="pv-typed pv-model"
      onSubmit={(e) => {
        e.preventDefault();
        if (typed.trim() && typed.trim() !== p.model) save(typed.trim());
      }}
    >
      <label className="field" htmlFor={id}>
        <span>{c.modelTyped}</span>
        <input
          id={id}
          className="input mono"
          data-pv="model"
          autoComplete="off"
          spellCheck={false}
          maxLength={120}
          aria-describedby={`${id}-hint`}
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            onError(null);
          }}
        />
      </label>
      <button
        type="submit"
        className="btn sm"
        aria-disabled={saving || !typed.trim() || typed.trim() === p.model || undefined}
      >
        {c.modelSave}
      </button>
      <p className="small muted pv-wide" id={`${id}-hint`}>
        {view.offline ? c.modelTypedOffline(p.label) : c.modelTypedHint(p.label)}
      </p>
    </form>
  );
}
