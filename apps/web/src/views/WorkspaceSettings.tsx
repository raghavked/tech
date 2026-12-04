/**
 * Settings → Workspace: one section per workspace the person is in. The model keys the
 * workspace brings (ModelKeys.tsx: one row per provider), its people and their roles,
 * invitation links, and its projects. An admin manages; a member reads.
 */
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  api,
  useFetch,
  type Workspace,
  type WorkspaceInvite,
  type WorkspaceInvites,
  type WorkspaceMembers,
} from "../api.js";
import { copy } from "../copy.js";
import { useManaged } from "../directory.js";
import type { Identity } from "../identity.js";
import { paths } from "../router.js";
import { copyText, ICONS, Icon, toast } from "../ui.js";
import { inviteUrl, reloadMe, reloadWorkspaces, shortDate, useWorkspaces } from "../workspaces.js";
import { ConnectorsCard } from "./Connectors.js";
import { FollowupsCard } from "./Desk.js";
import { DirectorySyncCard, ManagedMark, SealingKeyLine } from "./DirectoryCards.js";
import { DataCard, SpendCard } from "./GovernanceCards.js";
import { LifetimeCard } from "./LifetimeCard.js";
import {
  LARGE_WORKSPACE,
  LIST_PAGE,
  ListFilter,
  ListPager,
  useListPage,
  useServerList,
  WsFold,
} from "./ListTools.js";
import { ModelKeys } from "./ModelKeys.js";
import { MoneyLimitsCard } from "./MoneyLimits.js";
import { NetworkCard } from "./NetworkCard.js";
import { ContinuityCard, LegalHoldCard, ScopedLimitsCard, TeamsCard } from "./OrgCards.js";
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
export function Confirm({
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
  const large = workspace.members > LARGE_WORKSPACE;
  const cards = copy.scale.settings.cards;
  return (
    <section className="group workspace" id={`workspace-${workspace.id}`}>
      <h2>{c.section(workspace.name)}</h2>
      <div className="list">
        <NameRow workspace={workspace} identity={identity} admin={admin} />
      </div>
      <ModelKeys workspace={workspace} identity={identity} />
      <SealingKeyLine workspace={workspace} identity={identity} />
      {/* In a large workspace the heavier cards wait, folded, until they are asked for. */}
      <WsFold title={cards.network} large={large}>
        <NetworkCard workspace={workspace} identity={identity} />
      </WsFold>
      <WsFold title={cards.connectors} large={large}>
        <ConnectorsCard workspace={workspace} identity={identity} />
      </WsFold>
      <WsFold title={cards.followups} large={large}>
        <FollowupsCard workspace={workspace} identity={identity} />
      </WsFold>
      <WsFold title={cards.spend} large={large}>
        <SpendCard workspace={workspace} identity={identity} />
        {workspace.role && <ScopedLimitsCard workspace={workspace} identity={identity} />}
        {workspace.role && <MoneyLimitsCard workspace={workspace} identity={identity} />}
      </WsFold>
      <WsFold title={cards.data} large={large}>
        <DataCard workspace={workspace} identity={identity} />
        {workspace.role && <LifetimeCard workspace={workspace} identity={identity} />}
        {workspace.role && <LegalHoldCard workspace={workspace} identity={identity} />}
      </WsFold>
      {workspace.role && <ContinuityCard workspace={workspace} identity={identity} />}
      {admin && (
        <WsFold title={copy.directory.fold} large={large}>
          <DirectorySyncCard workspace={workspace} identity={identity} />
        </WsFold>
      )}
      {workspace.role && <People workspace={workspace} identity={identity} admin={admin} />}
      {workspace.role && <TeamsCard workspace={workspace} identity={identity} />}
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
  const [data, setData] = useState<WorkspaceMembers | null>(null);
  // A page of people at a time, filtered by name, address or id on the server (ListTools.tsx).
  const pageOf = (res: WorkspaceMembers) => ({
    rows: res.members,
    matched: res.matched ?? res.members.length,
    total: res.total ?? res.members.length,
  });
  const paged = useServerList(
    (q, offset, limit) =>
      api.workspaceMembers(me, workspace.id, { q, offset, limit }).then((res) => {
        setData(res);
        return pageOf(res);
      }),
    `${workspace.id}:${workspace.members}`,
  );
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sent = useRef(false);
  const list = useRef<HTMLUListElement>(null);
  /** The page on screen, so the answer to a change is that page again. */
  const here = () => ({ q: paged.asked, offset: paged.offset, limit: LIST_PAGE });
  /** One change at a time: a second press while the first is on its way is not sent. */
  const apply = (work: () => Promise<WorkspaceMembers | { left: true }>, focus: () => void) => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError(null);
    work()
      .then((res) => {
        if ("left" in res) void reloadMe();
        else {
          setData(res);
          paged.show(pageOf(res));
        }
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
  // Admins in the whole workspace, as the server counts them, not on this page.
  const admins = data?.admins ?? (data?.members ?? []).filter((p) => p.role === "admin").length;
  // The people on this page the company's directory manages: their rows say so (directory.ts).
  const marks = useManaged(
    me,
    workspace.id,
    paged.rows.map((p) => p.id),
  );
  return (
    <>
      <h3>{c.membersTitle}</h3>
      <ListFilter list={paged} what={copy.scale.settings.people} />
      <ul className="list ws-people" aria-label={c.membersTitle} ref={list} tabIndex={-1}>
        {paged.rows.map((p) => {
          const self = p.id === me;
          const lastAdmin = p.role === "admin" && admins <= 1;
          const held = marks[p.id];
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
                      () => api.removeWorkspaceMember(me, workspace.id, p.id, here()),
                      () => focusRow(p.id),
                    )
                  }
                />
              ) : (
                <span className="row">
                  {held && <ManagedMark />}
                  {admin && !lastAdmin && !held?.role ? (
                    <select
                      className="select sm"
                      aria-label={c.roleOf(p.name)}
                      value={p.role}
                      disabled={busy}
                      onChange={(e) => {
                        const role = e.target.value === "admin" ? "admin" : "member";
                        const select = e.currentTarget;
                        apply(
                          () => api.setWorkspaceRole(me, workspace.id, p.id, role, here()),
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
                  {(self || admin) && !lastAdmin && !held?.remove && (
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
      <ListPager list={paged} what={copy.scale.settings.people} />
      {error && (
        <p className="small danger" role="alert">
          {error}
        </p>
      )}
      {admin && <Invites workspace={workspace} identity={identity} onMade={paged.reload} />}
    </>
  );
}

function Invites({
  workspace,
  identity,
  onMade,
}: {
  workspace: Workspace;
  identity: Identity;
  onMade: () => void;
}) {
  // The open invitations a page at a time, filtered by address, role or id on the server.
  const pageOf = (res: WorkspaceInvites) => ({
    rows: res.invites,
    matched: res.matched ?? res.invites.length,
    total: res.total ?? res.invites.length,
  });
  const paged = useServerList(
    (q, offset, limit) =>
      api.workspaceInvites(identity.userId, workspace.id, { q, offset, limit }).then(pageOf),
    `invites:${workspace.id}`,
  );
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
  // The same where the server keeps its own accounts and mails no codes (accounts.ts).
  const addressed =
    auth !== null && auth.mode !== "dev" && !(auth.mode === "accounts" && !auth.mail);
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
        paged.reload();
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
      .revokeInvite(identity.userId, workspace.id, i.id, {
        q: paged.asked,
        offset: paged.offset,
        limit: LIST_PAGE,
      })
      .then((res) => {
        paged.show(pageOf(res));
        setMade((m) => (m?.id === i.id ? null : m));
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setWithdrawing(null));
  };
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
      <ListFilter list={paged} what={copy.scale.settings.invitations} />
      {paged.rows.length > 0 && (
        <ul className="list" aria-label={c.invitesOpen}>
          {paged.rows.map((i) => (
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
      <ListPager list={paged} what={copy.scale.settings.invitations} />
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
  // Every project with its team, a page at a time; the filter reads the team's name too.
  const all = workspace.teams.flatMap((t) => t.projects.map((p) => ({ p, t })));
  const paged = useListPage(all, ({ p, t }) => [p.name, t.name, p.id]);
  return (
    <>
      <h3>{c.projectsTitle}</h3>
      <ListFilter list={paged} what={copy.scale.settings.projects} />
      <ul className="list" aria-label={c.projectsTitle}>
        {paged.rows.map(({ p, t }) => (
          <li className="rowitem" key={p.id}>
            <span className="ellipsis">
              <a className="t" href={paths.fleet(p.id)}>
                {p.name}
              </a>
              <span className="s">{c.inTeam(t.name)}</span>
            </span>
            <span className="small faint mono">{p.id}</span>
          </li>
        ))}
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
      <ListPager list={paged} what={copy.scale.settings.projects} />
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}
    </>
  );
}
