/**
 * Connectors in Settings (docs/24_connectors.md). Two cards over one list:
 *
 * - Settings → Workspace → Connectors (`ConnectorsCard`): the team's tools every member's
 *   agent may act in. An admin adds one with an address and, when the server asks for one, a
 *   token; checks it; sees its tools and switches any off; removes it. A member reads.
 * - Settings → Your connectors (`YourConnectors`): a person's own access (their inbox, their
 *   calendar), added for themselves and shared with named people of the workspace.
 *
 * A token is typed once and never shown again: the card says its last four characters.
 */
import { type FormEvent, useId, useRef, useState } from "react";
import type { Workspace } from "../api.js";
import {
  type ConnectorScope,
  type ConnectorsListing,
  type ConnectorView,
  connectorsApi,
  connectorsOf,
  othersPersonal,
  reloadConnectors,
  setConnectors,
  useConnectors,
} from "../connectors.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { ICONS, Icon, Loader, toast } from "../ui.js";
import { useWorkspaces } from "../workspaces.js";
import { Confirm } from "./WorkspaceSettings.js";

const c = copy.connectors;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Settings → Workspace → Connectors. */
export function ConnectorsCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  return <Card workspace={workspace} identity={identity} scope="workspace" />;
}

/** Settings → Your connectors: one card per workspace the person is in. */
export function YourConnectors({ identity }: { identity: Identity }) {
  const ws = useWorkspaces(identity.userId);
  const list = ws.data?.workspaces ?? [];
  if (!list.length) return null;
  return (
    <section className="group workspace cn-yours">
      <h2>{c.yours.section}</h2>
      {list.map((w) => (
        <Card
          key={w.id}
          workspace={w}
          identity={identity}
          scope="personal"
          many={list.length > 1}
        />
      ))}
    </section>
  );
}

function Card({
  workspace,
  identity,
  scope,
  many = false,
}: {
  workspace: Workspace;
  identity: Identity;
  scope: ConnectorScope;
  many?: boolean;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const read = useConnectors(me, org);
  const listing = read.data;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const errorId = useId();
  const words = scope === "workspace" ? c.workspace : c.yours;
  const id = `${scope === "workspace" ? "connectors" : "your-connectors"}-${org}`;
  const title = (
    <h3>
      <Icon d={ICONS.tool} size={14} />
      {scope === "personal" && many ? c.yours.titleIn(workspace.name) : words.title}
    </h3>
  );

  /** One change at a time; the answer is the card's new state, a refusal its error line. */
  const act = <T extends ConnectorsListing>(
    what: string,
    work: () => Promise<T>,
    done?: (res: T) => void,
    focus?: string,
  ) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    work()
      .then((res) => {
        setConnectors(me, org, res);
        done?.(res);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        setBusy(null);
        if (focus) setTimeout(() => card.current?.querySelector<HTMLElement>(focus)?.focus(), 0);
      });
  };

  if (!listing)
    return (
      <div className="ws-card cn-card" id={id} ref={card}>
        {title}
        {read.error ? (
          <p className="row cn-retry">
            <span className="small danger" role="alert">
              {c.loadError}
            </span>
            <button type="button" className="btn sm" onClick={() => reloadConnectors(me, org)}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small cn-loading">
            <Loader kind="orbit" label={c.reading} />
            {c.reading}
          </p>
        )}
      </div>
    );

  const mine = connectorsOf(listing, scope, me);
  const others = scope === "workspace" ? othersPersonal(listing, me) : [];
  const canAdd = scope === "personal" || listing.canManage;
  return (
    <div className="ws-card cn-card" id={id} ref={card}>
      {title}
      <p className="muted">{words.intro}</p>
      {mine.length === 0 ? (
        <p className="muted small cn-empty">{words.empty}</p>
      ) : (
        <ul className="cn-list" aria-label={words.title}>
          {mine.map((k) => (
            <Row
              key={k.id}
              k={k}
              listing={listing}
              busy={busy}
              onCheck={() =>
                act(
                  `check:${k.id}`,
                  () => connectorsApi.check(me, org, k.id),
                  (res) => toast(c.checked(res.connector.name, res.connector.status)),
                  `[data-cn-check='${k.id}']`,
                )
              }
              onTool={(name, on) =>
                act(
                  `tool:${k.id}:${name}`,
                  () => connectorsApi.change(me, org, k.id, { tools: { [name]: on } }),
                  undefined,
                  `[data-cn-tool='${k.id}:${name}']`,
                )
              }
              onShare={(people, who) =>
                act(
                  `share:${k.id}`,
                  () => connectorsApi.change(me, org, k.id, { sharedWith: people }),
                  undefined,
                  `[data-cn-share='${k.id}:${who}']`,
                )
              }
              onRemove={() =>
                act(
                  `remove:${k.id}`,
                  () => connectorsApi.remove(me, org, k.id),
                  () => toast(c.removed(k.name)),
                  "[data-cn-name]",
                )
              }
            />
          ))}
        </ul>
      )}
      {canAdd ? (
        <AddForm
          scope={scope}
          configured={listing.configured}
          strict={listing.strict}
          admin={listing.canManage}
          busy={busy !== null}
          adding={busy === "add"}
          errorId={error ? errorId : undefined}
          onAdd={(input, reset) =>
            act(
              "add",
              () => connectorsApi.add(me, org, { ...input, scope, by: identity.name }),
              (res) => {
                reset();
                toast(
                  res.allowed
                    ? c.addedAllowed(res.connector.name, res.allowed)
                    : c.added(res.connector.name),
                );
              },
              "[data-cn-name]",
            )
          }
        />
      ) : (
        <p className="small muted">{c.workspace.memberLine}</p>
      )}
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
      {others.length > 0 && (
        <>
          <h4>{c.workspace.othersTitle}</h4>
          <p className="small muted">{c.workspace.othersLine}</p>
          <ul className="cn-list cn-others" aria-label={c.workspace.othersTitle}>
            {others.map((k) => (
              <li key={k.id} className="cn-item">
                <div className="cn-head">
                  <span className="cn-what">
                    <span className="cn-name">{k.label}</span>
                    <span className="s mono">{k.host}</span>
                  </span>
                  <RemoveButton
                    name={k.label}
                    busy={busy !== null}
                    onRemove={() =>
                      act(
                        `remove:${k.id}`,
                        () => connectorsApi.remove(me, org, k.id),
                        () => toast(c.removed(k.label)),
                      )
                    }
                  />
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function Row({
  k,
  listing,
  busy,
  onCheck,
  onTool,
  onShare,
  onRemove,
}: {
  k: ConnectorView;
  listing: ConnectorsListing;
  busy: string | null;
  onCheck: () => void;
  onTool: (name: string, on: boolean) => void;
  /** The people it is shared with from now on, and whose box was changed (focus returns to it). */
  onShare: (people: string[], who: string) => void;
  onRemove: () => void;
}) {
  const on = k.tools.filter((t) => t.on).length;
  const facts = [
    k.host,
    k.auth ? c.token(k.auth.last4) : c.noToken,
    k.scope === "personal" && !k.mine
      ? c.sharedBy(k.ownerName ?? k.owner ?? "")
      : c.addedBy(k.addedByName),
  ];
  const shared = new Set(k.sharedWith.map((p) => p.id));
  return (
    <li className="cn-item" data-status={k.status}>
      <div className="cn-head">
        <span className="cn-what">
          <span className="cn-name">{k.name}</span>
          <span className={`pill status ${STATUS_TONE[k.status]}`}>{c.status[k.status]}</span>
          <span className="s">
            <span className="mono">{facts[0]}</span> · {facts.slice(1).join(" · ")}
          </span>
        </span>
        {k.canManage && (
          <span className="row cn-actions">
            <button
              type="button"
              className="btn sm"
              data-cn-check={k.id}
              aria-label={c.checkLabel(k.name)}
              aria-disabled={busy !== null || undefined}
              onClick={() => {
                if (!busy) onCheck();
              }}
            >
              {busy === `check:${k.id}` ? (
                <>
                  <Loader kind="orbit" label={c.checking} />
                  {c.checking}
                </>
              ) : (
                c.check
              )}
            </button>
            <RemoveButton name={k.name} busy={busy !== null} onRemove={onRemove} />
          </span>
        )}
      </div>
      {k.statusNote && (
        <p className="small cn-note" data-status={k.status}>
          {k.statusNote}
        </p>
      )}
      {k.tools.length === 0 ? (
        <p className="small muted">{k.status === "ok" ? c.noTools : c.toolsUnknown}</p>
      ) : (
        <details className="cn-tools">
          <summary>{c.toolsSummary(on, k.tools.length)}</summary>
          <ul aria-label={c.toolsOf(k.name)}>
            {k.tools.map((t) => (
              <li key={t.name}>
                <span className="cn-tool">
                  <span className="mono">{t.callName}</span>
                  <span className={`pill ${t.readOnly ? "" : "cn-writes"}`}>
                    {t.readOnly ? c.reads : c.writes}
                  </span>
                  {t.description && <span className="s">{t.description}</span>}
                </span>
                {k.canManage ? (
                  <input
                    type="checkbox"
                    className="switch"
                    data-cn-tool={`${k.id}:${t.name}`}
                    aria-label={c.toolSwitch(t.callName)}
                    checked={t.on}
                    disabled={busy !== null}
                    onChange={(e) => onTool(t.name, e.target.checked)}
                  />
                ) : (
                  <span className="small muted">{t.on ? c.toolOn : c.toolOff}</span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {k.scope === "personal" && k.mine && (
        <fieldset className="cn-share">
          <legend>{c.yours.shareTitle}</legend>
          {listing.people.length === 0 ? (
            <p className="small muted">{c.yours.shareNobody}</p>
          ) : (
            <ul>
              {listing.people.map((p) => (
                <li key={p.id}>
                  <label>
                    <input
                      type="checkbox"
                      data-cn-share={`${k.id}:${p.id}`}
                      checked={shared.has(p.id)}
                      disabled={busy !== null}
                      onChange={(e) => {
                        const next = new Set(shared);
                        if (e.target.checked) next.add(p.id);
                        else next.delete(p.id);
                        onShare([...next], p.id);
                      }}
                    />
                    {p.name}
                  </label>
                </li>
              ))}
            </ul>
          )}
          <p className="small muted">{c.yours.shareLine}</p>
        </fieldset>
      )}
    </li>
  );
}

const STATUS_TONE: Record<ConnectorView["status"], string> = {
  ok: "running",
  failing: "blocked",
  refused: "awaiting",
  unchecked: "",
};

/** Remove, asked once more in the row: the safe answer has focus and Escape takes it. */
function RemoveButton({
  name,
  busy,
  onRemove,
}: {
  name: string;
  busy: boolean;
  onRemove: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (asking)
    return (
      <Confirm
        label={c.removeAsk(name)}
        ask={c.removeAsk(name)}
        yes={c.remove}
        no={c.cancel}
        busy={busy}
        onYes={() => {
          setAsking(false);
          onRemove();
        }}
        onNo={() => {
          setAsking(false);
          setTimeout(() => button.current?.focus(), 0);
        }}
      />
    );
  return (
    <button
      ref={button}
      type="button"
      className="btn ghost sm"
      aria-label={c.removeLabel(name)}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) setAsking(true);
      }}
    >
      {c.remove}
    </button>
  );
}

function AddForm({
  scope,
  configured,
  strict,
  admin,
  busy,
  adding,
  errorId,
  onAdd,
}: {
  scope: ConnectorScope;
  configured: boolean;
  strict: boolean;
  admin: boolean;
  busy: boolean;
  adding: boolean;
  errorId: string | undefined;
  onAdd: (input: { name: string; url: string; token?: string }, reset: () => void) => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [missing, setMissing] = useState<string | null>(null);
  const ids = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) {
      setMissing(c.add.nameMissing);
      nameInput.current?.focus();
      return;
    }
    if (!url.trim()) {
      setMissing(c.add.urlMissing);
      urlInput.current?.focus();
      return;
    }
    setMissing(null);
    onAdd(
      { name: name.trim(), url: url.trim(), ...(token.trim() ? { token: token.trim() } : {}) },
      () => {
        setName("");
        setUrl("");
        setToken("");
      },
    );
  };
  return (
    <form className="cn-add" noValidate onSubmit={submit} aria-label={c.add.title(scope)}>
      <h4>{c.add.title(scope)}</h4>
      <label className="field" htmlFor={`${ids}-name`}>
        <span>{c.add.name}</span>
        <input
          ref={nameInput}
          id={`${ids}-name`}
          data-cn-name
          className="input"
          autoComplete="off"
          maxLength={40}
          placeholder={scope === "workspace" ? c.add.nameHintWorkspace : c.add.nameHintYours}
          aria-describedby={errorId}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setMissing(null);
          }}
        />
      </label>
      <label className="field" htmlFor={`${ids}-url`}>
        <span>{c.add.url}</span>
        <input
          ref={urlInput}
          id={`${ids}-url`}
          className="input mono"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          inputMode="url"
          maxLength={500}
          placeholder={c.add.urlHint}
          aria-describedby={errorId}
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setMissing(null);
          }}
        />
      </label>
      <label className="field cn-wide" htmlFor={`${ids}-token`}>
        <span>{c.add.token}</span>
        <input
          id={`${ids}-token`}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          maxLength={4000}
          disabled={!configured}
          placeholder={configured ? c.add.tokenHint : c.add.tokenUnavailable}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
        {adding ? (
          <>
            <Loader kind="orbit" label={c.add.adding} />
            {c.add.adding}
          </>
        ) : (
          c.add.submit
        )}
      </button>
      {missing && (
        <p className="small danger cn-wide" role="alert">
          {missing}
        </p>
      )}
      <p className="small muted cn-wide">
        {scope === "workspace" || admin ? c.add.allowLine : c.add.memberAllowLine}{" "}
        {strict ? c.add.strictLine : ""}
      </p>
    </form>
  );
}
