import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import type { Me } from "./api.js";
import { BusyLine } from "./BusyLine.js";
import { PHONE_QUERY, useFrame } from "./breakpoints.js";
import { copy } from "./copy.js";
import { ErrorBoundary, Recover } from "./ErrorBoundary.js";
import { needsYouOf, type Tab, tabOf, useGlance } from "./glance.js";
import { type Identity, useIdentity } from "./identity.js";
import { useInbox } from "./inbox.js";
import { reloadMe, useMe } from "./me.js";
import { TypedToasts } from "./notify.js";
import { CommandPalette } from "./palette.js";
// The rail is drawn once, in Rail.tsx; the Shell only places it.
import { pinRail, Rail, teamOfRoute } from "./Rail.js";
import { navigate, paths, type Route, replaceRoute, useRoute } from "./router.js";
import { desktop, useShellPlatform } from "./shell.js";
import { type ShortcutHandlers, stepSession } from "./shortcuts.js";
import { useTeamTheme, useTeamThemeValue } from "./theme.js";
import { Count, ICONS, Icon, Loader, Mark, markLook, Toasts, useMediaQuery } from "./ui.js";
import { focusSoon, ShortcutSheet, sidebarSessionHrefs, useShortcuts } from "./useShortcuts.js";
import { Home } from "./views/Home.js";
// Perf: the other views are separate chunks, loaded on first use and warmed once idle (views/lazy.ts).
import {
  Approvals,
  Audit,
  Benchmarks,
  ChatView,
  GlancePanel,
  Inbox,
  Join,
  Memory,
  Project,
  Search,
  SessionView,
  Settings,
  Skills,
  Team,
  warmViews,
} from "./views/lazy.js";
import { AuthCallback } from "./views/SignIn.js";
import {
  inMyWorkspaces,
  useWorkspaces,
  workspaceOfProject,
  workspaceOfTeam,
} from "./workspaces.js";

/**
 * Hook point (error-boundary-toasts): every view renders inside one error boundary that resets
 * when the route changes, and the toast stack sits beside it. The views themselves live in `Page`.
 */
export function App() {
  const route = useRoute();
  const routeKey = JSON.stringify(route);
  // desktop-window: Windows runs undecorated, so the client draws the 36 px titlebar itself.
  const platform = useShellPlatform();
  return (
    <>
      {platform === "windows" && <WinTitlebar />}
      {/* the server said it is loading or has lost its database: one line, and a retry (busy.ts) */}
      <BusyLine />
      <ErrorBoundary
        resetKey={routeKey}
        fallback={(error, reset) => <BrokenView error={error} onRetry={reset} />}
      >
        <Page />
      </ErrorBoundary>
      <Toasts />
      {/* notifications: one sentence at three distances; the typed stack above the composer */}
      <TypedToasts />
    </>
  );
}

/**
 * The Windows titlebar (desktop-window): 36 px of `--rail` with the mark and "Henosis" only
 * (the session name lives in the title row beneath), 46 × 36 caption buttons with 10 px glyphs
 * and the close hover in Windows red. The bar is the drag region; closing hides to the tray.
 */
function WinTitlebar() {
  const d = desktop();
  return (
    <div className="w11bar" data-tauri-drag-region>
      <div className="app" data-tauri-drag-region>
        <Mark size={16} />
        <span className="name" data-tauri-drag-region>
          {copy.product}
        </span>
      </div>
      <div className="caps">
        <button
          type="button"
          aria-label={copy.desktop.minimise}
          title={copy.desktop.minimise}
          onClick={() => d?.minimize?.().catch(() => undefined)}
        >
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 5h10" />
          </svg>
        </button>
        <button
          type="button"
          aria-label={copy.desktop.maximise}
          title={copy.desktop.maximise}
          onClick={() => d?.toggleMaximize?.().catch(() => undefined)}
        >
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <rect x=".5" y=".5" width="9" height="9" rx="1.5" />
          </svg>
        </button>
        <button
          type="button"
          className="close"
          aria-label={copy.desktop.close}
          title={copy.desktop.close}
          onClick={() => d?.closeToTray?.().catch(() => undefined)}
        >
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="m0 0 10 10M10 0 0 10" />
          </svg>
        </button>
      </div>
    </div>
  );
}

/** The shell with the sidebar intact and a recovery row where the view was. */
function BrokenView({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const route = useRoute();
  const identity = useIdentity();
  const me = useMe(identity?.userId ?? null);
  return (
    <Shell ctx={{ route, identity, me: me.data }} title={copy.shell.broken}>
      <div className="column page">
        <Recover error={error} onRetry={onRetry} />
      </div>
    </Shell>
  );
}

export { teamOfRoute };

/** A link into a workspace the person is not in. */
function NotYours({ ctx }: { ctx: ShellContext }) {
  const w = copy.workspace;
  return (
    <Shell ctx={ctx} title={w.notYoursTitle}>
      <div className="column page">
        <div className="hero hero-card ws-join" role="alert">
          <Mark size={64} />
          <h1>{w.notYoursTitle}</h1>
          <p className="muted">{w.notYoursLine}</p>
          <a className="btn primary" href={paths.home()}>
            {copy.home.title}
          </a>
        </div>
      </div>
    </Shell>
  );
}

/** Where an invitation's token waits while the person signs in. */
const JOIN_KEY = "henosis.join";

/** The routes a person in no workspace can still use: home (make one), an invitation, settings. */
function openToUnplaced(route: Route): boolean {
  return (
    route.name === "home" ||
    route.name === "join" ||
    route.name === "settings" ||
    route.name === "auth"
  );
}

function Page() {
  const route = useRoute();
  const identity = useIdentity();
  // What the server says of the person (me.ts): theirs alone, and read again after a
  // workspace was made or joined, since the person's projects changed.
  const me = useMe(identity?.userId ?? null);
  const ctx: ShellContext = { route, identity, me: me.data };
  useEffect(warmViews, []);
  // A server of workspaces, a person in none yet: whatever link brought them here (a session,
  // the inbox, a group) leads nowhere for them, so the address becomes home's, where they make
  // or join a workspace. Left as it was, making one would land on "Not in your workspaces".
  const unplaced =
    identity !== null &&
    !me.stale &&
    me.data?.tenancy === "workspaces" &&
    me.data.projects.length === 0 &&
    !openToUnplaced(route);
  useEffect(() => {
    if (unplaced) replaceRoute(paths.home());
  }, [unplaced]);
  // An invitation opened before signing in is kept, and picked up again once the person is in
  // (a sign-in that comes back through a link in an email loses the route it started from).
  const joinToken = route.name === "join" ? route.token : null;
  const signedIn = identity !== null;
  const atHome = route.name === "home";
  useEffect(() => {
    try {
      if (joinToken) {
        if (signedIn) localStorage.removeItem(JOIN_KEY);
        else localStorage.setItem(JOIN_KEY, joinToken);
      } else if (signedIn && atHome) {
        const kept = localStorage.getItem(JOIN_KEY);
        if (kept) {
          localStorage.removeItem(JOIN_KEY);
          navigate(paths.join(kept));
        }
      }
    } catch {
      // private mode: the link still works when opened again after signing in
    }
  }, [joinToken, signedIn, atHome]);
  // team-theme: the page wears the team's colours while the route is in that team.
  useTeamTheme(identity ? teamOfRoute(route, me.data) : null);
  // Identity (auth.ts): back from the provider; the code becomes a token, then the route before.
  if (route.name === "auth") return <AuthCallback query={route.query} ctx={ctx} />;
  if (!identity || route.name === "home")
    return (
      <Home me={me.data} meError={me.error} identity={identity} ctx={ctx} onRetry={reloadMe} />
    );
  // A server of workspaces: someone in no workspace yet makes or joins one first, and a link
  // into a workspace they are not in says so instead of waiting on a door that stays shut.
  if (me.data?.tenancy === "workspaces" && route.name !== "join" && route.name !== "settings") {
    // The person's projects are being read again (they just made or joined a workspace): what
    // the old answer says about this route is not decided from; the shell waits a moment.
    if (me.stale || unplaced) return <Loading ctx={ctx} />;
    if (!inMyWorkspaces(route, me.data)) return <NotYours ctx={ctx} />;
  }
  // widgets: the menu-bar panel is one surface without the shell around it.
  if (route.name === "glance")
    return (
      <Suspense fallback={<div className="glance" aria-busy="true" />}>
        <GlancePanel identity={identity} />
      </Suspense>
    );
  return (
    <Suspense fallback={<Loading ctx={ctx} />}>
      <View route={route} identity={identity} me={me.data} ctx={ctx} />
    </Suspense>
  );
}

function View({
  route,
  identity,
  me,
  ctx,
}: {
  route: Route;
  identity: Identity;
  me: Me | null;
  ctx: ShellContext;
}) {
  switch (route.name) {
    case "fleet":
      return <Project projectId={route.projectId} identity={identity} me={me} ctx={ctx} />;
    case "session":
      return (
        <SessionView
          key={`${route.projectId}/${route.sessionId}`}
          projectId={route.projectId}
          sessionId={route.sessionId}
          title={route.title}
          identity={identity}
          me={me}
          ctx={ctx}
        />
      );
    case "management":
      return <Team teamId={route.teamId} identity={identity} me={me} ctx={ctx} />;
    case "chat": // groups-chats: people and agents in one circle
      return (
        <ChatView
          key={`${route.orgId}/${route.groupId ?? ""}`}
          orgId={route.orgId}
          groupId={route.groupId}
          newGroup={route.newGroup}
          convene={route.convene}
          councilId={route.councilId}
          instruct={route.instruct}
          identity={identity}
          me={me}
          ctx={ctx}
        />
      );
    case "inbox":
      return <Inbox identity={identity} me={me} ctx={ctx} />;
    case "memory":
      return (
        <Memory orgId={route.orgId} team={route.team} project={route.project} me={me} ctx={ctx} />
      );
    case "settings":
      return <Settings identity={identity} me={me} ctx={ctx} />;
    case "approvals": // hook: approvals-queue
      return <Approvals identity={identity} me={me} ctx={ctx} />;
    case "search": // search: everything the team keeps
      return <Search q={route.q} org={route.org} me={me} ctx={ctx} />;
    case "skills": // team skills: the workspace's library
      return <Skills route={route} identity={identity} me={me} ctx={ctx} />;
    case "benchmarks": // benchmarks from the team's own work
      return <Benchmarks route={route} identity={identity} me={me} ctx={ctx} />;
    case "join": // an invitation link to a workspace
      return <Join key={route.token} token={route.token} identity={identity} ctx={ctx} />;
    case "audit": // governance: the audit trail of a workspace
      return (
        <Audit orgId={route.orgId} session={route.session} identity={identity} me={me} ctx={ctx} />
      );
    default:
      return null;
  }
}

/** The shell with shimmer rows in the column while a view's chunk is on its way (rarely seen once warmed). */
function Loading({ ctx }: { ctx: ShellContext }) {
  return (
    <Shell ctx={ctx} title="">
      <div className="column page">
        <div className="centre-wait">
          <Loader
            kind="join"
            size={96}
            stack
            label={copy.wait.launch}
            after8s={copy.wait.launchSlow()}
          />
        </div>
      </div>
    </Shell>
  );
}

export interface ShellContext {
  route: Route;
  identity: Identity | null;
  me: Me | null;
}

/**
 * The chrome every page shares: the rail (Rail.tsx: brand, New session, search, Inbox and
 * Approvals, the agents by project, the project section, chats, you) and a main column with a
 * 56px top row. On a phone (SCREENS.md §21) the top row is the navy block with the serif title,
 * the 12 px subtitle and the mark, the rail is the 332 px drawer behind the menu icon, and the
 * four-tab bar Sessions · Chats · Approvals · Me is the frame; the Approvals tab carries the one
 * needs-you number from the glance.
 */
export function Shell({
  ctx,
  title,
  subtitle,
  sentence,
  foldedSubtitle,
  right,
  below,
  busy = false,
  drawer,
  onCloseDrawer,
  shortcuts,
  children,
}: {
  ctx: ShellContext;
  title: ReactNode;
  /** The phone's 12 px line under the title ("Running · turn 7 · Ana drives"); its status word in `<b>`. */
  subtitle?: ReactNode;
  /** The manager's sentence as the phone's titlebar; it folds to `foldedSubtitle` on scroll. */
  sentence?: ReactNode;
  /** The subtitle once the sentence has folded ("4 open · 3 need you · 212k this week"). */
  foldedSubtitle?: ReactNode;
  right?: ReactNode;
  /** One quiet line under the top row, e.g. the reconnect notice. */
  below?: ReactNode;
  /** A long operation is under way: the weave loader runs under the top row; a string names it. */
  busy?: boolean | string;
  drawer?: ReactNode;
  /** Below 720 the drawer overlays the stream behind a scrim; the scrim closes it with this. */
  onCloseDrawer?: () => void;
  /** Page-specific keys (shortcuts.ts); j, k and ? are handled here for every page. */
  shortcuts?: ShortcutHandlers;
  children: ReactNode;
}) {
  // breakpoints.ts: full · folded · overlay · phone, with hysteresis at the two moving edges.
  const frame = useFrame();
  // desktop-window: in the shell the title row is the drag region, its buttons are not.
  const drag = useShellPlatform() ? { "data-tauri-drag-region": true } : {};
  // The phone drawer's state is shared by every Shell (navStore), so it survives the swap from a
  // lazy view's loading shell to the view itself; it closes when the route changes.
  const navOpen = useSyncExternalStore(subscribeNav, readNav, () => false);
  const setNavOpen = setNav;
  const routeKey = JSON.stringify(ctx.route);
  useEffect(() => {
    if (navRouteKey !== null && navRouteKey !== routeKey) setNav(false);
    navRouteKey = routeKey;
  }, [routeKey]);
  const [help, setHelp] = useState(false);
  useShortcuts({
    ...shortcuts,
    next: () => stepTo(1),
    previous: () => stepTo(-1),
    // [ and ] pin the rail folded or open (Rail.tsx); the width decides until they are pressed.
    foldRail: () => pinRail("collapsed"),
    expandRail: () => pinRail("expanded"),
    help: () => setHelp((v) => !v),
  });
  // The account menu (and any surface without a keyboard) asks for the sheet by this event.
  useEffect(() => {
    const open = () => setHelp(true);
    addEventListener("henosis:shortcuts", open);
    return () => removeEventListener("henosis:shortcuts", open);
  }, []);
  // A stable handler keeps the memoised sidebar out of the stream's re-renders.
  const closeNav = useCallback(() => setNavOpen(false), []);
  const phone = useMediaQuery(PHONE_QUERY);
  // The phone drawer is a modal: while it is open the page behind it is inert, and when it
  // closes focus goes back to whatever opened it (the menu button, the Sessions tab).
  const menuButton = useRef<HTMLButtonElement>(null);
  const navOpener = useRef<HTMLElement | null>(null);
  const navWasOpen = useRef(false);
  // The opener is noted at the press, before the drawer takes focus for itself.
  const openNav = useCallback(() => {
    navOpener.current = document.activeElement as HTMLElement | null;
    setNavOpen(true);
  }, []);
  useEffect(() => {
    if (!navOpen && navWasOpen.current) {
      const opener = navOpener.current;
      const back = opener?.isConnected && !opener.closest(".sidebar") ? opener : menuButton.current;
      navOpener.current = null;
      if (phone) back?.focus();
    }
    navWasOpen.current = navOpen;
  }, [navOpen, phone]);
  // The tab's name follows the page (WCAG 2.4.2), and the top row's title is the page's
  // heading wherever the page draws no h1 of its own.
  const titleEl = useRef<HTMLSpanElement>(null);
  const [ownHeading, setOwnHeading] = useState(true);
  const titleText = typeof title === "string" ? title : null;
  // The page's name: the title's own words, without the status and the pills that follow it.
  const [pageName, setPageName] = useState(titleText ?? "");
  useEffect(() => {
    const said = (titleText ?? titleEl.current?.firstChild?.textContent ?? "").trim();
    setPageName(said);
    const next = copy.shell.docTitle(said);
    if (document.title !== next) document.title = next;
  });
  // The manager's sentence folds to the subtitle once the column has scrolled (mobile-manager).
  const scroller = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState(false);
  const sentenced = sentence !== undefined;
  useEffect(() => {
    const el = scroller.current;
    if (!el || !sentenced) return;
    const on = () => setFolded(el.scrollTop > 24);
    on();
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, [sentenced]);
  // Whether the page under the top row has its own h1; pages load in pieces, so it is watched.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let own = true;
    const look = () => {
      const now = el.querySelector("h1") !== null;
      if (now === own) return;
      own = now;
      // At once, so the page never carries two first-level headings between two paints.
      flushSync(() => setOwnHeading(now));
    };
    // The first look runs after this effect: an effect may not flush a render of its own.
    queueMicrotask(look);
    const seen = new MutationObserver(look);
    seen.observe(el, { childList: true, subtree: true });
    return () => seen.disconnect();
  }, []);
  const main = useRef<HTMLElement>(null);
  // The mark wears the team's look on every phone page, as the rail's brand does.
  const look = useTeamThemeValue(ctx.identity ? teamOfRoute(ctx.route, ctx.me) : null);
  return (
    <div className="shell" data-frame={frame}>
      {/* The first stop on every page: past the rail's thirty-odd links, into the content. A
          button, since the address belongs to the hash router: it moves focus, never the route. */}
      <button type="button" className="skip-link" onClick={() => main.current?.focus()}>
        {copy.shell.skip}
      </button>
      {help && <ShortcutSheet onClose={() => setHelp(false)} />}
      <Rail ctx={ctx} open={navOpen} onClose={closeNav} />
      {/* hook point (command-palette): ⌘K / Ctrl+K opens the palette on every page */}
      <CommandPalette ctx={ctx} />
      <main className="main" id="main" tabIndex={-1} ref={main} inert={phone && navOpen}>
        <div
          className={`topbar${subtitle !== undefined ? " subtitled" : ""}${sentenced ? " sentenced" : ""}${folded ? " folded" : ""}`}
          {...drag}
        >
          <button
            ref={menuButton}
            type="button"
            className="btn ghost icon menu"
            aria-label={copy.shell.menu}
            aria-expanded={phone ? navOpen : undefined}
            onClick={openNav}
          >
            <Icon d={ICONS.menu} />
          </button>
          <span
            className="title"
            ref={titleEl}
            {...(ownHeading || !pageName
              ? {}
              : { role: "heading", "aria-level": 1, "aria-label": pageName })}
            {...drag}
          >
            {title}
            {subtitle !== undefined && (
              <span className="subtitle">
                {folded && foldedSubtitle !== undefined ? foldedSubtitle : subtitle}
              </span>
            )}
          </span>
          <div className="right" {...drag}>
            {right}
          </div>
          {phone && (
            <a className="topmark" href={paths.home()} aria-label={copy.product}>
              <Mark size={32} settle {...markLook(look?.mark)} emblem={look?.emblem} />
            </a>
          )}
        </div>
        {sentenced && phone && (
          <div className={`sentence-bar${folded ? " folded" : ""}`} aria-hidden={folded}>
            {sentence}
          </div>
        )}
        <div className={`busybar${busy ? " on" : ""}`} aria-hidden={!busy}>
          {busy && <Loader kind="weave" label={typeof busy === "string" ? busy : copy.wait.rows} />}
        </div>
        <WorkspaceNotice ctx={ctx} />
        {below}
        <div className="body">
          <div className="scroll" ref={scroller}>
            {children}
          </div>
          {drawer && frame === "overlay" && onCloseDrawer && (
            <button
              type="button"
              className="scrim drawer-scrim"
              aria-label={copy.details.close}
              onClick={onCloseDrawer}
            />
          )}
          {drawer}
        </div>
        {phone && ctx.identity && (
          <TabBar ctx={ctx} active={tabOf(ctx.route)} onSessions={openNav} />
        )}
      </main>
    </div>
  );
}

const NOTICE_KEY = "henosis.workspace.notice";

function noticeDismissed(orgId: string): boolean {
  try {
    return sessionStorage.getItem(`${NOTICE_KEY}.${orgId}`) === "1";
  } catch {
    return false;
  }
}

/**
 * One quiet line under the top row while the workspace the page is in has no working model
 * key: its agents run the demo model (or the provider refused the key). An admin gets the
 * way to fix it; anyone can put the line away for this visit. A one-org server run by its
 * owner says nothing here.
 */
function WorkspaceNotice({ ctx }: { ctx: ShellContext }) {
  const userId = ctx.identity?.userId ?? null;
  const ws = useWorkspaces(userId);
  const [hidden, setHidden] = useState<string | null>(null);
  const data = ws.data;
  if (!data || data.tenancy !== "workspaces" || ctx.route.name === "settings") return null;
  const r = ctx.route;
  const here =
    r.name === "session" || r.name === "fleet"
      ? workspaceOfProject(data, r.projectId)
      : r.name === "management"
        ? workspaceOfTeam(data, r.teamId)
        : r.name === "chat" || r.name === "memory"
          ? (data.workspaces.find((w) => w.id === r.orgId) ?? null)
          : (data.workspaces[0] ?? null);
  if (!here) return null;
  const unreadable = here.model.connected && here.model.status === "unreadable";
  const refused = (here.model.connected && here.model.status === "refused") || unreadable;
  if (!refused && here.model.source !== "demo") return null;
  if (hidden === here.id || noticeDismissed(here.id)) return null;
  const w = copy.workspace;
  // Provider calls are switched off on the server: connecting a key changes nothing there, so
  // the line says why the demo model runs and offers no "Connect your key".
  const offline = !refused && here.model.offline === true;
  return (
    <p className={`ws-notice${refused ? " bad" : ""}`} role="status">
      <Icon d={ICONS.key} size={14} />
      <span className="grow">
        {unreadable
          ? w.noticeUnreadable
          : refused
            ? w.noticeRefused
            : offline
              ? w.noticeOffline
              : here.model.canManage
                ? w.noticeAdmin
                : w.noticeMember}{" "}
        {here.model.canManage && !offline && (
          <a href={paths.settings()}>{refused ? w.noticeFix : w.noticeConnect}</a>
        )}
      </span>
      <button
        type="button"
        className="btn ghost sm icon"
        aria-label={w.dismiss}
        title={w.dismiss}
        onClick={() => {
          try {
            sessionStorage.setItem(`${NOTICE_KEY}.${here.id}`, "1");
          } catch {
            // private mode: put away for this page only
          }
          setHidden(here.id);
        }}
      >
        <Icon d={ICONS.close} size={14} />
      </button>
    </p>
  );
}

/**
 * The phone's frame (mobile-rail, mobile-chat): four tabs, Sessions · Chats · Approvals · Me.
 * Sessions opens the rail drawer; the needs-you count sits on Approvals and the unread mentions
 * on Chats; the menu button carries nothing. The count is the glance's figure, the same one the
 * manager's sentence and the push badge show.
 */
export function TabBar({
  ctx,
  active,
  onSessions,
}: {
  ctx: ShellContext;
  active: Tab;
  onSessions: () => void;
}) {
  const userId = ctx.identity?.userId ?? null;
  const glance = useGlance(userId);
  const inbox = useInbox(userId);
  const needsYou = needsYouOf(glance) ?? 0;
  const mentions = inbox.items.filter((n) => n.kind === "mention" && !n.read).length;
  // In no workspace yet there is no chat to open: the tab leads home, where one is made.
  const unplaced = ctx.me?.tenancy === "workspaces" && ctx.me.projects.length === 0;
  const firstOrg = ctx.me?.projects[0]?.orgId ?? "default";
  const cls = (tab: Tab) => `tab${active === tab ? " on" : ""}`;
  return (
    <nav className="tabbar" aria-label={copy.shell.tabs}>
      <button
        type="button"
        className={cls("sessions")}
        aria-current={active === "sessions" ? "page" : undefined}
        onClick={onSessions}
      >
        <Icon d={ICONS.session} size={22} />
        <span className="lbl">{copy.shell.tabSessions}</span>
      </button>
      <a
        className={cls("chats")}
        href={unplaced ? paths.home() : paths.chat(firstOrg)}
        aria-current={active === "chats" ? "page" : undefined}
      >
        <Icon d={ICONS.chat} size={22} />
        <span className="lbl">{copy.shell.tabChats}</span>
        <Count n={mentions} title={copy.shell.mentionsWaiting(mentions)} />
      </a>
      <a
        className={cls("approvals")}
        href={paths.approvals()}
        aria-current={active === "approvals" ? "page" : undefined}
      >
        <Icon d={ICONS.approve} size={22} />
        <span className="lbl">{copy.shell.tabApprovals}</span>
        <Count n={needsYou} title={copy.shell.needsYou(needsYou)} />
      </a>
      <a
        className={cls("me")}
        href={paths.settings()}
        aria-current={active === "me" ? "page" : undefined}
      >
        <Icon d={ICONS.person} size={22} />
        <span className="lbl">{copy.shell.tabMe}</span>
      </a>
    </nav>
  );
}

// ---- the phone drawer's state, shared by every Shell --------------------------------------------
let navIsOpen = false;
let navRouteKey: string | null = null;
const navListeners = new Set<() => void>();
function subscribeNav(fn: () => void): () => void {
  navListeners.add(fn);
  return () => navListeners.delete(fn);
}
function readNav(): boolean {
  return navIsOpen;
}
function setNav(open: boolean): void {
  if (navIsOpen === open) return;
  navIsOpen = open;
  for (const fn of navListeners) fn();
}

/** j/k: the session above or below the current one in the sidebar, wrapping at the ends. */
function stepTo(delta: 1 | -1): void {
  const current = location.hash.split("?")[0] ?? "";
  const href = stepSession(sidebarSessionHrefs(), current, delta);
  if (!href) return;
  navigate(href);
  focusSoon(`.sidebar a[href="${href}"]`);
}
