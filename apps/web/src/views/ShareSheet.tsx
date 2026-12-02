/**
 * Share and invite (feature: share-invite).
 * - `ShareSheet`: the drawer behind a session's Share button: the link, who can open it with
 *   their role word, an owner's role select (the existing `role` message), and Copy link.
 * - `InviteRow`: the project page's Invite row: the project id and the phase-0 users.json
 *   membership instruction, since identity is a file on the server until phase 1.
 */
import type { ProjectState } from "@henosis/fleet";
import type { SessionState } from "@henosis/kernel";
import type { Actor, Role } from "@henosis/protocol";
import { useState } from "react";
import { type HenosisClient, wsUrl } from "../client.js";
import { copy } from "../copy.js";
import { paths } from "../router.js";
import { useDrawer } from "../stream/useDrawer.js";
import { Avatar, copyText, ErrorLine, ICONS, Icon, Mark } from "../ui.js";
import { PrivacySection, usePrivacy } from "./Desk.js";

const ROLES: Role[] = ["observer", "contributor", "driver", "owner"];

/** The absolute web link of a session, as the address bar would show it. */
export function sessionLink(projectId: string, sessionId: string): string {
  return `${location.origin}${location.pathname}${paths.session(projectId, sessionId)}`;
}

/** The absolute web link of a project page. */
export function projectLink(projectId: string): string {
  return `${location.origin}${location.pathname}${paths.fleet(projectId)}`;
}

/** A "Copy" button that says "Copied" for a moment. */
export function CopyButton({
  text,
  label = "Copy link",
  primary = false,
}: {
  text: string;
  label?: string;
  primary?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`btn sm${primary ? " primary" : ""}`}
      onClick={() => {
        copyText(text).then((ok) => {
          setCopied(ok);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      <Icon d={ICONS.link} size={14} />
      {copied ? "Copied" : label}
    </button>
  );
}

/** The sentence that says what a membership in users.json turns into inside a session. */
export const ROLE_RULE =
  "Leads and admins open it as owners, members as contributors, everyone else observes.";

export function ShareSheet({
  s,
  me,
  client,
  projectId,
  errors,
  onClose,
  onExport,
}: {
  s: SessionState;
  me: Actor;
  client: HenosisClient;
  projectId: string;
  errors: string[];
  onClose: () => void;
  /** Paper (print-export): opens the Export panel in place of this sheet. */
  onExport?: (() => void) | undefined;
}) {
  const link = sessionLink(projectId, s.sessionId);
  const humans = Object.values(s.participants).filter((p) => p.actor.kind === "human");
  const iOwn = s.ownerId === me.id || s.participants[me.id]?.role === "owner";
  const roleWord = (id: string, role: string) => (s.driver === id ? "driving" : role);
  const drawer = useDrawer(onClose);
  // Private sessions (docs/07): who can find it, and its owner's switch.
  const privacy = usePrivacy(me.id, projectId, s.sessionId);
  return (
    <>
      <button
        type="button"
        className="scrim sheet-scrim"
        aria-label="Close share"
        onClick={onClose}
      />
      <aside {...drawer} className="drawer" aria-label="Share">
        <div className="drawer-head">
          <span>Share</span>
          <button
            type="button"
            className="btn ghost icon sm"
            aria-label="Close share"
            onClick={onClose}
          >
            <Icon d={ICONS.close} size={14} />
          </button>
        </div>
        <ErrorLine errors={errors} />
        <section className="group">
          <h3>Link</h3>
          <p className="mono small muted share-link" title={link}>
            {link}
          </p>
          <CopyButton text={link} primary />
          {privacy.view?.private ? (
            <p className="small faint">{copy.privacy.linkLine}</p>
          ) : (
            <p className="small faint">
              Anyone on <span className="mono">{projectId}</span> can open it. {ROLE_RULE}
            </p>
          )}
        </section>
        <PrivacySection
          userId={me.id}
          projectId={projectId}
          sessionId={s.sessionId}
          state={privacy}
        />
        <section className="group">
          <h3>Who can open it</h3>
          {humans.map((p) => (
            <div className={`person${p.present ? "" : " off"}`} key={p.actor.id}>
              <Avatar id={p.actor.id} name={p.actor.name} driver={s.driver === p.actor.id} />
              <span className="name serif">
                {p.actor.name}
                {p.actor.id === me.id ? " (you)" : ""}
              </span>
              {iOwn && p.actor.id !== me.id ? (
                <select
                  className="select sm"
                  aria-label={`Role of ${p.actor.name}`}
                  value={p.role}
                  onChange={(e) =>
                    client.send({ type: "role", actorId: p.actor.id, role: e.target.value as Role })
                  }
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="role">
                  {roleWord(p.actor.id, p.role)}
                  {p.present ? "" : " · away"}
                </span>
              )}
            </div>
          ))}
          {humans.length <= 1 && (
            <p className="muted small">Nobody else has opened it yet. Send the link.</p>
          )}
          {iOwn && humans.length > 1 && (
            <p className="small faint">You own this session, so you can change a role.</p>
          )}
        </section>
        <InviteSection me={me} projectId={projectId} sessionId={s.sessionId} link={link} />
        {onExport && (
          <section className="group">
            <h3>{copy.export.title}</h3>
            <p className="small muted">{copy.export.openHint}</p>
            <button type="button" className="btn sm" onClick={onExport}>
              <Icon d={ICONS.export} size={14} />
              {copy.export.open}
            </button>
          </section>
        )}
      </aside>
    </>
  );
}

/** The `henosis join` line a runner or a harness uses to bring an agent into this session. */
export function joinCommand(sessionId: string, name: string, ws: string): string {
  return `henosis join ${sessionId} --as "${name}" --url ${ws}`;
}

/**
 * The invite as the digest's hero (share-invite, email-digest): "Cy, Bo invites you to the
 * circle." on navy, then a person and an agent in two matching boxes, because they join the
 * same way; the agent's box carries its `henosis join` line and the closing rule.
 */
function InviteSection({
  me,
  projectId,
  sessionId,
  link,
}: {
  me: Actor;
  projectId: string;
  sessionId: string;
  link: string;
}) {
  const [who, setWho] = useState("");
  // The agent's own name, apart from the person's above: the command carries a plain placeholder
  // until one is typed, never a made-up name someone might paste.
  const [agent, setAgent] = useState("");
  const command = joinCommand(sessionId, agent.trim() || copy.invite.agentPlaceholder, wsUrl());
  return (
    <section className="group invite" aria-label={copy.invite.title}>
      <h3>{copy.invite.title}</h3>
      <div className="invite-hero">
        <Mark size={40} />
        <p className="serif">
          {copy.invite.heroBefore(who)}
          <i>{me.name}</i>
          {copy.invite.heroAfter}
        </p>
        <input
          className="input sm"
          aria-label={copy.invite.who}
          placeholder={copy.invite.whoHint}
          value={who}
          onChange={(e) => setWho(e.target.value)}
        />
      </div>
      <div className="invite-boxes">
        <div className="box">
          <h4>{copy.invite.person}</h4>
          <p className="small muted">
            {copy.invite.personLine}
            {ROLE_RULE}
          </p>
          <CopyButton text={link} />
          <p className="small faint">
            {copy.invite.personFoot.before}
            <a href={paths.fleet(projectId)}>{copy.invite.personFoot.link}</a>
            {copy.invite.personFoot.after}
          </p>
        </div>
        <div className="box">
          <h4>{copy.invite.agent}</h4>
          <p className="small muted">{copy.invite.agentLine}</p>
          <input
            className="input sm"
            aria-label={copy.invite.agentName}
            placeholder={copy.invite.agentNameHint}
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
          />
          <pre className="brief code">{command}</pre>
          <CopyButton text={command} label={copy.invite.copyCommand} />
          <p className="small faint">{copy.invite.agentRule}</p>
        </div>
      </div>
    </section>
  );
}

/** The users.json entry that lets a person into a project, as the server reads it. */
export function membershipSnippet(projectId: string, userId = "<user-id>", name = "<Name>") {
  return JSON.stringify(
    {
      users: [{ id: userId, name, projects: [{ projectId, role: "member" }] }],
    },
    null,
    2,
  );
}

/** On the project page: the project id and how a person is let in (phase-0 identity). */
export function InviteRow({
  projectId,
  state,
  me,
  byInvitation = false,
}: {
  projectId: string;
  state: ProjectState | null;
  me: string;
  /** On a server of workspaces people join by an invitation link, not by a file on the server. */
  byInvitation?: boolean;
}) {
  const members = Object.values(state?.members ?? {});
  const link = projectLink(projectId);
  const snippet = membershipSnippet(projectId);
  return (
    <details className="group fold invite">
      <summary>
        <h2>Invite</h2>
        <span className="faint small">
          project <span className="mono">{projectId}</span>
          {members.length > 0 ? ` · ${members.length} on it` : ""}
        </span>
      </summary>
      {byInvitation ? (
        <>
          <p className="small muted">
            People join the workspace by an invitation link, made in{" "}
            <a href={`${paths.settings()}`}>Settings</a> under Workspace. Once they are in, send
            them this project's link. {ROLE_RULE}
          </p>
          <div className="row">
            <CopyButton text={link} />
          </div>
        </>
      ) : (
        <>
          <p className="small muted">
            Identity is a file on the server for now: add the person to{" "}
            <span className="mono">store/users.json</span> and restart{" "}
            <span className="mono">henosis serve</span>. They sign in with that user id and open the
            project link. {ROLE_RULE}
          </p>
          <pre className="brief">{snippet}</pre>
          <div className="row">
            <CopyButton text={link} />
            <CopyButton text={snippet} label="Copy entry" />
          </div>
        </>
      )}
      {members.length > 0 && (
        <p className="small faint">
          On it: {members.map((m) => `${m.userId === me ? "you" : m.name} (${m.role})`).join(", ")}
        </p>
      )}
    </details>
  );
}
