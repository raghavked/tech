/**
 * Settings → Workspace: one section per workspace the person is in. The model key the
 * workspace brings (connect, check, replace, disconnect; the default model), its people and
 * their roles, invitation links, and its projects. An admin manages; a member reads.
 */
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  api,
  useFetch,
  type Workspace,
  type WorkspaceInvite,
  type WorkspaceMembers,
  type WorkspaceModel,
} from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { paths } from "../router.js";
import { copyText, ICONS, Icon, Loader, toast } from "../ui.js";
import { inviteUrl, reloadMe, reloadWorkspaces, shortDate, useWorkspaces } from "../workspaces.js";
import { NetworkCard } from "./NetworkCard.js";
import { useAuthInfo } from "./SignIn.js";

const c = copy.workspace;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function WorkspaceSettings({ identity }: { identity: Identity }) {
  const ws = useWorkspaces(identity.userId);
  if (!ws.data) return null;
  return (
    <>
      {ws.data.workspaces.map((w) => (
        <WorkspaceSection key={w.id} workspace={w} identity={identity} />
      ))}
    </>
  );
}

function Row({
  title,
  detail,
  children,
}: {
  title: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="rowitem">
      <span className="ellipsis">
        <span className="t">{title}</span>
        {detail && <span className="s">{detail}</span>}
      </span>
      {children}
    </div>
  );
}

/**
 * A question asked in the row itself ("Remove Bo from the workspace?"). It behaves as the
 * alert dialog it says it is: focus lands on the safe choice, Escape takes it, and when the
 * question goes focus returns to what the caller names (the control that asked, or what took
 * the place of a row that is gone).
 */
function Confirm({
  label,
  ask,
  yes,
  no,
  busy = false,
  className = "",
  onYes,
  onNo,
}: {
  label: string;
  ask: ReactNode;
  yes: string;
  no: string;
  busy?: boolean;
  className?: string;
  onYes: () => void;
  onNo: () => void;
}) {
  const safe = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    safe.current?.focus();
  }, []);
  return (
    <span
      className={`row ws-confirm${className ? ` ${className}` : ""}`}
      role="alertdialog"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onNo();
      }}
    >
      <span className="small grow">{ask}</span>
      <button
        type="button"
        className="btn danger-solid sm"
        aria-disabled={busy || undefined}
        onClick={() => {
          if (!busy) onYes();
        }}
      >
        {yes}
      </button>
      <button ref={safe} type="button" className="btn ghost sm" onClick={onNo}>
        {no}
      </button>
    </span>
  );
}

function WorkspaceSection({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const admin = workspace.role === "admin";
  return (
    <section className="group workspace" id={`workspace-${workspace.id}`}>
      <h2>{c.section(workspace.name)}</h2>
      <div className="list">
        <NameRow workspace={workspace} identity={identity} admin={admin} />
      </div>
      <ModelKey workspace={workspace} identity={identity} />
      <NetworkCard workspace={workspace} identity={identity} />
      {workspace.role && <People workspace={workspace} identity={identity} admin={admin} />}
      {workspace.role && <Projects workspace={workspace} identity={identity} admin={admin} />}
    </section>
  );
}

function NameRow({
  workspace,
  identity,
  admin,
}: {
  workspace: Workspace;
  identity: Identity;
  admin: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(workspace.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const rename = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  const errorId = useId();
  // The form takes the button's place and the button the form's: focus follows each swap.
  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    } else if (was.current) rename.current?.focus();
    was.current = editing;
  }, [editing]);
  const stop = () => {
    setEditing(false);
    setError(null);
  };
  if (!editing)
    return (
      <Row
        title={<span className="serif">{workspace.name}</span>}
        // A one-org server lists its org to people it gave no role in it: nothing to say there.
        detail={workspace.role ? c.youAre(workspace.role) : undefined}
      >
        {admin && (
          <button
            ref={rename}
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setName(workspace.name);
              setError(null);
              setEditing(true);
            }}
          >
            {c.rename}
          </button>
        )}
      </Row>
    );
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    api
      .renameWorkspace(identity.userId, workspace.id, name)
      .then(() => {
        stop();
        reloadWorkspaces();
        void reloadMe();
      })
      .catch((err: unknown) => {
        setError(messageOf(err));
        input.current?.focus();
      })
      .finally(() => setBusy(false));
  };
  return (
    <form
      className="rowitem form ws-inline"
      onSubmit={save}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        stop();
      }}
    >
      <input
        ref={input}
        className="input grow"
        aria-label={c.name}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        value={name}
        maxLength={60}
        required
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
      />
      <button type="submit" className="btn primary sm" aria-disabled={busy || undefined}>
        {c.save}
      </button>
      <button type="button" className="btn ghost sm" onClick={stop}>
        {c.cancel}
      </button>
      {error && (
        <p className="small danger ws-wide" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </form>
  );
}

/** The key card: what the workspace runs on, and for an admin the ways to change it. */
function ModelKey({ workspace, identity }: { workspace: Workspace; identity: Identity }) {
  const m = workspace.model;
  const [replacing, setReplacing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const card = useRef<HTMLDivElement>(null);
  // After a press that swaps the controls under it (connect, replace, disconnect, a question
  // answered), focus goes to the control that took their place instead of the page. The swap
  // may wait on the workspace being read again, so the wish is kept for a moment and granted
  // by whichever render first draws the control.
  const wanted = useRef<{ selector: string; until: number } | null>(null);
  const grant = () => {
    const w = wanted.current;
    if (!w) return;
    if (Date.now() > w.until) {
      wanted.current = null;
      return;
    }
    const el = card.current?.querySelector<HTMLElement>(w.selector);
    if (!el) return;
    wanted.current = null;
    el.focus();
  };
  useEffect(grant);
  const focusIn = (selector: string) => {
    wanted.current = { selector, until: Date.now() + 4000 };
    setTimeout(grant, 0);
  };
  const done = () => {
    setBusy(null);
    reloadWorkspaces();
  };
  const act = <T,>(
    what: string,
    work: () => Promise<T>,
    said?: (res: T) => string,
    after?: (ok: boolean) => void,
  ) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    work()
      .then((res) => {
        const refusal = (res as { error?: string } | null)?.error;
        if (refusal) setError(refusal);
        else if (said) toast(said(res));
        after?.(!refusal);
      })
      .catch((err: unknown) => {
        setError(messageOf(err));
        after?.(false);
      })
      .finally(done);
  };
  const showForm = m.canManage && m.storage && (!m.connected || replacing);
  // A key this server kept without asking the provider (its provider calls are switched off):
  // "ok" there means stored, so the card does not call it working.
  const unchecked = m.connected && m.status === "ok" && m.offline === true;
  return (
    <div className="ws-card" data-state={m.connected ? m.status : "none"} ref={card}>
      <h3>
        <Icon d={ICONS.key} size={14} />
        {c.modelTitle}
        {m.connected && (
          <span
            className={`pill status ${unchecked ? "paused" : m.status === "ok" ? "running" : "blocked"}`}
          >
            {m.status === "refused"
              ? c.refused
              : m.status === "unreadable"
                ? c.unreadable
                : unchecked
                  ? c.unchecked
                  : c.working}
          </span>
        )}
      </h3>
      {m.connected ? (
        <>
          <p className="ws-key">
            <span className="mono">{m.last4 ? c.connected(m.last4) : c.connectedPlain}</span>
            {(m.addedByName ?? m.addedBy) && (
              <span className="small muted">
                {c.connectedBy(m.addedByName ?? m.addedBy ?? "", shortDate(m.addedAt))}
              </span>
            )}
          </p>
          {m.status === "refused" && <p className="small danger">{c.refusedLine}</p>}
          {m.status === "unreadable" && <p className="small danger">{c.unreadableLine}</p>}
          {m.status === "ok" && m.source !== "workspace" && (
            <p className="small muted">{c.offlineLine}</p>
          )}
        </>
      ) : m.source === "server" ? (
        <p className="muted">{c.serverLine(m.running)}</p>
      ) : (
        <p className="muted">{m.canManage ? c.demoLine : c.demoMember(workspace.name)}</p>
      )}
      {m.canManage && !m.storage && <p className="small danger">{c.noStorage}</p>}
      {showForm && (
        <KeyForm
          busy={busy === "connect"}
          errorId={error ? errorId : undefined}
          onEdit={() => setError(null)}
          onCancel={
            m.connected
              ? () => {
                  setReplacing(false);
                  setError(null);
                  focusIn("[data-ws='replace']");
                }
              : undefined
          }
          onSubmit={(key) =>
            act(
              "connect",
              () =>
                api.putWorkspaceModel(identity.userId, workspace.id, { key }).then(() => {
                  setReplacing(false);
                }),
              undefined,
              (ok) => focusIn(ok ? "[data-ws='check']" : ".ws-keyform input"),
            )
          }
        />
      )}
      {m.connected && m.canManage && !replacing && (
        <>
          <ModelPick workspace={workspace} identity={identity} onError={setError} />
          {asking ? (
            <Confirm
              className="ws-ask"
              label={c.disconnect}
              ask={c.disconnectAsk}
              yes={c.disconnectYes}
              no={c.keep}
              busy={busy !== null}
              onNo={() => {
                setAsking(false);
                focusIn("[data-ws='disconnect']");
              }}
              onYes={() =>
                act(
                  "disconnect",
                  () =>
                    api.removeWorkspaceModel(identity.userId, workspace.id).then(() => {
                      setAsking(false);
                    }),
                  undefined,
                  (ok) => focusIn(ok ? ".ws-keyform input" : "[data-ws='disconnect']"),
                )
              }
            />
          ) : (
            <p className="row ws-actions">
              <button
                type="button"
                className="btn sm"
                data-ws="check"
                aria-disabled={busy !== null || undefined}
                onClick={() =>
                  act(
                    "check",
                    () => api.checkWorkspaceModel(identity.userId, workspace.id),
                    // Nothing was asked of the provider where its calls are switched off.
                    (res) => (res.model.offline ? c.checkedOffline : c.checked),
                  )
                }
              >
                {busy === "check" ? <Loader kind="orbit" label={c.connecting} /> : null}
                {c.check}
              </button>
              <button
                type="button"
                className="btn sm"
                data-ws="replace"
                onClick={() => {
                  setReplacing(true);
                  setError(null);
                  focusIn(".ws-keyform input");
                }}
              >
                {c.replace}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                data-ws="disconnect"
                onClick={() => setAsking(true)}
              >
                {c.disconnect}
              </button>
            </p>
          )}
        </>
      )}
      {m.connected && !m.canManage && <p className="small muted">{c.runsOn(m.running)}</p>}
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </div>
  );
}

function KeyForm({
  busy,
  errorId,
  onSubmit,
  onEdit,
  onCancel,
}: {
  busy: boolean;
  /** The id of the card's error line while it is about this field. */
  errorId?: string | undefined;
  onSubmit: (key: string) => void;
  onEdit: () => void;
  onCancel?: (() => void) | undefined;
}) {
  const [key, setKey] = useState("");
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  return (
    <form
      className="ws-keyform"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        if (!key.trim()) {
          input.current?.focus();
          return;
        }
        onSubmit(key.trim());
      }}
    >
      <label className="field" htmlFor={id}>
        <span>{c.keyLabel}</span>
        <input
          ref={input}
          id={id}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          required
          placeholder={c.keyHint}
          aria-invalid={errorId ? true : undefined}
          aria-describedby={errorId}
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            if (errorId) onEdit();
          }}
        />
      </label>
      <p className="small muted">{c.keyPromise}</p>
      <div className="row">
        <button
          type="submit"
          className="btn primary"
          aria-disabled={busy || !key.trim() || undefined}
        >
          {busy ? (
            <>
              <Loader kind="orbit" label={c.connecting} />
              {c.connecting}
            </>
          ) : (
            c.connect
          )}
        </button>
        {onCancel && (
          <button type="button" className="btn ghost" onClick={onCancel}>
            {c.cancel}
          </button>
        )}
      </div>
    </form>
  );
}

/** The default model: the provider's default, or one of the models the key can use. */
function ModelPick({
  workspace,
  identity,
  onError,
}: {
  workspace: Workspace;
  identity: Identity;
  onError: (message: string | null) => void;
}) {
  const m: WorkspaceModel = workspace.model;
  const models = useFetch(
    () => api.workspaceModels(identity.userId, workspace.id),
    `${workspace.id}:${m.last4}`,
  );
  const [saving, setSaving] = useState(false);
  const list = models.data?.models ?? [];
  // The model in use stays in the list even when the provider no longer names it.
  const options =
    m.model && !list.some((x) => x.id === m.model)
      ? [{ id: m.model, name: m.model }, ...list]
      : list;
  return (
    <div className="list">
      <Row title={c.modelRow} detail={c.modelDetail}>
        <select
          className="select sm"
          aria-label={c.modelRow}
          value={m.model}
          disabled={saving}
          onChange={(e) => {
            setSaving(true);
            onError(null);
            api
              .putWorkspaceModel(identity.userId, workspace.id, { model: e.target.value })
              .catch((err: unknown) => onError(messageOf(err)))
              .finally(() => {
                setSaving(false);
                reloadWorkspaces();
              });
          }}
        >
          <option value="">{c.modelDefault(m.defaultModel)}</option>
          {options.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name === x.id ? x.id : `${x.name} (${x.id})`}
            </option>
          ))}
        </select>
      </Row>
    </div>
  );
}

function People({
  workspace,
  identity,
  admin,
}: {
  workspace: Workspace;
  identity: Identity;
  admin: boolean;
}) {
  const me = identity.userId;
  const fetched = useFetch(
    () => api.workspaceMembers(me, workspace.id),
    `${workspace.id}:${workspace.members}`,
  );
  const [data, setData] = useState<WorkspaceMembers | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sent = useRef(false);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (fetched.data) setData(fetched.data);
  }, [fetched.data]);
  /** One change at a time: a second press while the first is on its way is not sent. */
  const apply = (work: () => Promise<WorkspaceMembers | { left: true }>, focus: () => void) => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError(null);
    work()
      .then((res) => {
        if ("left" in res) void reloadMe();
        else setData(res);
        reloadWorkspaces();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        sent.current = false;
        setBusy(false);
        setAsking(null);
        setTimeout(focus, 0);
      });
  };
  const focusRow = (id: string) => {
    const row = [...(list.current?.children ?? [])].find(
      (li) => (li as HTMLElement).dataset.member === id,
    );
    // The row is still there (the question was put away, or the change was refused): back to
    // its button. It is gone (the person was removed): to the list it was in.
    const target = row?.querySelector<HTMLElement>("[data-ws='remove']") ?? list.current;
    target?.focus();
  };
  const members = data?.members ?? [];
  const admins = members.filter((p) => p.role === "admin").length;
  return (
    <>
      <h3>{c.membersTitle}</h3>
      <ul className="list ws-people" aria-label={c.membersTitle} ref={list} tabIndex={-1}>
        {members.map((p) => {
          const self = p.id === me;
          const lastAdmin = p.role === "admin" && admins <= 1;
          return (
            <li className="rowitem" key={p.id} data-member={p.id}>
              <span className="ellipsis">
                <span className="t">
                  {p.name}
                  {self && <span className="faint"> · {c.you}</span>}
                </span>
                {p.email && <span className="s">{p.email}</span>}
              </span>
              {asking === p.id ? (
                <Confirm
                  label={self ? c.leave : c.remove}
                  ask={self ? c.leaveAsk : c.removeAsk(p.name)}
                  yes={self ? c.leave : c.remove}
                  no={c.cancel}
                  busy={busy}
                  onNo={() => {
                    setAsking(null);
                    setTimeout(() => focusRow(p.id), 0);
                  }}
                  onYes={() =>
                    apply(
                      () => api.removeWorkspaceMember(me, workspace.id, p.id),
                      () => focusRow(p.id),
                    )
                  }
                />
              ) : (
                <span className="row">
                  {admin && !lastAdmin ? (
                    <select
                      className="select sm"
                      aria-label={c.roleOf(p.name)}
                      value={p.role}
                      disabled={busy}
                      onChange={(e) => {
                        const role = e.target.value === "admin" ? "admin" : "member";
                        const select = e.currentTarget;
                        apply(
                          () => api.setWorkspaceRole(me, workspace.id, p.id, role),
                          () => select.isConnected && select.focus(),
                        );
                      }}
                    >
                      <option value="admin">{c.admin}</option>
                      <option value="member">{c.member}</option>
                    </select>
                  ) : (
                    <span className="small muted">{p.role === "admin" ? c.admin : c.member}</span>
                  )}
                  {(self || admin) && !lastAdmin && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      data-ws="remove"
                      onClick={() => {
                        setError(null);
                        setAsking(p.id);
                      }}
                    >
                      {self ? c.leave : c.remove}
                    </button>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
      {admin && (
        <Invites
          workspace={workspace}
          identity={identity}
          invites={data?.invites ?? []}
          onChange={(invites) => setData((d) => (d ? { ...d, invites } : d))}
          onMade={fetched.reload}
        />
      )}
    </>
  );
}

function Invites({
  workspace,
  identity,
  invites,
  onChange,
  onMade,
}: {
  workspace: Workspace;
  identity: Identity;
  invites: WorkspaceInvite[];
  onChange: (invites: WorkspaceInvite[]) => void;
  onMade: () => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  // The link just made, with the invitation it belongs to: withdrawing that one takes it away.
  const [made, setMade] = useState<{ id: string; url: string; email: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const emailId = useId();
  const linkId = useId();
  const errorId = useId();
  const emailInput = useRef<HTMLInputElement>(null);
  const link = useRef<HTMLInputElement>(null);
  const sent = useRef(false);
  // Where people sign in with a name they type, nobody's sign-in proves an address, so an
  // invitation for one address could not be accepted by anyone: the field is not offered.
  const auth = useAuthInfo();
  const addressed = auth !== null && auth.mode !== "dev";
  // The one-time link is new content the press made: focus goes to it, selected, ready to copy.
  const madeId = made?.id ?? null;
  useEffect(() => {
    if (madeId) link.current?.focus();
  }, [madeId]);
  const create = (e: FormEvent) => {
    e.preventDefault();
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError(null);
    api
      .createInvite(identity.userId, workspace.id, {
        role,
        ...(addressed && email.trim() ? { email: email.trim() } : {}),
      })
      .then((res) => {
        setMade({ id: res.invite.id, url: inviteUrl(res.token), email: res.invite.email });
        setEmail("");
        // The next link is a member's unless the admin says otherwise again.
        setRole("member");
        onMade();
      })
      .catch((err: unknown) => {
        setError(messageOf(err));
        emailInput.current?.focus();
      })
      .finally(() => {
        sent.current = false;
        setBusy(false);
      });
  };
  const withdraw = (i: WorkspaceInvite) => {
    if (withdrawing) return;
    setWithdrawing(i.id);
    setError(null);
    api
      .revokeInvite(identity.userId, workspace.id, i.id)
      .then((res) => {
        onChange(res.invites);
        setMade((m) => (m?.id === i.id ? null : m));
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setWithdrawing(null));
  };
  const open = invites.filter((i) => i.state === "open");
  return (
    <div className="ws-card ws-invite">
      <h3>
        <Icon d={ICONS.plus} size={14} />
        {c.inviteTitle}
      </h3>
      <p className="muted">{c.inviteLine}</p>
      <form className={`ws-inviteform${addressed ? "" : " plain"}`} onSubmit={create}>
        {addressed && (
          <label className="field" htmlFor={emailId}>
            <span>{c.inviteEmail}</span>
            <input
              ref={emailInput}
              id={emailId}
              className="input"
              type="email"
              autoComplete="off"
              placeholder={c.inviteEmailHint}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setError(null);
              }}
            />
          </label>
        )}
        <label className="field ws-role">
          <span>{c.inviteRole}</span>
          <select
            className="select"
            value={role}
            onChange={(e) => setRole(e.target.value === "admin" ? "admin" : "member")}
          >
            <option value="member">{c.member}</option>
            <option value="admin">{c.admin}</option>
          </select>
        </label>
        <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
          {c.inviteCreate}
        </button>
      </form>
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
      {made && (
        <div className="ws-link" role="status">
          <label className="field" htmlFor={linkId}>
            <span>{c.inviteReady}</span>
            <input
              ref={link}
              id={linkId}
              className="input mono"
              readOnly
              value={made.url}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          <div className="row">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                void copyText(made.url).then((ok) => ok && toast(c.copied));
              }}
            >
              <Icon d={ICONS.link} size={14} />
              {c.copyLink}
            </button>
            <span className="small muted">
              {made.email ? c.inviteEmailNote(made.email) : c.inviteOpenNote}
            </span>
          </div>
        </div>
      )}
      {open.length > 0 && (
        <ul className="list" aria-label={c.invitesOpen}>
          {open.map((i) => (
            <li className="rowitem" key={i.id}>
              <span className="ellipsis">
                <span className="t">{c.inviteFor(i.email)}</span>
                <span className="s">
                  {i.role === "admin" ? c.admin : c.member} ·{" "}
                  {c.inviteState(i.state, shortDate(i.expiresAt))}
                </span>
                {/* Two open links read alike without this: when each was made, and its use. */}
                <span className="s">{c.inviteMade(madeAt(i.createdAt), i.uses)}</span>
              </span>
              <button
                type="button"
                className="btn ghost sm"
                aria-label={c.withdrawOne(c.inviteFor(i.email), madeAt(i.createdAt))}
                aria-disabled={withdrawing !== null || undefined}
                onClick={() => withdraw(i)}
              >
                {c.withdraw}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** When an invitation was made, to the minute: two made the same day still read apart. */
function madeAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function Projects({
  workspace,
  identity,
  admin,
}: {
  workspace: Workspace;
  identity: Identity;
  admin: boolean;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const add = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) {
      input.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    api
      .addProject(identity.userId, workspace.id, name.trim())
      .then(() => {
        setName("");
        reloadWorkspaces();
        void reloadMe();
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        setBusy(false);
        input.current?.focus();
      });
  };
  return (
    <>
      <h3>{c.projectsTitle}</h3>
      <ul className="list" aria-label={c.projectsTitle}>
        {workspace.teams.flatMap((t) =>
          t.projects.map((p) => (
            <li className="rowitem" key={p.id}>
              <span className="ellipsis">
                <a className="t" href={paths.fleet(p.id)}>
                  {p.name}
                </a>
                <span className="s">{c.inTeam(t.name)}</span>
              </span>
              <span className="small faint mono">{p.id}</span>
            </li>
          )),
        )}
        {admin && (
          <li>
            <form className="rowitem form ws-inline" noValidate onSubmit={add}>
              <input
                ref={input}
                className="input grow"
                aria-label={c.projectName}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                placeholder={c.projectName}
                value={name}
                maxLength={60}
                required
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
              />
              <button
                type="submit"
                className="btn sm"
                aria-disabled={busy || !name.trim() || undefined}
              >
                <Icon d={ICONS.plus} size={14} />
                {c.addProject}
              </button>
            </form>
          </li>
        )}
      </ul>
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </>
  );
}
