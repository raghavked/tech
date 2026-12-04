/**
 * settings-page: #/settings. One column of quiet sections: Profile, Workspace (the model key,
 * people, invitations and projects of each workspace the person is in), My agent (the member model
 * the person brings to a council), Notifications, Appearance, Team look and Team agents (for
 * leads), Keyboard, Team policy (read-only, from the current project) and Integrations.
 *
 * Each section folds, and a sticky index names them all (ListTools.tsx): an admin of a large
 * workspace reaches Keyboard without scrolling past a thousand people.
 */
import { describeRule, ruleFor } from "@henosis/kernel";
import type { ContentionPolicy, RiskClass, SessionPolicy } from "@henosis/protocol";
import { type ReactNode, useState } from "react";
import { Shell, type ShellContext } from "../App.js";
import { api, type Integrations as IntegrationStatus, type Me, useFetch } from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { notifyPermission, requestNotifications } from "../notify.js";
import { hotkeyLabel } from "../palette.js";
import { NOTIFY_KINDS, useNotifyPrefs, useSingleKeys } from "../prefs.js";
import { recentsFor, useRecents } from "../recents.js";
import { navigate, paths } from "../router.js";
import { SHORTCUTS } from "../shortcuts.js";
import { signOutAnywhere } from "../supabase.js";
import { type Theme, useTheme } from "../theme.js";
import { requestTour } from "../tour.js";
import { Avatar, ICONS, Icon, toast } from "../ui.js";
import { AccountSettings } from "./AccountSignIn.js";
import { MyAgent, TeamAgents } from "./AgentSettings.js";
import { YourConnectors } from "./Connectors.js";
import { Fold, FoldIndex, Folds } from "./ListTools.js";
import { PushSettings } from "./PushSettings.js";
import { TeamLook } from "./TeamLook.js";
import { WorkspaceSettings } from "./WorkspaceSettings.js";

const sections = copy.scale.settings.sections;

const RISKS: { risk: RiskClass; detail: string }[] = [
  { risk: "read", detail: "Reading files and state" },
  { risk: "write", detail: "Writing in the workspace" },
  { risk: "exec", detail: "Running commands" },
  { risk: "external", detail: "Reaching outside the workspace" },
  { risk: "irreversible", detail: "What cannot be undone" },
];

const CONTENTION: Record<ContentionPolicy, string> = {
  block: "Two peers who disagree block each other until the driver resolves it",
  "latest-wins": "The most recent directive wins",
  "driver-wins": "The driver's directive wins",
};

export function Settings({
  identity,
  me,
  ctx,
}: {
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}) {
  return (
    <Shell ctx={ctx} title="Settings">
      <div className="column page settings">
        <h1>Settings</h1>
        <Folds index={(entries) => <FoldIndex entries={entries} />}>
          <Fold id="profile" title={sections.profile}>
            <Profile identity={identity} />
          </Fold>
          <Fold id="account" title={copy.accounts.title}>
            <AccountSettings identity={identity} />
          </Fold>
          <Fold id="workspace" title={sections.workspace}>
            <WorkspaceSettings identity={identity} />
          </Fold>
          <Fold id="connectors" title={copy.connectors.yours.section}>
            <YourConnectors identity={identity} />
          </Fold>
          <Fold id="my-agent" title={copy.agents.myTitle}>
            <MyAgent identity={identity} />
          </Fold>
          <Fold id="notifications" title={sections.notifications}>
            <Notifications />
            <PushSettings />
          </Fold>
          <Fold id="appearance" title={sections.appearance}>
            <Appearance />
          </Fold>
          <Fold id="team-look" title={copy.teamLook.title}>
            <TeamLook identity={identity} me={me} />
          </Fold>
          <Fold id="team-agents" title={copy.agents.teamTitle}>
            <TeamAgents identity={identity} me={me} />
          </Fold>
          <Fold id="keyboard" title={copy.keys.section}>
            <Keyboard />
          </Fold>
          <Fold id="help" title={copy.tour.settingsTitle}>
            <Help me={me} />
          </Fold>
          <Fold id="team-policy" title={sections.teamPolicy}>
            <TeamPolicy me={me} />
          </Fold>
          <Fold id="integrations" title={sections.integrations}>
            <Integrations served={me?.tenancy === "workspaces"} />
          </Fold>
        </Folds>
      </div>
    </Shell>
  );
}

/** Help: the tour, reopened from here (tour): it replays from step 1 on the most recent session. */
function Help({ me }: { me: Me | null }) {
  const recents = recentsFor(useRecents(), me);
  const recent = recents[0] ?? null;
  return (
    <Section title={copy.tour.settingsTitle}>
      <div className="list">
        <Row title={copy.tour.take} detail={copy.tour.takeDetail}>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              requestTour();
              if (recent) navigate(paths.session(recent.projectId, recent.sessionId));
              else toast(copy.tour.takeNext);
            }}
          >
            {copy.tour.take}
          </button>
        </Row>
      </div>
    </Section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="group">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** One settings row: a title, a quiet line under it, and the control on the right. */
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

function Profile({ identity }: { identity: Identity }) {
  return (
    <Section title="Profile">
      <div className="list">
        <Row title={<span className="serif">{identity.name}</span>} detail="Name">
          <Avatar id={identity.userId} name={identity.name} />
        </Row>
        <Row title={<span className="mono">{identity.userId}</span>} detail="User id" />
        <Row
          title="Identity"
          detail={
            identity.provider === "accounts"
              ? copy.accounts.identityLine
              : identity.provider === "supabase"
                ? "Signed in with your email"
                : identity.provider === "oidc"
                  ? "Signed in through your company's provider"
                  : "Remembered in this browser only"
          }
        >
          <span className="row">
            {(identity.provider ?? "dev") === "dev" && (
              <a className="btn ghost sm" href={paths.home()}>
                Change
              </a>
            )}
            <button type="button" className="btn ghost sm" onClick={() => signOutAnywhere()}>
              Sign out
            </button>
          </span>
        </Row>
      </div>
    </Section>
  );
}

function Notifications() {
  const [prefs, setPref] = useNotifyPrefs();
  const [perm, setPerm] = useState(notifyPermission());
  return (
    <Section title="Notifications">
      <div className="list">
        <Row
          title="Browser notifications"
          detail={
            perm === "granted"
              ? "On while this tab is hidden"
              : perm === "denied"
                ? "Blocked by the browser"
                : perm === "unsupported"
                  ? "Not available here"
                  : "Ask the browser once"
          }
        >
          {perm === "default" && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                requestNotifications().then(setPerm);
              }}
            >
              <Icon d={ICONS.bell} size={14} />
              Turn on
            </button>
          )}
        </Row>
        {NOTIFY_KINDS.map((k) => (
          <Row key={k.kind} title={k.label} detail={k.detail}>
            <input
              type="checkbox"
              className="switch"
              aria-label={k.label}
              checked={prefs[k.kind]}
              onChange={(e) => setPref(k.kind, e.target.checked)}
            />
          </Row>
        ))}
      </div>
    </Section>
  );
}

function Appearance() {
  const [theme, setTheme] = useTheme();
  const opt = (t: Theme, label: string) => (
    <button
      type="button"
      className={theme === t ? "on" : ""}
      aria-pressed={theme === t}
      onClick={() => setTheme(t)}
    >
      {label}
    </button>
  );
  return (
    <Section title="Appearance">
      <div className="list">
        <Row title="Theme" detail="Auto follows the system">
          <fieldset className="seg" aria-label="Theme">
            {opt("system", "Auto")}
            {opt("light", "Light")}
            {opt("dark", "Dark")}
          </fieldset>
        </Row>
      </div>
    </Section>
  );
}

/** The keys the client answers to: the composer's, the palette's and the shortcut map's. */
function Keyboard() {
  const k = copy.keys;
  // Single-key shortcuts can be switched off (WCAG 2.1.4): a dictated word or a stray key
  // then approves and denies nothing; chords, arrows, Enter and Escape still act.
  const [single, setSingle] = useSingleKeys();
  const rows: { keys: string[]; does: string; where: string; single: boolean }[] = [
    { keys: ["Enter"], does: k.send, where: k.inComposer, single: false },
    { keys: ["Shift", "Enter"], does: k.newline, where: k.inComposer, single: false },
    { keys: hotkeyLabel().split(" "), does: k.palette, where: k.anywhere, single: false },
    ...SHORTCUTS.map((sc) => ({
      keys: [sc.key],
      does: sc.label,
      where: sc.scope === "session" ? k.inSession : k.anywhere,
      single: true,
    })),
  ];
  return (
    <Section title={k.section}>
      <div className="list">
        <Row title={k.single} detail={k.singleDetail}>
          <input
            type="checkbox"
            className="switch"
            aria-label={k.single}
            checked={single}
            onChange={(e) => setSingle(e.target.checked)}
          />
        </Row>
        {rows.map((r) => {
          const off = r.single && !single;
          return (
            <Row
              key={r.keys.join("+")}
              title={r.does}
              detail={off ? `${r.where} · ${k.offNote}` : r.where}
            >
              <span className={`keys${off ? " off" : ""}`}>
                {r.keys.map((key) => (
                  <kbd key={key}>{key}</kbd>
                ))}
              </span>
            </Row>
          );
        })}
      </div>
    </Section>
  );
}

/** The policy every new session in the current project is created with; the server owns it. */
function TeamPolicy({ me }: { me: Me | null }) {
  const projects = me?.projects ?? [];
  const recents = useRecents();
  const recent = recents.find((r) => projects.some((p) => p.projectId === r.projectId));
  const [picked, setPicked] = useState<string | null>(null);
  const projectId = picked ?? recent?.projectId ?? projects[0]?.projectId ?? null;
  const policy = useFetch<SessionPolicy>(
    projectId ? () => api.policy(projectId) : null,
    projectId ?? "",
  );
  const p = policy.data;
  return (
    <Section title="Team policy">
      {projects.length === 0 && (
        <p className="muted">{me ? "No project is visible to you." : "Loading…"}</p>
      )}
      {projects.length > 1 && projectId && (
        <p className="row">
          <span className="muted grow">
            Read-only; set when the project's sessions are created.
          </span>
          <select
            className="select sm"
            aria-label="Project"
            value={projectId}
            onChange={(e) => setPicked(e.target.value)}
          >
            {projects.map((pr) => (
              <option key={pr.projectId} value={pr.projectId}>
                {pr.name}
              </option>
            ))}
          </select>
        </p>
      )}
      {projects.length === 1 && (
        <p className="muted">
          Read-only; set when sessions in {projects[0]?.name ?? projectId} are created.
        </p>
      )}
      {policy.error && <p className="small danger">{policy.error}</p>}
      {p && (
        <div className="list">
          {RISKS.map((r) => (
            <Row key={r.risk} title={<span className="mono">{r.risk}</span>} detail={r.detail}>
              <span className="small muted">{describeRule(ruleFor(p.approvals, r.risk))}</span>
            </Row>
          ))}
          <Row title="Contention" detail={CONTENTION[p.contention]}>
            <span className="small muted tnum">{p.contention}</span>
          </Row>
          <Row title="Turn budget" detail="Turns per branch before the agent asks for direction">
            <span className="small muted tnum">{p.maxTurns}</span>
          </Row>
        </div>
      )}
    </Section>
  );
}

/** The surfaces outside the window: each row says what the surface does when it runs, else how to start it. */
const SURFACES: { key: keyof IntegrationStatus; title: string; on: string; off: string }[] = [
  {
    key: "slack",
    title: "Slack",
    on: "Channels per team and project; a thread per session",
    off: "Start the server with `henosis slack --config slack.json` to connect",
  },
  {
    key: "github",
    title: "GitHub",
    on: "A pull request is a session: one comment, edited in place as the session moves",
    off: "Start the server with `henosis github --config github.json` to connect",
  },
  {
    key: "email",
    title: "E-mail",
    on: "Leads get the digest: the team sentence, what needs them, tokens, plans and gates",
    off: "Set HENOSIS_SMTP_URL on the server and run `henosis digest` on a schedule",
  },
];

/**
 * What a row says when its surface is not running, to someone who does not run the server (a
 * workspace on a server of workspaces): commands and settings of the server are no use to them.
 */
const SURFACE_OFF_SERVED =
  "Not set up on this server. Whoever runs the server connects it; it cannot be done from here.";

function Integrations({ served }: { served: boolean }) {
  const status = useFetch(() => api.integrations(), "integrations");
  return (
    <Section title="Integrations">
      <div className="list">
        {SURFACES.map((s) => {
          const on = status.data?.[s.key] === true;
          return (
            <Row
              key={s.key}
              title={s.title}
              detail={status.error ? status.error : on ? s.on : served ? SURFACE_OFF_SERVED : s.off}
            >
              <span className={`status${on ? " on" : " idle"}`}>
                {status.data ? (on ? "Connected" : "Not connected") : "Checking"}
              </span>
            </Row>
          );
        })}
      </div>
    </Section>
  );
}
