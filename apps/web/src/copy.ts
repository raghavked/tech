/**
 * Every user-facing string of the web app, in Henosis's voice (docs/15_copy.md): calm, specific,
 * no AI-speak. Views import `copy` and never carry a literal of their own. Strings that take
 * data are functions, so word order and plurals live here too.
 *
 * Grouped by surface: shell (sidebar, account), home, session (top row, stream, steps,
 * approvals, composer, details drawer), project, team, notify (browser notifications) and the
 * five status words.
 */

import { DEFAULT_RATING } from "@henosis/protocol";

/** "1 approval" / "3 approvals". */
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

/** "1,800 tokens", with the thousands separated the same way everywhere. */
export const tokens = (n: number): string => `${n.toLocaleString("en-US")} tokens`;

/**
 * "1 of 2" while the count is within what the rule asks for, and the count alone past it ("3"),
 * so a tally never reads "3 of 2 raters".
 */
export const countOf = (count: number, min: number): string =>
  count > min ? String(count) : `${count} of ${min}`;

/** A rating average with at most one decimal: 4, 4.5, 4.3. */
export const average = (n: number): string => String(Math.round(n * 10) / 10);

/** "Bo", "Bo and Cy", "Bo, Cy and Dee": names in a sentence. */
export const list = (names: readonly string[]): string =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/**
 * The one cast (SYSTEM.md, the cast rule): every example, fixture, preview and board uses these
 * four people, in this order, and an agent is "X's agent". Ids match the e2e identities.
 */
export const cast = {
  ana: { id: "ana", name: "Ana Moreau", short: "Ana" },
  bo: { id: "bo", name: "Bo Lindqvist", short: "Bo" },
  cy: { id: "cy", name: "Cy Okafor", short: "Cy" },
  dee: { id: "dee", name: "Dee", short: "Dee" },
} as const;

/** The rating a plain Approve carries under a release gate: the product's default, one value for the app and Slack. */
export { DEFAULT_RATING };

/**
 * The five words of the rating scale, one per star (rating-control): the word says what the pick
 * does and doubles as the star's accessible name ("4 of 5, Good").
 */
export const RATING_WORDS = ["Not yet", "Risky", "Fine", "Good", "Ship it"] as const;

const NUMBER_WORDS = [
  "no",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

/**
 * The kernel's refusals a person can meet in a session, in the product's words (`copy.refusal`).
 * Keyed by the kernel's message, which is all the server sends.
 */
const REFUSALS: Record<string, string> = {
  "branch names are lowercase, alphanumerics plus ._/-":
    "A branch name starts with a lowercase letter or a digit, then lowercase letters, digits and . _ / - only.",
  "forking requires contributor or above": "Forking needs a contributor or above.",
  "merging requires the driver or an owner": "Uniting needs the driver or an owner.",
  "only the driver or an owner can hand off": "Only the driver or an owner can hand off.",
  "approval already decided": "That approval is already decided.",
  "no pending handoff": "That handoff is no longer waiting.",
  "handoff is addressed to someone else": "That handoff is offered to someone else.",
  "only the author or an owner can withdraw":
    "Only the author or an owner can withdraw a direction.",
  "join first": "Join the session first.",
};

/** "five" for 5 and "12" past ten; capitalised when it starts the sentence. */
export const numberWords = (n: number, capital = false): string => {
  const w = NUMBER_WORDS[n] ?? String(n);
  return capital ? w.charAt(0).toUpperCase() + w.slice(1) : w;
};

/** The five status words, the same everywhere (sidebar dot, top row, fleet rows, Slack). */
export const status = {
  running: "Running",
  awaiting_approval: "Awaiting approval",
  blocked: "Blocked",
  paused: "Paused",
  idle: "Idle",
  cancelled: "Cancelled",
  closed: "Closed",
  offline: "Offline",
} as const;

export const copy = {
  product: "Henosis",
  loading: "Loading…",
  roles: { driving: "driving", you: "you" },

  /**
   * Copy for the waits (loading-screens, MOTION.md §5.6): one sentence, present tense, names who
   * and what, never "loading"; counts, not bars; after 8 s a cause, after 30 s one action.
   */
  wait: {
    launch: "Opening the circle.",
    launchSlow: (version?: string) => (version ? `Still opening. ${version}` : "Still opening."),
    connecting: (where: string) => `Connecting to ${where}.`,
    serverSlow: "The server is slow to answer.",
    tryAgain: "Try again",
    joining: (names: readonly string[], where: string) =>
      names.length ? `Joining ${list(names)} in ${where}.` : `Joining ${where}.`,
    folded: (n: number, total: number | null) =>
      total === null
        ? `${n.toLocaleString("en-US")} events folded so far`
        : `${n.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} events folded`,
    longSession: "A long session; the count keeps moving.",
    openReplay: "Open the replay",
    reconnecting: (driver: string | null) =>
      driver ? `Reconnecting · ${driver} still has the baton.` : "Reconnecting.",
    /** "Reconnecting · attempt 3 · again in 4s · the stream is as of 14:02" */
    reconnectLine: (attempt: number | null, inSeconds: number | null, asOf: string | null) =>
      [
        "Reconnecting",
        attempt !== null ? `attempt ${attempt}` : null,
        inSeconds !== null ? `again in ${inSeconds}s` : null,
        asOf ? `the stream is as of ${asOf}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    offlineCause: "Offline. Open the last brief?",
    openBrief: "Open the last brief",
    tryNow: "Try now",
    /** The toast once a dropped socket is back: "Back after 3 tries · the stream caught up". */
    backAfter: (tries: number, caughtUp: boolean) =>
      `Back after ${plural(tries, "try", "tries")}${caughtUp ? " · the stream caught up" : ""}`,
    project: (name: string, inCount: number | null, of: number | null) =>
      inCount !== null && of !== null
        ? `Opening ${name}. ${inCount} of ${of} sessions in`
        : `Opening ${name}.`,
    notAnswering: (n: number) => `${plural(n, "session")} ${n === 1 ? "is" : "are"} not answering.`,
    longOp: (agent: string, what: string) => `${agent} is ${what}. About a minute.`,
    longer: "Longer than expected",
    watchTests: "Watch tests",
    failed: (where: string) => `Could not join ${where}.`,
    composerMuted: "You can type once the history is in.",
    inbox: "Opening your inbox.",
    team: (name: string) => `Opening ${name}.`,
    page: "Opening the page.",
    rows: "The rows are on their way.",
    sendingVote: "Sending your vote.",
    tidying: (org: string) => `Tidying ${org}'s memory.`,
  },

  /** The joining line (welcome-agent, members-drawer, MOTION.md §7): the same sentence for a person, an agent or a session. */
  join: {
    line: (name: string) => `${name} joins the circle.`,
    /** The toast on navy: the same sentence. */
    toast: (name: string) => `${name} joins the circle.`,
  },

  /** The rating scale (rating-control): five words, one accessible name, the number the button sends. */
  rating: {
    words: RATING_WORDS,
    word: (n: number) => RATING_WORDS[Math.min(5, Math.max(1, n)) - 1] ?? "",
    /** "4 of 5, Good": the star's accessible name. */
    name: (n: number) => `${n} of 5, ${RATING_WORDS[n - 1] ?? ""}`,
    yourRating: "Your rating",
    ratePlan: "Rate the plan",
    cleared: "No rating",
    /** Under the dial: the keys that turn it, and the same for a finger. */
    keys: "← → move · space picks · 1–5",
    keysClear: "← → move · space picks · 1–5 · 0 clears",
    touch: "turn the hand, or tap a word",
    /** The notch's label on the rim: "bar 3.5". */
    bar: (bar: number) => `bar ${average(bar)}`,
    /** Beside the word while a stop is hovered or focused but not picked. */
    previewing: (n: number) => `${n} of 5 · preview`,
    clear: "clear",
    clearLabel: "Clear your rating",
    /** What the face draws, in words: the needle and the notch for a reader who cannot see them. */
    reads: (count: number, min: number, avg: number, bar: number) =>
      count
        ? `${countOf(count, min)} ratings are in at ${average(avg)} on average. The bar is ${average(bar)}.`
        : `No rating is in yet. The gate needs ${min} at ${average(bar)} or above.`,
  },

  shell: {
    menu: "Menu",
    closeMenu: "Close menu",
    sidebar: "Sidebar",
    newSession: "New session",
    searchSessions: "Search sessions",
    projects: "Projects",
    agents: "Agents",
    memory: "Memory",
    orgMemory: (org: string) => `${org} memory`,
    defaultTeam: "Default team",
    chats: "Chats",
    orgChats: (org: string) => `${org} chats`,
    newGroup: "New group",
    recents: "Recents",
    signIn: "Sign in",
    teamEmblem: "Team emblem",
    // the rail (design/henosis SCREENS.md §1)
    searchOrJump: "Search or jump to",
    newSessionKey: "New session · N",
    inbox: "Inbox",
    approvals: "Approvals",
    live: (n: number) => `${n} live`,
    overview: "Overview",
    groups: "Groups",
    collapse: "Collapse the rail · [",
    expand: "Expand the rail · ]",
    closeRail: "Close the rail",
    noAgents: "No agents running. Start a session and its card appears here.",
    crewOf: (names: string[]) =>
      names.length === 0
        ? ""
        : names.length === 1
          ? (names[0] ?? "")
          : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`,
    agentsOf: (n: number) => `${n} agent${n === 1 ? "" : "s"}`,
    crewsAndSolos: (crews: number, solos: number) =>
      [crews ? `${crews} crew${crews === 1 ? "" : "s"}` : "", solos ? `${solos} solo` : ""]
        .filter(Boolean)
        .join(" · "),
    driving: "driving",
    member: "member",
    /** The me row of a person who is in no workspace yet: a member of nothing. */
    noWorkspace: "No workspace yet",
    /** In more than one workspace: whose team a rail section is. */
    teamIn: (workspace: string, team: string) => `${workspace} · ${team}`,
    /** The rail could not read the sessions: not the same as there being none. */
    agentsUnread: "The sessions could not be read. The rail tries again in a moment.",
    noMatch: "No sessions match.",
    /** A council in the folded rail: the task, then where it stands. */
    councilTile: (task: string, standing: string) => `${task} · ${standing}`,
    /** The first stop on every page, for the keyboard. */
    skip: "Skip to content",
    /** The browser tab: the page's own title, then the product. */
    docTitle: (page: string) => (page ? `${page} · Henosis` : "Henosis"),
    broken: "Something went wrong",
    missingVoice: "one more voice",
    // the phone's frame (SCREENS.md §21): four tabs; the needs-you count on Approvals
    tabs: "Sections",
    tabSessions: "Sessions",
    tabChats: "Chats",
    tabApprovals: "Approvals",
    tabMe: "Me",
    needsYou: (n: number) => `${n} need${n === 1 ? "s" : ""} you`,
    mentionsWaiting: (n: number) =>
      `${n} mention${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} for you`,
  },

  account: {
    menu: "Account",
    theme: "Theme",
    themeAuto: "Auto",
    themeLight: "Light",
    themeDark: "Dark",
    notifications: "Notifications",
    notifyOn: "On while this tab is hidden",
    notifyOnDesktop: "On while Henosis is in the background",
    notifyBlocked: "Blocked by the browser",
    notifyUnsupported: "Not available here",
    notifyTurnOn: "Turn on",
    notifyShort: "on while hidden",
    calm: "Calm mode",
    on: "on",
    off: "off",
    teamLook: "Team look",
    shortcuts: "Shortcuts",
    settings: "Settings",
    session: "Session",
    exportMarkdown: "Export as markdown",
    changeIdentity: "Change identity",
    signOut: "Sign out",
  },

  /** Paper (print-export): the Export sheet, the two documents, the ledger's row grammar. */
  export: {
    title: "Export",
    close: "Close export",
    open: "Export or print…",
    openHint: "The session on paper: a document, the audit trail, or markdown.",
    document: "Document",
    doors: {
      session: {
        t: "Session as PDF",
        s: "The stream as a document, for people who were not in the room.",
      },
      audit: { t: "Audit trail", s: "Who planned, rated and approved what, one row per act." },
      markdown: { t: "Markdown", s: "For the PR, the wiki, the handoff." },
    },
    rows: (n: number) => `${n} ${n === 1 ? "row" : "rows"}`,
    markdownFile: "session.md",
    include: "Include",
    inc: {
      messages: "Messages, plan and ratings",
      steps: "Tool steps, folded",
      gates: "Release gates and unites",
      chat: "Team chat",
      chatWhy: "stays in the circle",
      branches: "Other branches",
      branchesWhy: "named where they were",
      masked: (n: number) => `· ${n} secret${n === 1 ? "" : "s"} masked`,
    },
    print: "Print or save as PDF",
    openMarkdown: "Open",
    download: "Download session.md",
    recorded: (who: string, doc: string) => `Recorded as an act: "${who} exported ${doc}."`,
    docWord: { session: "the session", audit: "the audit trail", markdown: "the markdown" },
    notRecorded: "Not recorded while the session is away.",
    preview: { session: "Session export", audit: "Audit trail", markdown: "Markdown" },
    kind: { session: "session", audit: "audit trail", markdown: "markdown" },
    wordmark: "Henosis",
    exportedBy: (when: string, who: string) => `exported ${when} by ${who}`,
    auditTitle: "Who planned, rated and approved what",
    columns: { seq: "Seq", who: "Who", did: "Did", evidence: "Evidence" },
    facts: {
      turns: "Turns",
      events: (n: number) => `${n} events`,
      tokens: "Tokens",
      ofBudget: (b: string) => `of ${b}`,
      noBudget: "no budget",
      plan: "Plan",
      stepsDone: "steps done",
      noPlan: "no plan",
      united: "United",
      none: "nothing yet",
    },
    counts: {
      planApproved: "Plan approved",
      yes: "yes",
      no: "—",
      gates: "Gates granted",
      ratings: "Ratings",
      unites: "Unites",
      tokens: "Tokens",
      people: "People · agents",
    },
    roles: { agent: "agent", kernel: "kernel", fleet: "fleet", lead: "lead", project: "project" },
    planFirst: "plan first",
    budget: (n: number) => `budget ${n.toLocaleString("en-US")}`,
    contentionPolicy: (p: string) => `contention ${p}`,
    // the ledger's row grammar: who · did · evidence
    opened: "Opened the session",
    joined: "Joined the circle",
    left: "Left the circle",
    madeRole: (who: string, role: string) => `Made ${who} ${role}`,
    steered: (scope: string) => `Steered ${scope}`,
    constrained: (scope: string) => `Constrained ${scope}`,
    paused: "Paused the agent",
    resumed: "Resumed the agent",
    cancelled: "Cancelled the turn",
    interrupt: "interrupt",
    withdrew: "Withdrew a direction",
    picked: "Picked a direction",
    replaced: "Wrote a new direction for both",
    setDirection: "Set a project direction",
    withdrewDirection: "Withdrew the project direction",
    finishedTurn: (n: number, steps: number, reason: string) =>
      `Finished turn ${n} · ${steps} tool step${steps === 1 ? "" : "s"}${reason === "done" ? "" : ` · ${reason}`}`,
    proposed: (steps: number, est: number) =>
      `Proposed a plan, ${steps} step${steps === 1 ? "" : "s"}, ${est.toLocaleString("en-US")} estimated`,
    ratedPlan: "Rated the plan",
    planDecided: { approved: "Plan approved", revise: "Revision asked", rejected: "Plan rejected" },
    planDecidedBy: {
      approved: "Approved the plan",
      revise: "Asked to revise the plan",
      rejected: "Rejected the plan",
    },
    finishedStep: (k: number, title: string) => `Finished step ${k} · ${title}`,
    askedGate: "Asked the release gate",
    askedApproval: "Asked for approval",
    approved: "Approved",
    denied: "Denied",
    denied2: "Denied by a vote",
    override: "decided alone",
    gateGranted: "Gate granted",
    approvalGranted: "Approval granted",
    waiting: "Waiting",
    fold: "✓ fold",
    offeredBaton: (to: string) => `Offered the baton to ${to}`,
    tookBaton: "Took the baton",
    declinedBaton: "Declined the baton",
    forked: (b: string, from: string) => `Forked ${b} from ${from}`,
    united: (src: string, base: string) => `United ${src} into ${base}`,
    conflicts: (n: number) => `${n} conflict${n === 1 ? "" : "s"}`,
    clean: "clean",
    refused: (path: string) => `Write refused: ${path}`,
    heldBy: (session: string) => `claim held by ${session}`,
    contention: (kind: string, resource: string, resolved: boolean) =>
      `${resolved ? "Resolved" : "Noticed"} a ${kind} contention on ${resource}`,
    saidToTeam: "Said to the team",
    exportedSession: "Exported the session, this page",
    exportedAudit: "Printed the audit trail, this page",
    thisPage: "this page",
    joinLine: (who: string, role: string) => `${who} joins the circle${role ? ` as ${role}` : ""}`,
    // what is left out says so
    chatStays: (n: number) => `Team chat, ${n} message${n === 1 ? "" : "s"}, stays in the circle.`,
    branchUnited: (b: string, seq: number) => `Branch ${b}, united at #${seq}, not printed.`,
    branchNotUnited: (b: string, seq: number | null) =>
      `Branch ${b}${seq === null ? "" : `, forked at #${seq}`}, never united, not printed.`,
    stepsFolded: (n: number) =>
      `${n} tool step${n === 1 ? "" : "s"} folded to one line each; the full text is in the log.`,
    // the verify line and the signature, on both documents
    verify: "Replays to the same hash.",
    verifyCommand: (id: string, hash: string) => `henosis verify sessions/${id}/log.json → ${hash}`,
    sealed: (events: number, masked: number) =>
      `Sealed by the log: ${events} event${events === 1 ? "" : "s"}, ${masked} masked · nothing on this page needs Henosis to read`,
    head: "head",
    sha: "sha256",
    masked: (n: number) => `${n} masked`,
    unrated: "a voice, unrated",
    turnMeta: (turn: number, step: { k: number; m: number } | null) =>
      `turn ${turn}${step ? ` · step ${step.k} of ${step.m}` : ""}`,
    estOf: (used: string, est: string) => `${used} / ~${est}`,
  },

  home: {
    title: "Home",
    heroTitle: "Many hands, one team. One holds the baton at a time.",
    heroLine: "Watch the course, redirect, hand off.",
    needsIdentity: "Pick an identity to open that page.",
    signedInAs: (name: string) => `Signed in as ${name}`,
    unknownToServer: " · unknown to the server; first in owns a session",
    change: "Change",
    yourName: "Your name",
    userId: "User id",
    userIdHint: "as in users.json",
    token: "Token (optional)",
    tokenHint: "only if the server requires one",
    continue: "Continue",
    needName: "Enter your name.",
    needUserId: "Enter a user id.",
    cancel: "Cancel",
    projects: "Projects",
    meFailed: (error: string) => `Could not load /api/me: ${error}`,
    noProjects: "No projects for you yet. Ask a lead to add you.",
    open: "Open",
    teamOverview: "team overview",
    project: "Project",
    sessionId: "Session id",
    sessionIdHint: "Open a session by id",
    openSession: "Open session",
    planFirst: "Plan first",
    planFirstHint: "The agent proposes a plan; the team rates it before any work",
    tokenBudget: "Token budget",
    tokenBudgetHint: "tokens, optional",
    // Identity (auth.ts): single sign-on in oidc mode.
    continueWith: (provider: string) => `Continue with ${provider}`,
    ssoLine: (provider: string) => `Your team signs in through ${provider}.`,
    ssoObserver: " · known to the provider, not yet to a team; ask a lead to add you",
    signingIn: "Signing you in…",
    signInFailed: (error: string) => `Could not sign you in: ${error}`,
    signedOut: "Your sign-in ended; continue to pick up where you were.",
    tryAgain: "Try again",
    signOut: "Sign out",
    // Supabase Auth (supabase.ts): an email, then the code it receives.
    email: "Email",
    emailLine: "Sign in with your email; we send a one-time code.",
    sendCode: "Send a code",
    codeSent: (email: string) =>
      `We sent a six-digit code to ${email}. Enter it here, or open the link in the same mail.`,
    code: "Code",
    codeHint: "six digits",
    signIn: "Sign in",
    otherEmail: "Use another email",
  },

  /**
   * Workspaces: a company's own space on the server, its people and invitations, and the
   * model key it brings (bring your own key).
   */
  workspace: {
    /** What a write says when the server did not answer at all (a browser says "Failed to fetch"). */
    unreachable: "The server could not be reached. Try again.",
    step: "Your workspace",
    createLine:
      "A workspace is your company's own space: its people, its projects and its model key. Nobody outside it can see in.",
    name: "Workspace name",
    nameHint: "Your company or team",
    create: "Create workspace",
    creating: "Creating",
    invited: "Invited by someone? Open the link they sent and you are in.",
    nameMissing: "Give the workspace a name.",
    /** The first run's third step while the person is in no workspace. */
    sessionLater: "Sessions open here once you have a workspace.",
    created: (name: string) => `${name} is ready. You are its admin.`,
    section: (name: string) => `Workspace · ${name}`,
    rename: "Rename",
    save: "Save",
    cancel: "Cancel",
    nameRow: "Name",
    youAre: (role: "admin" | "member") =>
      role === "admin" ? "You are an admin" : "You are a member",
    // The model key
    modelTitle: "Model key",
    demoLine:
      "Agents here run the demo model, which only acts out a session. Connect your company's Anthropic key and every agent in this workspace runs on it.",
    demoMember: (name: string) =>
      `Agents here run the demo model. An admin of ${name} can connect the workspace's own key.`,
    keyLabel: "Anthropic API key",
    keyHint: "sk-ant-…",
    keyPromise:
      "The key is checked with Anthropic, sealed on the server, and never shown again. Usage is billed by Anthropic to the key's owner, not by Henosis.",
    connect: "Connect key",
    connecting: "Checking with Anthropic",
    connected: (last4: string) => `Connected · key ending ${last4}`,
    /** What a member who does not manage the key reads: that there is one, not which. */
    connectedPlain: "Connected",
    connectedBy: (who: string, when: string) => `Added by ${who} on ${when}`,
    working: "Working",
    /** A key kept on a server whose provider calls are switched off: stored, never asked about. */
    unchecked: "Kept, not checked",
    refused: "Refused by Anthropic",
    refusedLine:
      "Anthropic turned this key down. Replace it, or check it again if you fixed it there.",
    unreadable: "Reconnect needed",
    unreadableLine:
      "This server can no longer open the key it kept, so agents run the demo model. Connect the key again.",
    offlineLine:
      "The key is kept, but this server has provider calls switched off, so agents still run the demo model.",
    serverLine: (model: string) =>
      `Agents here run on the server owner's model (${model}). Connect a key to run this workspace on its own.`,
    noStorage: "This server cannot keep keys yet. Whoever runs it sets HENOSIS_KEYS_SECRET first.",
    check: "Check",
    checked: "The key works.",
    checkedOffline: "Provider calls are switched off here, so the key was not checked.",
    replace: "Replace",
    disconnect: "Disconnect",
    disconnectAsk: "Disconnect the key? Agents in this workspace go back to the demo model.",
    disconnectYes: "Disconnect",
    keep: "Keep it",
    modelRow: "Model",
    modelDetail: "What agents run on unless their own profile names another",
    modelDefault: (id: string) => `Anthropic's default (${id})`,
    runsOn: (id: string) => `Runs on ${id}`,
    // People
    membersTitle: "People",
    you: "you",
    admin: "Admin",
    member: "Member",
    roleOf: (name: string) => `Role of ${name}`,
    remove: "Remove",
    removeAsk: (name: string) => `Remove ${name} from the workspace?`,
    leave: "Leave workspace",
    leaveAsk: "Leave this workspace? You will need a new invitation to come back.",
    // Invitations
    inviteTitle: "Invite",
    inviteLine: "Make a link and send it yourself. It works for 14 days.",
    inviteEmail: "Their email (optional)",
    inviteEmailHint: "only this address can use the link",
    inviteRole: "Invite as",
    inviteCreate: "Create invitation link",
    inviteReady: "Copy this link now. It is not shown again.",
    inviteOpenNote: "Anyone with this link can join until it expires or you withdraw it.",
    inviteEmailNote: (email: string) => `Only ${email} can use it, once.`,
    copyLink: "Copy link",
    copied: "Link copied",
    invitesOpen: "Invitations",
    inviteFor: (email: string | null) => email ?? "Anyone with the link",
    inviteState: (state: "open" | "used" | "expired" | "revoked", expires: string) =>
      state === "open"
        ? `Open until ${expires}`
        : state === "used"
          ? "Used"
          : state === "expired"
            ? "Expired"
            : "Withdrawn",
    withdraw: "Withdraw",
    /** Under an open invitation: when it was made and how often it was used, to tell two apart. */
    inviteMade: (when: string, uses: number) =>
      `Made ${when} · ${uses === 0 ? "not used yet" : `used ${uses} time${uses === 1 ? "" : "s"}`}`,
    withdrawOne: (who: string, when: string) => `Withdraw · ${who}, made ${when}`,
    // Projects
    projectsTitle: "Projects",
    projectName: "Project name",
    addProject: "Add project",
    inTeam: (team: string) => `in ${team}`,
    // The join page
    joinTitle: "Join a workspace",
    joinAsk: (name: string) => `Join ${name}?`,
    joinLine: (by: string | null, role: "admin" | "member") =>
      `${by ? `${by} invited you` : "You were invited"} as ${role === "admin" ? "an admin" : "a member"}.`,
    joinEmail: (email: string) => `This invitation is for ${email}.`,
    join: "Join",
    joining: "Joining",
    joinMember: (name: string) => `You are already in ${name}.`,
    open: "Open workspace",
    joinGone: (state: "used" | "expired" | "revoked") =>
      state === "expired"
        ? "This invitation has expired. Ask for a new one."
        : state === "used"
          ? "This invitation was already used."
          : "This invitation was withdrawn.",
    joinMissing: "This invitation does not exist. Check the link, or ask for a new one.",
    /** The lookup got no answer, or a failing one: the link itself may be fine. */
    joinUnreachable: "The server could not be reached, so the invitation was not read. Try again.",
    tryAgain: "Try again",
    /** An invitation made for another address, read by someone it is not for. */
    joinNotYou: (email: string) =>
      `This invitation is for ${email}. Sign in with that address to accept it.`,
    joinSignIn: "Sign in to accept the invitation.",
    // A link into a workspace the person is not in
    notYoursTitle: "Not in your workspaces",
    notYoursLine:
      "This link leads into a workspace you are not in. If someone shared it with you, ask them for an invitation.",
    // The quiet line under the top row
    noticeAdmin: "Agents in this workspace run the demo model.",
    noticeConnect: "Connect your key",
    noticeMember: "Agents here run the demo model until an admin connects the workspace's key.",
    /** Provider calls are switched off on the server: no key changes what the agents run on. */
    noticeOffline: "Agents here run the demo model: this server has provider calls switched off.",
    noticeRefused: "The workspace's model key was refused by Anthropic.",
    noticeUnreadable: "The workspace's model key has to be connected again.",
    noticeFix: "Replace it",
    dismiss: "Dismiss",
  },

  session: {
    joining: "Joining…",
    connecting: "Connecting…",
    /** The toast when a live socket closes. */
    connectionLost: "Connection lost",
    reconnecting: "Reconnecting…",
    /** " · as of 14:02": stamped on presence while the socket is away (error-states). */
    asOf: (clock: string | null) => (clock ? ` · as of ${clock}` : ""),
    present: (names: string[]) => `Present: ${names.join(", ")}`,
    avatarTitle: (name: string, role: string, driving: boolean) =>
      `${name} · ${role}${driving ? " · driving" : ""}`,
    more: (n: number) => `+${n}`,
    presentSummary: (summary: string) => `Present: ${summary}`,
    writing: " · writing",
    share: "Share",
    copied: "Copied",
    details: "Details",
    team: "Team",
    teamTitle: (n: number) => `Team · ${plural(n, "person", "people")} here`,
    /** The title row's pill: "Team · with Bo", "Solo". */
    teamWith: (names: string[]) => (names.length ? `Team · with ${names.join(", ")}` : "Team"),
    solo: "Solo",
    /** The phone subtitle's tail: who drives. */
    drives: (who: string | null) => (who ? `${who} drives` : "nobody drives"),
    tokensTitle: "Tokens spent of the budget",
    theAgent: "The agent",
    copyLink: "Copy this link",
    linkCopied: "Link copied",
    copyFailed: "Could not copy the link",
  },

  stream: {
    label: "Conversation",
    empty: "Set a goal to start the agent.",
    note: "note",
    interrupt: "interrupt",
    goal: "Goal",
    toTheTeam: "to the team",
    turn: (n: number) => `turn ${n}`,
    stepOf: (k: number, m: number) => `step ${k} of ${m}`,
    youAreHere: "you are here",
    joinsTheCircle: "joins the circle",
    /** The result line that took a notice's buttons: one message, edited in place. */
    edited: "(edited)",
    /** The seal pressed on a decision that landed: one word set, one seal per screen. */
    seal: { united: "United", approved: "Approved", denied: "Denied", returned: "Returned" },
    sealLabel: (word: string, when: string) => `${word}, ${when}`,
    asRole: (role: string) => `as ${role}`,
    asAgent: "an agent",
    contention: "Two directions",
    yours: "yours",
    baton: "The baton",
    acceptMeans:
      "Accept and you drive this session; the agent keeps its plan and its claims. Decline and nothing changes.",
    turnEnded: (turn: number, reason: string, summary: string | undefined) =>
      `Turn ${turn} ${reason}${summary ? ` · ${summary}` : ""}`,
    projectDirection: (who: string, text: string) => `${who} set a project direction: ${text}`,
    picked: (who: string) => `${who} picked a direction`,
    withdrew: (who: string) => `${who} withdrew a directive`,
    offered: (who: string, to: string) => `${who} offers the baton to ${to}`,
    hasTheBaton: (who: string) => `${who} has the baton`,
    declined: (who: string) => `${who} declined the baton`,
    left: (who: string) => `${who} left`,
    roleChanged: (who: string, role: string) => `${who} is now ${role}`,
    checkpoint: (label: string) => `Checkpoint ${label}`,
    forked: (branch: string, from: string) => `Branch ${branch} forked from ${from}`,
    folded: (source: string, base: string, conflicts: number) =>
      `United ${source} into ${base}${conflicts ? ` · ${plural(conflicts, "conflict")}` : ""}`,
    writeRefused: (path: string, holder: string) => `Write to ${path} refused: held by ${holder}`,
    fleetContention: (kind: string, resource: string, others: string[], resolved: boolean) =>
      `${resolved ? "Resolved: " : "Fleet contention: "}${kind} on ${resource} with ${others.join(", ") || "another session"}`,
    /** "Two directions for <b>scope</b>. The agent holds this scope until you pick one." */
    contentionBefore: "Two directions for ",
    contentionAfter: ". The agent holds this scope until ",
    youPick: "you pick one",
    theyPick: (who: string) => `${who} picks one`,
    pick: "Pick",
    withdraw: "Withdraw",
    offeredYou: (who: string) => `${who} offers you the baton.`,
    accept: "Accept",
    decline: "Decline",
    /** The decision as a line in the stream; the note typed with it rides along and outlives the card. */
    planDecided: (who: string, status: "approved" | "revise" | "rejected", note = "") =>
      `${
        status === "approved"
          ? `${who} approved the plan`
          : status === "revise"
            ? `${who} asked for a revised plan`
            : `${who} rejected the plan`
      }${note.trim() ? `: ${note.trim()}` : ""}`,
  },

  /** Plan first: the card in the stream, its ratings and the words around it. */
  plan: {
    title: "Plan",
    heading: (n: number) => `Plan · ${plural(n, "step")}`,
    proposedOn: (turn: number) => `proposed on turn ${turn}`,
    status: {
      proposed: "Waiting for ratings",
      approved: "Approved",
      revise: "Revision asked",
      rejected: "Rejected",
      done: "Done",
    },
    /** The same states as one lowercase word for the progress line. */
    statusWord: {
      proposed: "waiting",
      approved: "approved",
      revise: "revision asked",
      rejected: "rejected",
      done: "done",
    },
    stepStatus: { pending: "pending", running: "running", done: "done" },
    est: (n: number) => `~${n.toLocaleString("en-US")}`,
    used: (n: number) => `${n.toLocaleString("en-US")} used`,
    usedWord: "used",
    /**
     * Under the meter. "used by the steps" because the token chip counts the whole session (the
     * turn that wrote the plan too), in the same measure: input and output, never the cache.
     */
    totals: (est: number, used: number, budget: number | null) =>
      `${tokens(est)} estimated${used ? ` · ${tokens(used)} used by the steps` : ""}${
        budget ? ` · budget ${tokens(budget)}` : ""
      }`,
    yourRating: "Your rating",
    rate: (n: number) => `Rate ${n} of 5`,
    noteHint: "A note with your rating (optional)",
    /** "1 of 2 ratings · 3 average · waiting"; past the minimum the count stands alone. */
    progress: (count: number, min: number, avg: number, status: string) =>
      `${countOf(count, min)} ratings${count ? ` · ${average(avg)} average` : ""} · ${status}`,
    needs: (min: number, bar: number) => `needs ${min} at ${average(bar)}+`,
    rated: (who: string, rating: number) => `${who} rated it ${rating}`,
    approveNow: "Approve now",
    askRevise: "Ask to revise",
    reject: "Reject",
    decisionHint: "A note with your decision (optional)",
    decidedBy: (who: string) => `by ${who}`,
    byPolicy: "by the team's ratings",
    replaced: "Replaced by a newer plan.",
    planning: "Planning",
    waits: "The plan waits for ratings",
    waitingFor: "ratings on the plan",
    /** "3,640 · so far" beside a running step. */
    soFar: (n: string) => `${n} · so far`,
    waitsAtGate: "irreversible · waits at the release gate",
    waitsBelow: "irreversible · waits at the gate below",
    ofBudget: (used: string, budget: string) => `${used} of ${budget}`,
    usedOfEst: (used: string, est: string) => `${used} of ~${est}`,
    ratedIt: "rated it",
    approveMeans:
      "Approve now overrides the ratings; the agent starts at step 1. Until then every tool above read is refused.",
    reviseMeans:
      "Ask to revise stops the agent after this step and brings a new plan that supersedes this one.",
  },

  /**
   * What a tool call does, in words: `ask` for the approval sentence, `doing`/`done` for the
   * step, and `tried` for a step that did not happen (denied, refused or failed), which must
   * never read as done: "Deploy to production · denied", not "Deployed to production".
   */
  steps: {
    read: (p: string) => ({
      ask: `read ${p}`,
      doing: `Reading ${p}`,
      done: `Read ${p}`,
      tried: `Read ${p}`,
    }),
    write: (p: string) => ({
      ask: `write ${p}`,
      doing: `Writing ${p}`,
      done: `Wrote ${p}`,
      tried: `Write ${p}`,
    }),
    delete: (p: string) => ({
      ask: `delete ${p}`,
      doing: `Deleting ${p}`,
      done: `Deleted ${p}`,
      tried: `Delete ${p}`,
    }),
    list: {
      ask: "list the workspace",
      doing: "Listing files",
      done: "Listed files",
      tried: "List files",
    },
    shell: (cmd: string) => ({
      ask: `run \`${cmd}\``,
      doing: `Running shell: ${cmd}`,
      done: `Ran shell: ${cmd}`,
      tried: `Run shell: ${cmd}`,
    }),
    deploy: (env: string) => ({
      ask: `deploy to ${env}`,
      doing: `Deploying to ${env}`,
      done: `Deployed to ${env}`,
      tried: `Deploy to ${env}`,
    }),
    remember: (key: string) => ({
      ask: `remember ${key}`,
      doing: `Remembering ${key}`,
      done: `Remembered ${key}`,
      tried: `Remember ${key}`,
    }),
    recall: {
      ask: "recall team memory",
      doing: "Recalling memory",
      done: "Recalled memory",
      tried: "Recall memory",
    },
    claim: { ask: "claim a resource", doing: "Claiming", done: "Claimed", tried: "Claim" },
    release: { ask: "release a claim", doing: "Releasing", done: "Released", tried: "Release" },
    propose: {
      ask: "propose a plan",
      doing: "Proposing a plan",
      done: "Proposed a plan",
      tried: "Propose a plan",
    },
    planStep: (id: string) => ({
      ask: `start step ${id}`,
      doing: `Moving to step ${id}`,
      done: `Moved to step ${id}`,
      tried: `Move to step ${id}`,
    }),
    other: (name: string, args: string) => ({
      ask: `${name} ${args}`,
      doing: name,
      done: name,
      tried: name,
    }),
    exitOk: " · exit 0",
    failed: " · failed",
    now: "now",
    waiting: "waiting",
    held: "held for approval",
    heldAtGate: "held at the release gate",
    /**
     * The mono result at the right of a finished step. One that did not happen says why: the
     * team denied it, a rule refused it (the plan is not approved, another session holds the
     * file), or the tool itself failed.
     */
    result: {
      exitOk: "exit 0",
      failed: "failed",
      denied: "denied",
      refused: "refused",
      lines: (n: number) => `${n} line${n === 1 ? "" : "s"}`,
      written: "written",
      deleted: "deleted",
      deployed: "deployed",
      kept: "kept",
      done: "done",
    },
  },

  approval: {
    approved: "Approved",
    granted: "Granted",
    denied: "Denied",
    label: "Approval",
    kicker: "Approval",
    gateKicker: "Release gate",
    stepKicker: (k: number, m: number) => `step ${k} of ${m}`,
    theGate: "The release gate.",
    wantsTo: "The agent wants to ",
    wants: (ask: string, risk: string, rule: string) =>
      `The agent wants to ${ask} (${risk}); needs ${rule}.`,
    needs: (rule: string) => `needs ${rule}`,
    vote: (who: string, approve: boolean, rating: number | null = null) =>
      `${who} ${approve ? "approved" : "denied"}${rating ? ` · ${rating} of 5` : ""}`,
    /** The vote without the name: "approved · 3 of 5", "denied". */
    voted: (approve: boolean, rating: number | null) =>
      `${approve ? "approved" : "denied"}${rating ? ` · ${rating} of 5` : ""}`,
    voice: "a voice, not a vote",
    voiceHint: "Your vote is a voice here; the rule counts contributors and above.",
    youCan: (name: string) => `You can approve, ${name}`,
    ratingNow: "rating now",
    notYet: "not yet",
    approve: "Approve",
    deny: "Deny",
    releaseGate: "Release gate",
    /** The chip in the top row once the pending gate has scrolled out of view; the number precedes it. */
    waitsForYou: (n: number) => (n === 1 ? "waits for you" : "wait for you"),
    /** A release gate: how many rated approvals there are against the rule's minimum. */
    progress: (count: number, min: number, avg: number) =>
      `${countOf(count, min)} raters${count ? ` · ${average(avg)} average` : ""}`,
    /** "Approve with 4": the button carries the number it sends, set in mono after these words. */
    approveWithLead: "Approve with",
    /** The hint beside it while nothing is picked: "4 if you leave it". */
    ifYouLeaveIt: (n: number) => `${n} if you leave it`,
    rateHint: `Rate it before you approve; ${DEFAULT_RATING} if you leave it`,
    picked: (n: number) => `${n} of 5`,
    /** The hint beside the button once a stop is picked: "4 of 5 · Good". */
    pickedWord: (n: number) => `${n} of 5 · ${RATING_WORDS[n - 1] ?? ""}`,
    /** Beside the word once your rating is in. */
    sent: (n: number) => `${n} of 5 · sent`,
    /**
     * What the dial reads beside it, in the tally's arithmetic: "With your 4 the average is 4.3:
     * the gate opens." The number and the average are set by the view between these parts.
     */
    reading: {
      withYour: "With your",
      plain: "A plain Approve sends",
      yours: "Your",
      isIn: " is in; the average is",
      is: " the average is",
      wouldBe: "; the average would be",
      opens: ": the gate opens.",
      under: (bar: number) => `: under the bar of ${average(bar)}.`,
      more: (n: number) =>
        `; ${n === 1 ? "one more rating is" : `${n} more ratings are`} still needed.`,
    },
    /** The lowest pick of yours that opens the gate. */
    lowestOpens: (lo: number) =>
      lo <= 1
        ? "Any rating opens it; only a deny holds it."
        : lo >= 5
          ? "A 5 opens it; a 4 holds it."
          : `A ${lo} or above opens it; a ${lo - 1} holds it.`,
    noneOpens: "No rating of yours can lift the average to the bar.",
    yoursDecides: "Your rating decides it.",
    waiting: "waiting",
    ratersWord: "raters",
    ratingsIn: "Ratings in",
    changeToDeny: "Change to deny",
    yourVoteIn: (approve: boolean, rating: number | null) =>
      `Your ${approve ? "approval" : "deny"} is in${rating ? ` · ${rating} of 5` : ""}.`,
    ofRaters: (min: number) => `of ${min} raters`,
    average: "average",
    noneYet: "no rating yet",
    oneMore: (n: number, r: number) =>
      `${n === 1 ? "One" : n} more rating${n === 1 ? "" : "s"} at ${r} or above grants it.`,
    lifts: (r: number) => `The average is under the bar; one more at ${r} or above lifts it.`,
    cannotLift: (n: number) =>
      `${n === 1 ? "One" : n} more rating${n === 1 ? "" : "s"} cannot lift the average to the bar alone.`,
    anyDeny: "Any deny holds it.",
    gateSummary: (count: number, avg: string) => ` · ${count} of ${count} · ${avg} average`,
    keyApprove: "approve",
    keyDeny: "deny",
    keyRate: "rate",
    noteHint: "A note with your vote (optional)",
    approveRated: (action: string, risk: string) => `Approve ${action} (${risk}) with a rating`,
    ratePrompt: "Rate it 1 to 5 (Enter for 4)",
  },

  composer: {
    label: "Steer the agent",
    labelTeam: "Say to the team",
    sendTo: "Send to",
    toAgent: "Agent",
    toTeam: "Team",
    placeholderTeam: "Say something to the people in this session",
    directive: "Directive",
    placeholder: "Steer the agent",
    placeholderFor: (mode: string) => `Send "${mode}"`,
    modeAndScope: "Mode and scope",
    send: "Send",
    mode: "Mode",
    scope: "Scope",
    scopeDefault: "goal",
    interruptNow: "Interrupt now",
    showQueue: "Show queue",
    queued: "Queued · will send when back online",
    queueLabel: "Queued messages",
    nothingQueued: "Nothing queued.",
    unqueue: "Remove from queue",
    viewingPast: "Viewing the past · ",
    returnToNow: "Return to now",
    toSteer: " to steer the agent",
    nothingSent: "Nothing is sent while you look back",
    reconnecting: "Reconnecting · ",
    planWaits: "The plan waits for ratings",
    sendTeam: "Send to the team",
    keysLive: "Keys live",
    typing: "Typing",
    /** desktop-compact: the hint names the platform's keys (⌘K / Ctrl K) and, in the shell, what closing does. */
    hint: (name: string, role: string, driving: boolean, keys = "? for shortcuts", closing = "") =>
      `Enter to send · Shift+Enter for a new line · ${keys} · as ${name}, ${role}${driving ? ", driving" : ""}${closing}`,
    keys: (palette: string, help: string) => `${palette} for commands · ${help} for shortcuts`,
    closesToTray: (apple: boolean) =>
      apple ? " · the window closes into the tray" : " · closing hides to the tray",
    hintTeam: (name: string) =>
      `Enter to say it · kept in the session log, never sent to the agent · as ${name}`,
    hintPlan: (name: string, role: string, driving: boolean) =>
      `Every tool call above read is refused until the plan is approved · as ${name}, ${role}${driving ? ", driving" : ""}`,
    hintLive: (doing: string) =>
      `The agent is ${doing.charAt(0).toLowerCase()}${doing.slice(1)} · what you send now reaches it when the step ends`,
    /**
     * The composer's promise under a dead socket (error-states, Decision 4): the chip says
     * exactly what the queue does. Nothing is sent by itself; what was typed is kept here, in
     * order, and goes out when the person presses Resend once they are back.
     */
    held: "Not sent · kept here until you are back",
    heldCount: (n: number) => `${n} not sent · kept here`,
    resend: "Resend",
    resendWhenBack: "Resend once you are back",
    showHeld: "Show what is kept",
    heldHere: "Kept here",
    heldEmpty: "Nothing kept.",
    heldRemove: "Remove from what is kept",
    heldFoot: "Sent in order when you press Resend; nothing is sent twice.",
    /**
     * The baton lane across the top of the composer (stream/BatonLane.tsx). A null name is the
     * reader: the sentence turns to "you". The lane's label, Decline and the driver's sentence
     * are the stream's own (`stream.baton`, `stream.decline`, `stream.hasTheBaton`).
     */
    baton: {
      take: "Take the baton",
      handOffTo: (who: string) => `Hand off to ${who}`,
      you: "You",
      youHave: "You have the baton",
      /** After who has it, for the person who may pass it on; the lane drops it when short of room. */
      pick: "pick a seat to hand off",
      /**
       * An owner who is not driving takes it back from their own seat: the control's name (never
       * "Take the baton", which answers an offer), the verb under the seat, the hint beside who
       * has it, and the sentence while it travels.
       */
      takeBack: "Take back the baton",
      takeVerb: "Take back",
      takeHint: "your seat takes it back",
      taking: "You are taking the baton…",
      nobody: "Nobody has the baton",
      handingOff: (who: string | null) => (who ? `${who} is handing off…` : "You are handing off…"),
      offers: (who: string | null, to: string) =>
        who ? `${who} offers the baton to ${to}.` : `You offer the baton to ${to}.`,
      took: (who: string | null, agent: string) =>
        who ? `${who} has the baton.` : `You have the baton · steering ${agent}.`,
      declinedIt: "declined the baton",
      /** undefined: nobody held it when it was offered. */
      stillDrives: (who: string | null | undefined) =>
        who === undefined ? "nobody drives." : who ? `${who} still drives.` : "you still drive.",
      more: (names: string[]) => `${names.length} more here: ${names.join(", ")}`,
      /** The polite announcements; the driver's is `stream.hasTheBaton`. */
      offersTo: (who: string, to: string) => `${who} offers the baton to ${to}.`,
      saidDeclined: (who: string, driver: string | null) =>
        driver
          ? `${who} declined the baton. ${driver} still drives.`
          : `${who} declined the baton.`,
    },
  },

  // The desktop shell (design/henosis SCREENS.md §20 and §19 first run; BACKLOG.md L1).
  desktop: {
    /** The Windows titlebar: the mark and the product's name only; the session lives in the title row. */
    minimise: "Minimise",
    maximise: "Maximise",
    restore: "Restore",
    /** Close hides to the tray on Windows; the label says so for a reader. */
    close: "Close to the tray",
    trayStep: "The tray",
    trayStepSub: "Where Henosis waits for you when the window is closed",
    trayHead: (platform: string) =>
      platform === "macos" ? "Henosis lives in your menu bar." : "Henosis lives in your tray.",
    trayLede:
      "Close the window whenever you like. The tray keeps counting what waits for you and opens the right session in one click.",
    tileQuiet: "Quiet.",
    tileQuietText: "Nothing waits. The ring sits with the clock and stays out of your way.",
    tileDot: "A dot.",
    tileDotText: (platform: string) =>
      platform === "macos"
        ? "An approval or a handoff waits. The Dock badge carries the count; the menu names each one."
        : "An approval or a handoff waits. The taskbar carries the count; the menu names each one.",
    tileNotice: "A notification.",
    tileNoticeText:
      "Names the tool and its risk class, never the arguments. Click to land in the session.",
    menuAsItIs: "Your tray menu, as it is now",
    waitsHead: (n: number, name: string) => {
      const you = name ? `, ${name}.` : ".";
      if (n === 0) return `Nothing waits for you yet${you}`;
      const count =
        n === 1 ? "One thing" : n === 2 ? "Two things" : n === 3 ? "Three things" : `${n} things`;
      return `${count} already ${n === 1 ? "waits" : "wait"} for you${you}`;
    },
    waitsNone: "The first approval or handoff will land here, and in the tray.",
    enter: "Enter the circle",
    enterCap: (name: string) => `The stream will say ${name} joins the circle.`,
    openHenosis: "Open Henosis",
    quitHenosis: "Quit Henosis",
    quickOpen: "Quick open",
  },

  /** The Team face of the drawer (team-panel). */
  panel: {
    title: "Team",
    close: "Close team",
    face: "Panel",
    inSession: "In this session",
    hereAway: (here: number, away: number) => `${here} here${away ? ` · ${away} away` : ""}`,
    onlyYou: "Only you so far.",
    away: "away",
    writingTeam: "writing to the team…",
    writingAgent: "writing to the agent…",
    offersBaton: "offers you the baton.",
    aTeam: (n: number) => `A team: ${n === 2 ? "two" : n} people are steering this agent.`,
    solo: "Solo: one person is steering this agent.",
    invite: "Invite",
    crew: "Crew",
    otherAgents: (n: number) => (n ? `${plural(n, "other agent")}` : "no one else yet"),
    soloCrew: "solo",
    workingOn: "Working on ",
    withAgents: (n: number) =>
      n
        ? ` with ${n === 1 ? "one" : n} other agent${n === 1 ? "" : "s"}.`
        : " with no one else yet.",
    leaveCrew: "Leave crew",
    shareBrief: "Crewmates share one brief.",
    soloHint: (project: string) =>
      `Solo. Put this agent in a crew to share one task with other agents in ${project}.`,
    crewName: "Crew name",
    crewHint: "Name the task",
    teamUp: "Team up",
    chat: "Chat",
    said: (n: number) => (n ? `${n} ${n === 1 ? "line" : "lines"}` : "quiet"),
    nothingSaid: "Nothing said yet.",
    youSaid: "You",
    isWriting: (names: string[]) =>
      `${names.join(" and ")} ${names.length === 1 ? "is" : "are"} writing`,
    sayLabel: "Say to the team",
    sayHint: "Say it to the team",
    send: "Send to the team",
    neverSent: "Kept in the session log. Never sent to the agent.",
  },

  /** replay-scrubber: time travel. */
  replay: {
    label: "Replay",
    title: "Time travel",
    slider: "Turn",
    valueText: (n: number, total: number) => `Turn ${n} of ${total}`,
    turns: (n: number) => plural(n, "turn"),
    now: "now",
    nowLabel: "NOW",
    show: "Show the scrubber",
    hint: "Scrub back through the agent's turns; nothing is sent.",
    oneTurn: "one turn",
    backToNow: "back to now",
    step: (n: number) => `Step ${n}`,
    edgeLabel: "What comes next",
    goesOn: "The session goes on",
    moreTurns: (n: number) => `${n} more turn${n === 1 ? "" : "s"} to now`,
  },

  details: {
    title: "Details",
    close: "Close details",
    intent: "Intent",
    heldCount: (n: number) => `${n} held`,
    noGoal: "No goal yet.",
    always: "always",
    fromProject: " · project",
    held: (scopes: string[]) => `Held until a pick: ${scopes.join(", ")}`,
    /**
     * Beside Pause: the session's own status word, as the title row says it ("idle", "awaiting
     * approval"), or "paused"; never the control flag, which reads "running" while nothing runs.
     */
    control: (statusWord: string, paused: boolean, interrupt: boolean, turn: number) =>
      `${paused ? "paused" : statusWord.toLowerCase()}${interrupt ? " · interrupt pending" : ""} · turn ${turn}`,
    pause: "Pause",
    resume: "Resume",
    people: "People",
    you: " (you)",
    away: " · away",
    handOff: "Hand off",
    roleOf: (name: string) => `Role of ${name}`,
    alone: "Nobody else here yet. Share the link.",
    branches: "Branches",
    here: " · here",
    switch: "Switch",
    compare: "Compare",
    moreFor: (branch: string) => `More for ${branch}`,
    foldInto: (branch: string) => `Unite into ${branch}`,
    gates: "Gates",
    gatesWaiting: (n: number) => `${n} waiting`,
    gatesNone: "none waiting",
    noGates: "No approvals asked for yet.",
    releaseGate: "release gate",
    lines: (n: number) => plural(n, "line"),
    briefReady: "ready",
    branchName: "New branch name",
    branchHint: "try/idea",
    fork: "Fork",
    /** Under the field, before anything is sent: the kernel's rule for a name, and a name taken. */
    branchInvalid:
      "A branch name starts with a lowercase letter or a digit, then lowercase letters, digits and . _ / - only.",
    branchTaken: (name: string) => `There is already a branch called ${name}.`,
    files: (n: number) => plural(n, "file"),
    conflicts: (n: number) => ` · ${plural(n, "conflict")}`,
    checkpoints: (n: number) => ` · ${plural(n, "checkpoint")}`,
    checkpoint: "Checkpoint",
    conflict: " · conflict",
    memory: "Memory",
    refresh: "Refresh",
    catchUp: "Catch-up",
    briefHint: "A brief of what happened since you were last here.",
    askBrief: "Ask for brief",
    whatItWasTold: "What it was told",
    memoryEmpty: "Nothing remembered for this project yet.",
    memoryEmptyHint: "Nothing remembered here yet; ask the agent to remember something.",
    writeToAgent: "Write to the agent",
    memoryConflict: "Conflict · ",
    usage: "Usage",
  },

  /** Token usage: the chip in the top row, the Usage section of the drawer, card feet. */
  usage: {
    /** "12.4k tokens"; `n` is already the short form. */
    chip: (n: string) => `${n} tokens`,
    input: "Input",
    output: "Output",
    cacheRead: "Cache read",
    cacheWrite: "Cache write",
    budget: "Budget",
    noBudget: "No budget set",
    /** "12,400 of 50,000 · 25%" */
    ofBudget: (used: string, budget: string, pct: number) => `${used} of ${budget} · ${pct}%`,
    left: (n: string) => `about ${n} left`,
    leftShort: (n: string) => `${n} left`,
    about: "About",
    of: (budget: string) => `of ${budget}`,
    tokens: "tokens",
    nearing: "Nearing the budget",
    over: "Over the budget",
    overLine: "Over the budget · nothing stops; the owner can raise it",
    soft: "Soft budget · nothing stops at 100%",
    softNone: "No budget set · the owner can set one when the session starts",
    cacheNotCounted: "cache read is not counted",
    breakdown: "Token breakdown",
    thisSession: "This session",
    live: "live",
    pins: "pins it",
    unpins: "unpins it",
    inDetails: "Usage in Details",
    byTurn: "By turn",
    turn: (n: number) => `Turn ${n}`,
    noTurns: "No turns yet.",
    /** The first turn has started and not ended: its tokens land here when it does. */
    turnInProgress: (n: number) => `Turn ${n} in progress.`,
    /** The chip's accessible name: "Tokens: 12,400 used, 25% of the budget". */
    label: (used: string, pct: number | null) =>
      `Tokens: ${used} used${pct === null ? "" : `, ${pct}% of the budget`}`,
    /** The spend ring's accessible name: "12,400 of 20,000 tokens, 62 percent of the budget". */
    ringOfBudget: (used: string, budget: string, pct: number) =>
      `${used} of ${budget} tokens, ${pct} percent of the budget`,
    /** With no budget the ring says the spend alone and no percent. */
    ringSpend: (used: string) => `${used} tokens, no budget set`,
    /** Whose spend it is, first: "Billing page: 12,400 of 20,000 tokens, …". */
    ringNamed: (what: string, figures: string) => `${what}: ${figures}`,
    ringCache: (read: string) => `${read} cache read, not counted`,
    spendingNow: "spending now",
    /** The ring's state in words, read after its name. */
    ringUnder: (left: string) => `under the budget, ${left} left`,
    ringNear: (left: string) => `near the budget, ${left} left`,
    ringOver: (by: string) => `over the budget by ${by}`,
    /** The same states beside a ring, as a line a person reads. */
    leftOf: (left: string) => `${left} left`,
    overBy: (by: string) => `Over the budget by ${by}`,
  },

  project: {
    /** In place of "New session" for someone who reads the project and cannot start one. */
    readsOnly: (team: string | null) =>
      team
        ? `You read this project: it is the ${team} team's. A lead of ${team} or an admin of the workspace can add you to the team; then you can start sessions here.`
        : "You read this project. An admin can add you to its team; then you can start sessions here.",
    sessions: "Sessions",
    agents: "Agents",
    withOthers: (names: string[]) => ` with ${names.join(", ")}`,
    noSessions: "No sessions yet.",
    emptySessions: "No sessions in this project yet.",
    // the page-size empty state (empty-states): the sentence, the line, the ghost of the first row
    noSessionsOn: (project: string) => `No sessions on ${project} yet.`,
    emptyLine:
      "Start one and the agent plans first; the people on the project rate the plan before any work.",
    ghostTitle: "Invoice PDF: tax lines and proration",
    ghostLine: (who: string) => `${who} · plan first`,
    ghostBudget: "0 of 120k",
    startOne: "Start one",
    memoryEmptyHint: "Nothing remembered here yet; an agent adds facts as it works.",
    startSession: "Start a session",
    approvalsWaiting: (n: number) => ` · ${plural(n, "approval")} waiting`,
    newSession: "New session",
    title: "Title",
    titleHint: "What is this session for?",
    sessionId: "Session id",
    open: "Open",
    planFirst: "Plan first",
    tokenBudget: "Token budget",
    tokenBudgetHint: "tokens, optional",
    contentions: "Contentions",
    bothWant: "Both want",
    mergeConflictOn: "Merge conflict on",
    overlapOn: "Overlapping work on",
    and: " and ",
    wins: (who: string) => `${who} wins`,
    dismiss: "Dismiss",
    dismissed: "dismissed",
    direction: "Project direction",
    directionHint: "Set direction for everyone in this project",
    constrainHint: "A standing constraint for every session",
    steerHint: "A steer every session follows",
    setDirection: "Set direction",
    withdraw: (text: string) => `Withdraw: ${text}`,
    teamMemory: "Team memory",
    allMemory: "All memory",
    /** "Two entries disagree on " · "Three entries disagree on ": the count is the sides shown. */
    disagree: (n: number) => `${numberWords(n, true)} entries disagree on `,
    memoryEmpty: "Nothing remembered for this project yet.",
    brief: "Brief",
    tokens: (n: string) => ` · ${n} tokens`,
    /** The lede under the title, in the manager's voice. */
    agentsOnTasks: (agents: number, tasks: number) =>
      `${plural(agents, "agent")} on ${plural(tasks, "task")}.`,
    contentionWaits: (n: number) =>
      n === 1 ? "One contention waits for you." : `${n} contentions wait for you.`,
    approvalsWait: (n: number) =>
      n === 1 ? "One approval waits for a vote." : `${n} approvals wait for a vote.`,
    plansWait: (n: number) =>
      n === 1 ? "One plan waits for ratings." : `${n} plans wait for ratings.`,
    allQuiet: "Nothing waits on a person.",
    /** A project the server does not know: a mistyped or stale link. */
    notFoundTitle: "Project not found",
    notFound: "There is no project here.",
    notFoundLine: (id: string) =>
      `This server has no project called ${id}. The link may be old, or the project may belong to another workspace.`,
    notFoundBack: "Back to Home",
    managerView: "Manager view",
    /** The direction composer. */
    constrain: "constrain",
    steer: "steer",
    directionMode: "Direction mode",
    directionNote:
      "Every agent in this project follows it, ahead of what a session's owner asks. An intent it shapes is marked [project].",
    you: "you",
    withdrawWord: "Withdraw",
    /** The board. */
    board: (sessions: number, crews: number) =>
      `${plural(sessions, "session")} · ${plural(crews, "crew")}`,
    crewOnTask: (n: number) => `${plural(n, "agent")} on one task`,
    solo: "Solo",
    soloLine: "on their own task",
    noBudget: "no budget",
    ofBudget: (budget: string) => `of ${budget}`,
    spent: "spent",
    rate: "Rate",
    pickForLead: "Pick for the lead",
    replay: "Replay",
    more: "More",
    leaveCrew: "Leave crew",
    teamUp: "Team up",
    crewName: "Crew name",
    crewNameHint: "Name the shared task",
    cancel: "Cancel",
    inContention: "in a contention",
    /** The contention notice, in the contention-handoff grammar. */
    twoWant: "Two agents want ",
    bothSee: "Both owners see this too",
    leadPicks: (who: string | null) => (who ? `${who} picks` : "the lead picks"),
    resolvedWord: "Resolved",
    forWinner: (who: string) => `for ${who}`,
    /** The spend card. */
    spend: "Spend by session",
    /** The ring's name on the spend card, and the count under its figures. */
    spendWhat: "Project spend",
    sessionsCounted: (n: number) => plural(n, "session"),
    budgetWord: "budget",
    budgetSum: "the sum of the sessions' budgets",
    budgetSet: "set by a lead",
    budgetNone: "no project budget · sessions carry their own",
    editBudget: "Edit budget",
    projectBudget: "Project budget",
    projectBudgetHint: "tokens; empty returns to the sum",
    save: "Save",
    nothingCutOff: "nothing is cut off at the budget",
    underPlans: (n: string) => `Plans came in ${n} under their estimates`,
    overPlans: (n: string) => `Plans ran ${n} over their estimates`,
    /** People. */
    people: "People",
    membersHere: (n: number, here: number) => `${plural(n, "member")} · ${here} here`,
    joinedCircle: (who: string) => `${who} joined the circle`,
    leadWord: "Lead",
    memberWord: "Member",
    adminWord: "Admin",
    keptInLedger: "kept in the ledger",
    // The project's own chat card
    chat: "Team chat",
    chatEmpty: "Nothing said on this project yet.",
    chatYou: "You",
    chatSay: "Say to the project",
    chatSayHint: "Say something to everyone on this project",
    chatSend: "Send",
  },

  /** The memory browser (views/Memory.tsx). */
  memory: {
    title: "Team memory",
    remember: "Remember",
    keys: { search: "search", move: "move", open: "open", retract: "retract" },
    /** "Forty-one entries in Payments, every one signed." */
    lede: (n: number, where: string) =>
      `${plural(n, "entry", "entries")} ${where}, every one signed.`,
    /** `sides` is how many entries the first conflict holds: two, or more when a third wrote the key. */
    ledeConflict: (n: number, key: string, sides: number) =>
      n === 1
        ? `${numberWords(sides, true)} entries disagree on ${key}.`
        : `${n} conflicts are open; the first is ${key}.`,
    ledeMatch: (q: string) => `Matching “${q}”.`,
    scope: "Scope",
    scopes: { org: "Org", team: "Team", project: "Project" },
    teamPicker: "Team",
    projectPicker: "Project",
    searchHint: "Search a key, a sentence, a person",
    history: "History",
    historyHint: "Include superseded, folded and redacted entries and resolved conflicts",
    conflicts: "Conflicts",
    conflictsLine: "entries that disagree; nothing reads them until someone keeps one",
    openWord: "Open",
    resolvedWord: "Resolved",
    disagreeOn: (n: number) => `${numberWords(n, true)} entries disagree on `,
    remembered: "remembered",
    keepThis: "Keep this",
    readBy: (n: number) => (n === 0 ? "read by nobody yet" : `read by ${plural(n, "session")}`),
    bothWrong: (n: number) => (n > 2 ? "All of them can be wrong. " : "Both can be wrong. "),
    writeRule: "Write the rule yourself",
    writeRuleTail: (n: number) =>
      n > 2
        ? " · the others are retracted with your name and the reason."
        : " · the loser is retracted with your name and the reason.",
    kept: "kept",
    retractedBy: (who: string) => `retracted by ${who}`,
    forWho: (who: string) => `for ${who}`,
    entries: "Entries",
    entriesLine: "newest first · every row says who, where and which commit",
    addedBy: "added by ",
    session: "session ",
    commit: "commit ",
    agentOf: (owner: string) => `${owner}'s agent`,
    curator: "the curator",
    foldedFrom: (n: number, authors: string) =>
      `folded by the curator from ${plural(n, "entry", "entries")} · ${authors}`,
    kinds: {
      decision: "decision",
      convention: "rule",
      fact: "fact",
      summary: "summary",
      retraction: "retraction",
      conflict: "conflict",
    },
    states: {
      retracted: "retracted",
      redacted: "redacted",
      superseded: "superseded",
      folded: "folded into a summary",
      stale: "stale",
    },
    retract: "Retract",
    retractReason: "Why retract it?",
    retractHint: "Say why, in your name",
    openSession: "Open the session",
    /** The retract button's own name on a row: "Retract module.widget". */
    retractWhat: (key: string | null) => (key ? `Retract ${key}` : "Retract this entry"),
    nothingMatches: "Nothing matches.",
    nothingHere: "Nothing here at this scope.",
    nothingYet: "Nothing remembered yet. An agent adds facts as it works; so can you.",
    /** The aside. */
    atScope: "At this scope",
    statEntries: "Entries",
    statOpen: "Open conflicts",
    statRetracted: "Retracted",
    statReadHour: "Read in the last hour",
    statOldest: "Oldest still read",
    whoRemembers: "Who remembers",
    agentsWord: "Agents",
    agentsWrote: (n: number, of: number) =>
      `Agents wrote ${n} of ${of}. Each one is signed by the person who was driving.`,
    nobodyYet: "Nobody has remembered anything here yet.",
    scopesTree: "Scopes",
    openN: (n: number) => `${n} open`,
    /** The curator's report. */
    curatorTitle: "Curator",
    run: "Run",
    runAgain: "Run again",
    running: "Running…",
    curatorHint:
      "One pass: compact grown scopes, flag stale agent-written entries, list open conflicts.",
    nothingToTidy: "Nothing to tidy.",
    foldedIn: (n: number) => `Folded ${n} entries in `,
    level: (n: number) => `level ${n}`,
    compacted: "compacted",
    unreadFor: (author: string, n: number) => `by ${author} · unread for ${n} events`,
    stale: "stale",
    conflict: "conflict",
    proposedRetract: "Retract ",
    proposed: "proposed",
    stillTrue: "Still true",
    keep: "Keep",
    neverRetracts: "only a person can retract; the curator never does",
    failed: (what: string) => `Could not ${what}`,
  },

  /** The chart component (viz.tsx): legends, the table twin, the reading sentences. */
  viz: {
    tokens: "tokens",
    nothingYet: "Nothing to show yet.",
    table: "Table",
    chart: "Chart",
    name: "Name",
    share: "Share",
    when: "When",
    in: "in",
    out: "out",
    inPlusOut: "in + out",
    rowNoun: "one",
    /** The hidden sentence a screen reader gets for a row: "161k in, 51k out tokens". */
    rowLabel: (input: string, output: string, unit: string) => `${input} in, ${output} out ${unit}`,
    readingEmpty: "Nothing counted yet.",
    readingEven: (noun: string) => `Even spread; no ${noun} is over a third.`,
    readingTop: (label: string, pct: number, n: number, noun: string) =>
      n === 1 ? `${label} is the only ${noun} counted.` : `${label} took ${pct}% of the tokens.`,
    readingPeak: (label: string, value: string, unit: string) =>
      `The heaviest stretch was ${label}, at ${value} ${unit}.`,
  },
  team: {
    refresh: "Refresh",
    housekeepingFailed: (why: string) => `Housekeeping did not run: ${why}`,
    overview: "Where the tokens went",
    /** The range control: the store keeps a logical clock, so the honest unit is turns. */
    since: "Since",
    rangeAll: "All time",
    rangeTurns: (n: number) => `Last ${n} turns`,
    tokensTotal: "Tokens",
    tokensDetail: (input: string, output: string) => `${input} in · ${output} out`,
    tokensUnit: "tokens",
    cacheDetail: (read: string) => `${read} cache read · outside the budget`,
    agentsOpen: "Agents",
    agentsUnit: "open",
    agentsDetail: (team: number, solo: number) => `${team} in teams · ${solo} solo`,
    plansTile: "Plans",
    plansUnit: "rated",
    plansDetail: (approved: number, revised: number, waiting: number) =>
      `${approved} approved · ${revised} revised · ${waiting} waiting`,
    budgetTile: "Budget",
    budgetUnit: (budget: string) => `of ${budget}`,
    /** `budgeted` of `projects` carry a budget: the figure is their spend against their budgets. */
    budgetDetail: (
      pct: number,
      source: "project" | "sessions",
      budgeted: number,
      projects: number,
    ) =>
      `${pct}% spent${
        budgeted < projects
          ? ` · ${budgeted} of ${plural(projects, "project")} ${budgeted === 1 ? "has" : "have"} a budget`
          : ""
      } · ${source === "project" ? "set by a lead" : "the sum of the sessions' budgets"} · nothing stops at 100%`,
    noBudget: "No budget set",
    noBudgetDetail: "Sessions carry their own; a lead can set one per project",
    needsYouTile: "Needs you",
    needsDetail: (approvals: number, contentions: number) =>
      `${plural(approvals, "approval")} · ${plural(contentions, "contention")}`,
    membersTile: "Members",
    membersDetail: (people: number, agents: number) =>
      `${plural(people, "person", "people")} · ${plural(agents, "agent")}`,
    tokensByProject: "Tokens by project",
    tokensByPerson: "Tokens by person",
    tokensByAgent: "Tokens by agent",
    tokensOverTurns: "Tokens over turns",
    turnBucket: (from: number, to: number) =>
      from === to ? `turn ${from}` : `turns ${from}–${to}`,
    calls: (n: number) => plural(n, "call"),
    membersAndAgents: "Members and agents",
    rosterLine: (people: number, agents: number) =>
      `${people + agents} members: ${plural(people, "person", "people")} · ${plural(agents, "agent")}`,
    online: "online",
    crews: "Crews",
    crewLine: (n: number, owners: string) => `${plural(n, "agent")} · ${owners}`,
    agentOf: (owner: string) => `${owner}'s agent`,
    inProject: (p: string) => `in ${p}`,
    noProjects: "No projects in this team are visible to you.",
    summary: (open: number, projects: number, counts: string, needs: number) =>
      `${plural(open, "open session")} across ${plural(projects, "project")}${counts ? `: ${counts}` : ""}. ${
        needs === 0
          ? "Nothing needs you right now."
          : `${plural(needs, "thing")} need${needs === 1 ? "s" : ""} you.`
      }`,
    /** The same sentence in parts, so the hot thing can be bold and the figures mono. */
    openSessions: (n: number) => plural(n, "open session"),
    across: " across ",
    projectsN: (n: number) => plural(n, "project"),
    needsN: (n: number) =>
      n === 0
        ? "Nothing needs you right now."
        : `${plural(n, "thing")} need${n === 1 ? "s" : ""} you.`,
    /** The phone subtitle under the team's name: "Overview · 8 members · 2 projects". */
    phoneLine: (members: number, projects: number) =>
      `Overview · ${plural(members, "member")} · ${plural(projects, "project")}`,
    thisWeek: "this week",
    inRange: (turns: number) => `in ${turns} turns`,
    spentLead: " The team spent ",
    spentTail: (plans: number, turns: number) =>
      ` tokens over ${plural(turns, "turn")}${plans ? ` and rated ${plural(plans, "plan")}` : ""}.`,
    spentTailRange: " tokens in this range.",
    managerView: "Manager view",
    counts: {
      running: (n: number) => `${n} running`,
      awaiting_approval: (n: number) => `${n} awaiting approval`,
      blocked: (n: number) => `${n} blocked`,
      paused: (n: number) => `${n} paused`,
      idle: (n: number) => `${n} idle`,
    },
    needsYou: "Needs you",
    nothingWaiting: "Nothing needs you right now.",
    openQueue: "Open the approvals queue",
    approvalsIn: (n: number, title: string) => `${plural(n, "approval")} waiting in ${title}`,
    /** The needs-you cards: kind label, sentence parts, the rule line and the one verb. */
    kind: { approval: "Approval", plan: "Plan", contention: "Contention" },
    approvalLead: (n: number) => (n === 1 ? "An approval waits in " : `${n} approvals wait in `),
    approvalRule: (who: string) => `${who}'s agent asked; the call waits until someone answers.`,
    planLead: "A plan waits for ratings on ",
    planRule: (est: string) => `Estimated ${est} tokens. Nothing runs until the team rates it.`,
    contentionLead: "Two agents want ",
    contentionRule: (who: string) => `${who} both see this; the lead picks a side.`,
    approve: "Approve",
    readPlan: "Read the plan",
    open: "Open",
    resolve: "Resolve",
    on: " on ",
    turnAge: (turn: number) => `turn ${turn}`,
    projects: "Projects",
    noOpenSessions: "no open sessions",
    recentHandoffs: "Recent handoffs",
    noHandoffs: "None offered to you yet.",
    noHandoffsYet: "No one has offered you a session yet.",
    turnOnNotifications: "Turn on notifications",
    openProject: "Open a project",
    noProjectsYet: "No projects in this team are visible to you yet.",
    tryDemo: "Try the demo session",
    new: "New",
    housekeeping: "Memory housekeeping",
    browseMemory: "Browse memory",
    curatorHint: (org: string) =>
      `One curator pass over ${org}: compact grown scopes, flag stale entries, list conflicts.`,
    run: "Run",
    running: "Running…",
    runAgain: "Run again",
    nothingToTidy: "Nothing to tidy.",
    foldedIn: (n: number) => `Compacted ${n} entries in `,
    level: (n: number) => `level ${n}`,
    stale: "Stale: ",
    staleLine: (author: string, unreadFor: number) =>
      `by ${author} · unread for ${unreadFor} events`,
    conflictOn: "Conflict on ",
  },

  /** Groups and chats (views/ChatView.tsx, src/chat/*): people and agents in one circle. */
  chat: {
    title: "Chats",
    messages: "Messages",
    groups: "Groups",
    noGroups: "No groups yet. Start one with a person and an agent.",
    notAMember: "You are not in this group. Its creator, a host or a lead can add you.",
    /** A group whose scope takes this person in: they join on their own. */
    notInYet: "You are not in this group yet. Join to read it.",
    /** In place of the messages, for a person who can see the group but is not in it. */
    membersRead: "What is said here is read by its members.",
    join: "Join",
    joinGroup: (group: string) => `Join #${group}`,
    joinedGroup: (group: string) => `You joined #${group}`,
    sectionJoin: "Groups you can join",
    sectionJoinSub: "open to you, and you are not in them yet",
    joinLine: (people: number, agents: number, creator: string) =>
      `${plural(people, "person", "people")} · ${plural(agents, "agent")} · started by ${creator}`,
    unknownGroup: "No such group here.",
    joining: "Opening…",
    members: "Members",
    memberCount: (n: number) => plural(n, "member"),
    peopleCount: (n: number) => plural(n, "person", "people"),
    agentCount: (n: number) => plural(n, "agent"),
    groupCount: (n: number) => plural(n, "group"),
    chatCount: (n: number) => plural(n, "chat"),
    closeMembers: "Close members",
    people: "People",
    agents: "Agents",
    liveAgents: "Live agents",
    you: " (you)",
    youWord: "you",
    /** The role chips in the drawer. */
    roleCreator: "Creator",
    roleHost: "Host",
    roleMember: "Member",
    roleMenu: "Change role",
    roleHostDetail: "Adds and removes people and agents, renames the group",
    roleMemberDetail: "Reads, writes and mentions",
    roleCreatorFixed: (creator: string) => `${creator} hands it on by leaving, not here`,
    creator: "created it",
    startedBy: (who: string) => `started by ${who}`,
    /** The member model a person brings to a council (docs/19_council.md) and the model it runs on. */
    brings: (agent: string, model: string) => `${agent} · ${model}`,
    inSession: "Open session",
    open: "Open",
    remove: "Remove",
    removeName: (name: string) => `Remove ${name}`,
    removeAsk: (name: string, group: string) => `Remove ${name} from #${group}?`,
    removeKeeps: (name: string) => `The log keeps what ${name} said.`,
    removeAgentStays: (agent: string, owner: string) =>
      `${agent}, ${owner}'s agent, stays unless you take it too.`,
    alsoRemove: (agent: string) => `Also remove ${agent}`,
    keep: "Keep",
    leave: "Leave",
    lock: (names: string[]) => names.join(" or "),
    addField: "person or live agent",
    addPerson: "Add a person",
    addAgent: "Add an agent",
    add: "add",
    matches: (q: string) => `Matches for “${q}”`,
    matchCount: (n: number, of: number) => `${n} of ${of}`,
    noMatch: "Nobody and no live agent by that name.",
    inOrg: (org: string) => `in ${org}`,
    notLive: "not live · can't join",
    nobodyToAdd: "Everyone in the organisation is already here.",
    noAgentsToAdd: "No live agents to add; start a session first.",
    agentOf: (owner: string, project: string) => `${owner}'s agent · ${project}`,
    ownersAgent: (owner: string) => `${owner}'s agent`,
    peopleRule:
      "Creator and hosts add and remove; everyone reads, writes and mentions; anyone can leave.",
    agentsRule: "Hears only what mentions it. Its owner, the creator or a host takes it out.",
    changes: "Changes",
    changesWeek: (n: number) => `${n} in the log`,
    joined: "joined",
    left: "left",
    leftOnOwn: "on their own",
    byWho: (who: string) => `by ${who}`,
    becameHost: "became a host",
    becameMember: "is a member again",
    ledgerFoot: "Kept in the group log, attributed and replayable.",
    neverSent: "Never sent to the agents.",
    joinsCircle: (name: string) => `${name} joins the circle.`,
    undo: "Undo",
    justJoined: "joined just now",
    composer: "Write a message",
    label: "Message",
    placeholder: (group: string) => `Say something in #${group}`,
    send: "Send",
    /** Under a box whose text is over the wire's limit; Send stays off until it fits. */
    tooLong: (max: number, now: number) =>
      `Messages hold up to ${max.toLocaleString("en-US")} characters. This one has ${now.toLocaleString("en-US")}.`,
    /** A message said while the connection was away, drawn muted until it goes out. */
    waitingToSend: "waiting to send",
    /** The line a screen reader hears when someone else's message lands. */
    heard: (who: string, text: string) => `${who}: ${text}`,
    hintEnter: "to send",
    hintShift: "for a new line",
    hintAt: "to mention a person or an agent",
    mentionList: "Mention",
    mentionHead: (group: string) => `People and agents in #${group}`,
    mentionFoot: "Mentioning an agent ",
    mentionFootSteers: "steers its session",
    mentionFootRest: "; its next words come back here.",
    forOwner: "not a match, listed for the owner",
    person: "person",
    agent: "agent",
    yourself: "you",
    kindPerson: "person",
    kindAgent: "agent",
    mentionCount: (n: number) => `${n} ${n === 1 ? "mention" : "mentions"} of you`,
    newSince: (n: number) => `New since you looked away · ${n}`,
    agentReplied: "replied",
    inReplyTo: (who: string) => `in reply to ${who}`,
    turn: (n: number) => `turn ${n}`,
    answering: (who: string) => `answering ${who}`,
    isAnswering: (agent: string, who: string) => `${agent} is answering ${who}…`,
    readTo: (names: string) => `${names} read to here`,
    empty: "Nothing said yet. Mention an agent with @ to bring it in.",
    today: "Today",
    yesterday: "Yesterday",
    /** The list's lead sentence, in parts. */
    leadNone: (groups: number) => `All read across ${plural(groups, "group")}.`,
    leadUnread: (unread: number, groups: number) =>
      `${plural(unread, "unread", "unread")} across ${plural(groups, "group")}.`,
    leadAnswered: " answered in ",
    leadAnd: ", and ",
    leadSaidYourName: " said your name in ",
    filterAll: "All",
    filterUnread: "Unread",
    filterMentions: "Mentions",
    filterWithAgents: "With agents",
    sortLatest: "Latest",
    sortAz: "A–Z",
    sectionTeam: "Team",
    sectionTeamSub: "everyone is in these",
    sectionProjects: "Projects",
    sectionDirect: "Direct",
    sectionDirectSub: "one person, or one agent, and you",
    tagTeam: "Team",
    tagOrg: "Everyone",
    tagDirect: "Direct",
    noMatches: "No group matches that filter.",
    newGroup: "New group",
    newGroupSub: "A circle of people and agents. Say an agent's name with @ and it answers here.",
    name: "Name",
    nameHint: "proration",
    nameFree: "free",
    nameTaken: "taken",
    nameHelp: (max: number) => `Any words, up to ${max} characters. People will say `,
    purpose: "Purpose",
    purposeHint: "What is this group for?",
    purposeHelp: "Shown next to the name in the list and in the topbar.",
    optional: "optional",
    scope: "Scope",
    scopeHelp: "who can find it, and whose leads can add people",
    scopeOrg: "Whole organisation",
    scopeOrgRule: (org: string) => `Anyone at ${org} can find and join it.`,
    scopeTeam: (team: string) => `Team ${team}`,
    scopeTeamRule: (team: string) =>
      `The people on ${team} can find and join it. A host adds anyone else.`,
    scopeProject: (project: string) => `Project ${project}`,
    scopeProjectRule: (project: string) => `For ${project}. A host adds its people and agents.`,
    membersHead: "Members",
    membersHint: "pick people and live agents; you are in it already",
    searchMembers: "Add a person or an agent",
    chipEveryone: "Everyone",
    chipLive: "Live now",
    picked: (n: number, of: number) => `${n} of ${of}`,
    youOwner: "you · creator",
    agentNote: (status: string, owner: string) =>
      ` is ${status.toLowerCase()}. A mention reaches it now, and it answers once ${owner} brings it back.`,
    agentIdleNote: (status: string) =>
      ` is ${status.toLowerCase()}. A mention starts its next turn.`,
    /** In the sheet's foot while the connection is away: Create waits, what was typed stays. */
    createWhenBack: "Reconnecting. Create it when the connection is back.",
    inCircle: (people: number, agents: number) =>
      `${plural(people, "person", "people")} and ${plural(agents, "agent")} in the circle`,
    create: (name: string) => `Create #${name}`,
    cancel: "Cancel",
    created: (name: string) => `#${name} created`,
    renamed: "Renamed",
    noOrg: "Pick an organisation first.",
    live: (status: string) => status,
    howItOpens: "How it will open",
    updatesAsYouPick: "updates as you pick",
    starts: (who: string, name: string) => `${who} starts #${name}.`,
    joinCircle: " join the circle.",
    joinsCircleOne: " joins the circle.",
    /** The preview's first fact, after the scope's name in bold. */
    factFind: "can find and join it. You, a host or a lead add anyone else.",
    factInvite: "only. You, a host or a lead add its people.",
    previewAgentName: "Billing page",
    factMentionA: "A message that says ",
    factMentionB: " reaches its session as a steer; its next words come back here as ",
    factMentionC: ", never as its owner.",
    factKept: (org: string) =>
      `Kept in the ${org} ledger, attributed and replayable. Team words never go to an agent unless its name is said.`,
    hearsOnly: "An agent here hears only what ",
    hearsOnlyB: "mentions it",
    hearsOnlyC: "; the rest of the chat stays with the people.",
    // the groups list's chips (mobile-chat): one filter, mono counts
    chips: {
      all: "All",
      unread: "Unread",
      mentions: "Mentions",
      replied: "Agents replied",
    } as Record<string, string>,
    filterLabel: "Show",
    agentsReplied: "agents replied",
    nothingUnder: (chip: string) => `Nothing under ${chip}.`,
    /** The phone subtitle on the groups page: "3 groups · 2 unread". */
    groupsLine: (groups: number, unread: number) =>
      `${plural(groups, "group")}${unread ? ` · ${unread} unread` : ""}`,
  },
  /** The council (docs/19_council.md): a team's models deliberate on one task inside a group. */
  council: {
    title: "Council",
    convene: "Convene a council",
    conveneShort: "Convene",
    sheet: "Convene a council",
    intro: "Each model answers alone, they discuss, the chair writes the plan, you rate it.",
    task: "Task",
    taskHint: "What should the council work out?",
    members: "Member models",
    membersHint: "The agents the team brings. Each has an owner who can instruct it in private.",
    noModels:
      "No member models yet. Each person's agent appears here once they are in the organisation.",
    chair: "Chair",
    chairHint:
      "Writes the plan from every answer. Defaults to your manager's agent, else your own; a chair outside the members only writes the plan.",
    /** The word beside a manager's agent in the pickers: its owner manages a team. */
    manager: "manager",
    rounds: "Rounds",
    roundIndividual: "Each answers alone",
    roundDiscussion: "Discussion",
    roundSynthesis: "The chair writes the plan",
    roundVote: "People rate the plan",
    discussionRounds: "Discussion rounds",
    budget: "Token budget",
    budgetHint: "Leave empty for none",
    start: "Convene",
    starting: "Convening…",
    /** In the sheet's foot while the connection is away: Convene waits, what was typed stays. */
    conveneWhenBack: "Reconnecting. Convene when the connection is back.",
    cancel: "Cancel",
    convened: (n: number) => `Council convened with ${plural(n, "model")}`,
    needsTask: "Say what the council should work out.",
    /** Under the Task field and the instruct box when the text is over the wire's limit. */
    taskTooLong: (max: number, now: number) =>
      `A task holds up to ${max.toLocaleString("en-US")} characters. This one has ${now.toLocaleString("en-US")}.`,
    instructTooLong: (max: number, now: number) =>
      `An instruction holds up to ${max.toLocaleString("en-US")} characters. This one has ${now.toLocaleString("en-US")}.`,
    needsMembers: "Pick at least one member model.",
    /** The rail card and the group's strip: "Council · 4 models · discussion 1 of 1". */
    card: (models: number, label: string) => `Council · ${plural(models, "model")} · ${label}`,
    label: {
      convened: "convened",
      individual: "answering alone",
      discussion: (i: number, of: number) => `discussion ${i} of ${of}`,
      synthesis: "the chair writes the plan",
      vote: "waiting for ratings",
      working: (done: number, of: number) => `working ${done} of ${of}`,
      concluded: (outcome: string) => `concluded: ${outcome}`,
    },
    status: {
      deliberating: "Deliberating",
      synthesised: "Plan proposed",
      working: "Working",
      concluded: "Concluded",
    },
    outcome: { done: "done", abandoned: "abandoned", revised: "revised" },
    inGroup: "Councils",
    open: "Open council",
    backToGroup: "Back to the group",
    room: "Council room",
    theTask: "The task",
    convenedBy: (who: string, n: number) => `convened by ${who} with ${plural(n, "model")}`,
    chairIs: (name: string) => `chair ${name}`,
    end: "End the council",
    ended: "Council ended",
    /** The inline confirm under End the council: the question, what it does, the way back. */
    endAsk: "End this council now?",
    endMeans: "The models stop and the plan is abandoned.",
    keepGoing: "Keep going",
    roundTitle: {
      individual: "Each answers alone",
      discussion: (i: number, of: number) => (of > 1 ? `Discussion ${i} of ${of}` : "Discussion"),
      synthesis: "Synthesis",
      vote: "The vote",
    },
    roundWaiting: (n: number) => `${plural(n, "model")} still to answer`,
    roundAllIn: "Everyone answered",
    answers: "Answers",
    discussion: "Discussion",
    stance: { agree: "agrees", differ: "differs", add: "adds" },
    modelOf: (owner: string) => `${owner}'s model`,
    shared: "shared agent",
    model: (provider: string, model: string) => (model ? `${provider} · ${model}` : provider),
    instructedBy: (names: string) => `instructed by ${names}`,
    synthesis: "The plan",
    synthesisWaiting: "The chair is writing the plan.",
    planOpening: "Opening the chair's plan…",
    planElsewhere: "The plan is in the chair's session.",
    planSession: "Open the chair's session",
    owner: (name: string) => `owner ${name}`,
    dissent: "Dissent",
    dissentBy: (name: string) => `${name} dissents`,
    noDissent: "No dissent recorded.",
    assignments: "Assignments",
    assigned: (name: string) => `assigned to ${name}`,
    assignmentOpening: "Opening the session…",
    report: { done: "Done", blocked: "Blocked", revised: "Revised" },
    /** The conclusion's list of steps: what each owner reported, or that nothing came back. */
    reports: "What each step reported",
    noReport: "No report",
    reported: (status: string) => `reported ${status}`,
    conclusion: "Conclusion",
    concluded: (outcome: string) => `Concluded · ${outcome}`,
    usage: "Tokens",
    panel: "Members",
    closeMembers: "Close members",
    instruct: "Instruct",
    instructRoom: (name: string) => `Instruct ${name}`,
    instructIntro: (name: string, owner: string) =>
      `A private word to ${name}. Only ${owner} and the chair see it; the model cites you in its next council message.`,
    instructPlaceholder: (name: string) => `Tell ${name} something in private`,
    /** The members panel: how many models sit in the council, and a model's private words. */
    modelCount: (n: number) => plural(n, "model"),
    instructions: (n: number) => plural(n, "private word"),
    instructLabel: "Instruction",
    instructSend: "Send",
    instructEmpty: "Nothing said in private yet.",
    instructSent: "Instruction sent",
    instructedCited: "cited in the council",
    backToCouncil: "Back to the council",
    privateTo: (owner: string) => `private · ${owner} and the chair`,
    unknown: "No such council in this group.",
    noCouncils: "No councils yet.",
    /**
     * The council's table (views/CouncilTable.tsx): the models on a ring with their people
     * beside them. A seat's accessible name is its facts joined by commas ("Dee's agent, chair,
     * agrees, answered round 2, Dee is in the room"); the line over the table says where the
     * council stands and is announced politely when it changes.
     */
    table: {
      name: "The table",
      seats: "Seats",
      chair: "chair",
      yours: "yours",
      thinking: "thinking",
      writing: "writing the plan",
      wrote: "wrote the plan",
      answered: (round: number) => `answered round ${round}`,
      thinkingIn: (round: number) => `thinking in round ${round}`,
      silent: "has not spoken yet",
      dissents: "holds a dissent",
      dissentWord: "dissents",
      instructed: "you instructed it in private",
      owns: (steps: number[]) =>
        `owns ${steps.length === 1 ? "step" : "steps"} ${list(steps.map(String))}`,
      here: (name: string) => `${name} is in the room`,
      away: (name: string) => `${name} is not in the room`,
      youHere: "you are in the room",
      rated: (name: string, n: number) => `${name} rated the plan ${n}`,
      youRated: (n: number) => `you rated the plan ${n}`,
      waitsFor: (name: string) => `the plan waits for ${name}'s rating`,
      waitsForYou: "the plan waits for your rating",
      you: "you",
      more: (n: number) => `${plural(n, "more person", "more people")} in the room`,
      /** The centre before the plan: two short lines inside the dashed ring, and a count. */
      forming: ["the plan", "forms here"],
      chairWrites: (name: string) => [name, "is writing the plan"],
      chairWritesShort: ["the chair", "is writing"],
      noPlan: ["no plan", "in this council"],
      wordsIn: (n: number, of: number) => (n ? `${n} of ${of} words in` : "no word yet"),
      wordsRead: (n: number) => `${plural(n, "word")} read`,
      thePlan: "The plan",
      steps: (n: number, owners: number) => `${plural(n, "step")} · ${plural(owners, "owner")}`,
      stepsOnly: (n: number) => plural(n, "step"),
      /** The plan's state inside its disc: two or three words at most. */
      centre: {
        opening: "opening",
        waitsForYou: "waits for you",
        waits: "waits for ratings",
        waitsShort: "awaits ratings",
        approved: "approved",
        revise: "sent back",
        rejected: "rejected",
        done: "done",
        working: (done: number, of: number) => `${done} of ${of} done`,
        concluded: (outcome: string) => outcome,
      },
      line: {
        convened: "The council is convened. No word yet.",
        round: (title: string) => `${title}.`,
        answers: (title: string, answered: number, of: number, thinking: string[]) =>
          `${title}. ${answered} of ${of} answered. ${list(thinking)} ${thinking.length === 1 ? "is" : "are"} thinking.`,
        writing: (chair: string) => `${chair} is writing the plan.`,
        opening: "The plan is written. Opening it for ratings.",
        waitsForYou: (rated: number, of: number) =>
          `The plan waits for your rating. ${rated} of ${of} at the table rated it.`,
        waits: (rated: number, of: number) =>
          `The plan waits for ratings. ${rated} of ${of} at the table rated it.`,
        approved: (ratings: number, average: string) =>
          ratings
            ? `The plan is approved. ${plural(ratings, "rating")} · ${average} average.`
            : "The plan is approved.",
        revise: "The plan is back with the chair to revise.",
        rejected: "The plan is rejected.",
        working: (done: number, of: number) => `Working. ${done} of ${of} steps done.`,
        concluded: (outcome: string) => `Concluded · ${outcome}.`,
        dissent: (names: string[]) =>
          `${list(names)} ${names.length === 1 ? "holds" : "hold"} a dissent.`,
      },
    },
  },
  /** settings-page, "Team look": how a lead styles their team (team-theme). */
  teamLook: {
    title: "Team look",
    crumb: "Settings",
    intro: (team: string) =>
      `How ${team} looks to everyone in it: the rail, the buttons, the glow and the mark.`,
    notLead: "Only a lead or manager of a team can change how it looks.",
    team: "Team",
    colours: "Colours",
    coloursSub: "A preset, or four of your own as #RRGGBB",
    checkedBoth: "Checked on both canvases",
    preset: "Preset",
    custom: "Custom",
    fromPreset: (preset: string, keys: string) =>
      `From ${preset}: the ${keys} ${keys.includes(" and ") ? "are" : "is"} yours. A preset starts over.`,
    isPreset: (preset: string) => `${preset}, as the palette draws it.`,
    changed: "changed",
    accent: "Accent",
    accentHint: "The hand: buttons, links, the person's arc",
    highlight: "Highlight",
    highlightHint: "The pulse: the Team pill, the driver ring, the agent's arc and the centre",
    surface: "Surface",
    surfaceHint: "The rail and the disc of the mark",
    glow: "Glow",
    glowHint: "Around anything live or focused",
    contrast: "Contrast",
    contrastSub: "On the dark canvas the highlight is the hand",
    fine: "fine",
    low: "low",
    colCream: "Cream · accent",
    colDark: "Dark · highlight",
    needs: (min: number) => `needs ${min} : 1`,
    checkHandText: "The hand as text on the canvas",
    checkHandTextSub: "links, “to the team”",
    checkTextOnHand: "Text on the hand",
    checkTextOnHandSub: "Approve, Send",
    checkRailText: "Rail text on the surface",
    checkRailTextSub: "agent cards",
    checkHighlight: "Highlight on the surface",
    checkHighlightSub: "the Team pill, the agent's arc",
    checkArcs: "The two arcs apart",
    checkArcsSub: "accent against highlight",
    fixLine: (what: string, canvas: string) =>
      `The nearest ${what.toLowerCase()} that passes on ${canvas} is `,
    fixUse: (hex: string) => `Use ${hex}`,
    markCard: "Mark, motion, emblem",
    markCardSub: "The ring stays the ring",
    mark: "Mark",
    markHint: "What sits at the centre of the two arcs",
    markRing: "Centre dot",
    markBead: "Emblem",
    markDot: "Dot only",
    motion: "Motion",
    motionHint: "How much the team's screens move",
    motionFull: "Full",
    motionCalm: "Calm",
    motionFullDetail: "arcs close, dots pulse, cards rise",
    motionCalmDetail: "nothing moves; a member's own reduced-motion setting always wins",
    emblem: "Emblem",
    emblemHint:
      "One or two letters at the centre, a crest at 48 px and up; below 32 the centre dot returns",
    preview: "Live preview",
    previewSub: (who: string) => `${who}'s session, as the team sees it`,
    canvas: "Canvas",
    cream: "Cream",
    dark: "Dark",
    previewAria: "A slice of the rail and the canvas painted with the draft",
    previewCard: "Invoice PDF",
    previewCardOwner: "Bo's agent",
    previewCard2: "Dee's agent",
    previewDoing: "invoice PDF",
    previewDoingRest: " · rendering tax lines under the subtotal",
    previewWaits: "Waits on ",
    previewWaitsOn: "proration",
    previewWith: "with Bo, Cy",
    previewAgents: "Agents",
    previewTeam: "Team",
    previewSolo: "Solo",
    previewRunning: "Running",
    previewWho: "Ana",
    previewTo: "to the team",
    previewWhen: "14:02",
    previewMsg: "Tax lines go under the subtotal, proration on its own line. ",
    previewLink: "The plan",
    previewMsgEnd: " waits for two ratings.",
    previewButton: "Approve",
    previewRevise: "Revise",
    previewField: "Ask Bo's agent to split the tax lines",
    newSession: "New session",
    where: "Where the four colours go",
    whereAccent: "Accent: buttons, links, the gradient's end, the person's arc",
    whereHighlight: "Highlight: Team pill, driver ring, crease, the agent's arc",
    whereSurface: "Surface: the rail, the disc",
    whereGlow: "Glow: focus and live things",
    whoSees: "Who sees it",
    whoSeesLine:
      " get the look on their next load. Sessions keep their own policy; only the paint changes.",
    everyoneIn: (team: string) => `Everyone in ${team}`,
    changesCount: (n: number) =>
      n === 1
        ? "One change"
        : `${["", "", "Two", "Three", "Four", "Five", "Six", "Seven"][n] ?? n} changes`,
    changesTo: " to the ",
    changesLook: " look: ",
    lowCount: (n: number) =>
      n === 1
        ? "One check is low"
        : `${["", "", "Two", "Three", "Four", "Five"][n] ?? n} checks are low`,
    lowOn: (canvases: string) => ` on ${canvases}; `,
    lowHard: (what: string) =>
      `the ${what.toLowerCase()} will be hard to read for some of the team.`,
    allFine: "Every check passes on both canvases.",
    nothingChanged: "Nothing changed yet; the look is what the team sees now.",
    resetToPalette: "Reset to the palette",
    saveTo: (team: string) => `Save to ${team}`,
    saving: "Saving…",
    saved: "Team look saved",
    savedWhen: "on their next load",
    reset: "Reset",
    resetDone: "Team look reset to the palette",
    failed: (error: string) => `Could not save the team look: ${error}`,
    badHex: "a colour as #RRGGBB",
    aPresetStartsOver: "A preset starts over",
  },

  /** settings-page, "My agent" and "Team agents": the member models (docs/19_council.md). */
  agents: {
    myTitle: "My agent",
    myIntro: "The model you bring to a council: who runs it, how it speaks, what it may call.",
    teamTitle: "Team agents",
    teamIntro: (org: string) =>
      `Shared agents anyone in ${org} can convene; they speak for the team, not for a person.`,
    notLead: "Only a lead or manager can change the team's shared agents.",
    org: "Organisation",
    loading: "Loading…",
    name: "Name",
    nameHint: "How it is called in the room",
    provider: "Runs on",
    providerHint: "The scripted stand-in answers offline; Claude needs a key on the server",
    keyedHint: "Your workspace runs every agent on its own key",
    keyedModelHint: "A model id for this agent alone; empty runs the workspace's model",
    scripted: "Scripted",
    claude: "Claude",
    claudeOffline: "Claude is not set up on this server; the scripted model stands in until it is",
    model: "Model id",
    modelHint: "Blank for the provider's default",
    runsOn: (model: string) => `runs on ${model}`,
    persona: "Manner",
    personaHint: "How it speaks and what it weighs; blank for the plain manner",
    personaChairHint: "You manage a team, so it chairs by default: blank keeps the chair's manners",
    useChair: "Use the chair's manners",
    tools: "Tools",
    toolsHint: "What it may call; none ticked means every tool",
    budget: "Budget",
    budgetHint: "Tokens per council before it stops; blank for none",
    budgetUnit: "tokens",
    badBudget: "a whole number of tokens, 1 or more",
    badId: "letters, digits, dots, dashes, colons",
    badName: "a name is needed",
    id: "Id",
    idHint: "Stable; the log names it by this",
    add: "Add a shared agent",
    newId: (n: number) => `team:agent-${n}`,
    newName: (n: number) => `Team agent ${n}`,
    remove: "Remove",
    none: "No shared agents yet.",
    save: "Save",
    saving: "Saving…",
    reset: "Reset",
    savedMine: "Your agent is saved",
    savedTeam: "Team agents saved",
    failed: (error: string) => `Could not save: ${error}`,
  },

  /** The approvals queue when nothing waits: a good empty explains the gate it is waiting to hold. */
  approvalsPage: {
    emptyTitle: "Nothing needs you yet.",
    emptyLine:
      "When an agent reaches an exec or external call it waits here for a contributor; a push to main is a release gate that two people rate 4 or better. You rate, the agent goes on.",
    reviewRules: "Review the approval rules",
    ghostTitle: "Release gate · push invoice-tax-lines to main",
    ghostLine: "3 files, 142 lines · the plan was rated 4.5",
    ghostRatings: "0 of 2 ratings",
  },

  /** The memory browser before the first entry. */
  memoryPage: {
    emptyTitle: "Nothing remembered yet.",
    emptyLine:
      "Agents add facts as they work and every entry names who added it, in which session and commit. You can add the first one from a session's Details.",
  },

  /** The branch compare view. */
  branches: {
    nothingDiffers: "Nothing differs between these branches yet.",
    label: (here: string, other: string) => `Compare ${here} with ${other}`,
    back: "Conversation",
    withLabel: "Compare with",
    filesTitle: "Files that differ",
    comparing: "Comparing…",
    onlyOn: (branch: string) => `only on ${branch}`,
    turnsTitle: "Last turns",
    noTurns: "No turns yet.",
    noSummary: "(no summary)",
    toolCalls: (n: number) => plural(n, "tool call"),
    /** The one verb for bringing a branch home is unite: the button, the result and who may. */
    unite: (source: string, into: string) => `Unite ${source} into ${into}`,
    united: (source: string, into: string, conflicts: number) =>
      `United ${source} into ${into} · ${conflicts ? plural(conflicts, "conflict") : "no conflicts"}`,
    uniteNeeds: "Uniting needs the driver or an owner.",
    conflictsTitle: "Conflicts",
    conflictsLine:
      "Both sides changed these; the file now carries both versions between markers until the agent or a person rewrites it.",
    openFile: "Open file",
    closeFile: "Close",
  },

  /**
   * A refusal from the server, as a sentence in the product's voice. The kernel's own words
   * where they already read as one (given a capital and a full stop), ours where they do not.
   */
  refusal: {
    say: (message: string): string => {
      const known = REFUSALS[message];
      if (known) return known;
      const text = message.trim();
      if (!text) return "";
      const sentence = text.charAt(0).toUpperCase() + text.slice(1);
      return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`;
    },
  },

  /** The inbox before anything has needed you. */
  inboxPage: {
    emptyTitle: "Nothing has needed you yet.",
    emptyLine:
      "Approvals, handoffs, mentions and blocked agents land here, one sentence each, with the thing to do beside it.",
  },

  /** The approvals queue (views/Approvals.tsx): every row a sentence, the one verb it waits for. */
  queue: {
    title: "Approvals",
    // The key hints in the top row, and how a vote reads on a row
    hintMove: "move",
    hintApprove: "approve",
    hintDeny: "deny",
    hintOpen: "open",
    votedApprove: (who: string, rating: number | null | undefined) =>
      rating ? `${who} approved with ${rating}` : `${who} approved`,
    votedDeny: (who: string) => `${who} denied`,
    nothing: "Nothing is waiting for approval.",
    looking: "Looking across your projects…",
    joining: "Joining the sessions that are waiting…",
    noProjects: "No projects are visible to you.",
    waiting: "Waiting",
    foldsHint: "a decision anywhere folds the row",
    openOldest: "Open the oldest",
    // "Other calls" is every call that is not a release gate, whoever it waits for: the two add
    // up to All. Never "Others", which read as someone else's.
    filters: {
      "needs-you": "Needs you",
      gates: "Release gates",
      others: "Other calls",
      all: "All",
    } as Record<string, string>,
    oldestFirst: "Oldest first",
    wantsTo: "wants to",
    in: "in",
    noVotes: "no votes yet",
    gatePill: "Release gate",
    irreversible: "irreversible",
    turn: (n: number) => `turn ${n}`,
    quorum: (count: number, min: number, bar: number, avg: number) =>
      `${count} of ${min} at ${average(bar)}+${count ? ` · avg ${average(avg)}` : ""}`,
    waitsOneMore: "the plan waits for one more",
    voiceNotVote: "a 3 is a voice, not a vote",
    waitsOnOthers: "waits on others",
    waitsFor: (role: string, who: string | null) =>
      `waits for the ${role}${who ? ` · ${who}` : ""}`,
    approveWith: (n: number) => `Approve with ${n}`,
    approve: "Approve",
    deny: "Deny",
    approved: "Approved",
    denied: "Denied",
    changeToDeny: "Change to deny",
    yourVoteIn: "your vote is in",
    sends: (n: number) => `sends ${n}`,
    againApproves: "again approves",
    escLeaves: "leaves it",
    rate: "Rate",
    rateFirst: "then",
    nudge: (who: string) => `Nudge ${who}`,
    decideAsOwner: "Decide as owner",
    approveFor: (who: string | null) =>
      `Approve${who ? ` for ${who}` : " as owner"} · logged in your name`,
    overrideHint: (requires: string) => `the rule wants ${requires}; an owner may decide alone`,
    done: "Done",
    atAGlance: "At a glance",
    needYou: "Need you",
    needYouSub: "a or d settles them",
    voteIn: "Your vote is in",
    voteInSub: "waits for others",
    theirs: "Someone else's call",
    theirsSub: "you can nudge them",
    gates: "Release gates",
    gatesRule: (min: number, bar: number, def: number) =>
      `Irreversible actions grant when ${numberWords(min)} contributors approve at ${average(bar)} or better. An approve without a pick sends ${def}; a 3 is heard but does not count.`,
    keys: "Keys",
    keyMove: "next, previous",
    keyDecide: "approve, deny the row under the cursor",
    keyRate: "pick a rating first",
    keyOpen: "open the session",
    neverWhileTyping: "never while you type",
    /** The foot line's note: an irreversible call takes two presses, so one keystroke never pushes to main unseen. */
    twiceIrreversible: "twice for an irreversible call",
    // the phone (mobile-approvals): the card, its consequence phrase, the thumb bar and the sheet
    // four segments share 320 px at the narrowest: "Other" beside "Gates" is the other kind of call
    phoneFilters: {
      "needs-you": "Needs you",
      gates: "Gates",
      others: "Other",
      all: "All",
    } as Record<string, string>,
    filterLabel: "Filter",
    /** The chocolate phrase on a gate card: what your pick does next. */
    yourPickGrants: (n: number) => `your ${n} grants it`,
    waitsForNames: (names: string[]) =>
      names.length === 0
        ? "waits for one more"
        : `waits for ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`}`,
    hasTheBaton: (who: string | null, role: string) =>
      who
        ? `${who} has the baton; this one is ${who}'s call`
        : `the ${role} has the baton; this one is theirs`,
    yourVoteInShort: "Your vote is in",
    openGate: "Open the gate",
    gateSheet: "The release gate.",
    held: "held",
    heldCall: "The call it holds",
    rule: "The rule",
    voices: "Voices",
    yourRating: "Your rating",
    later: "Later",
    fine: (def: number) => `Approve without a pick sends ${def} · a 3 is a voice, not a vote`,
  },

  /** The inbox (views/Inbox.tsx): one row shape, ordered by consequence. */
  inbox: {
    title: "Inbox",
    // The key hints in the top row, and the word each kind of row wears
    hintMove: "move",
    hintApprove: "approve",
    hintDone: "done",
    kinds: {
      gate: "release gate",
      approval: "approval",
      plan: "plan",
      handoff: "baton",
      contention: "contention",
      blocked: "blocked",
      mention: "mention",
      search: "saved search",
      done: "done",
      joined: "joined",
    } as Partial<Record<string, string>>,
    nothingYet: "Nothing has needed you yet.",
    nothingNew: "Nothing new.",
    lede: (n: number) =>
      `${numberWords(n, true)} thing${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you.`,
    ledeRatings: (n: number) => `${numberWords(n, true)} wait${n === 1 ? "s" : ""} on a rating`,
    ledeBaton: (who: string) => `${who} is holding the baton out`,
    needsYou: "Needs you",
    needsYouWhy: "something stops until you act",
    mentions: "Mentions",
    done: "Done",
    doneWhy: "read, or already answered",
    filters: {
      "needs-you": "Needs you",
      mentions: "Mentions",
      approvals: "Approvals",
      handoffs: "Handoffs",
      contentions: "Contentions",
      done: "Done",
    } as Record<string, string>,
    unread: "Unread",
    all: "All",
    markAllRead: "Mark all read",
    markAllReadHint: "Mark the news read. What waits for your answer stays.",
    /** A filter with no rows: under Unread when the rest is read, or nothing of the kind at all. */
    nothingUnread: "Nothing unread here. All shows what you have read.",
    nothingHere: "Nothing here yet.",
    approvalsQueue: "Approvals queue",
    approve: "Approve",
    deny: "Deny",
    accept: "Accept",
    notNow: "Not now",
    open: "Open",
    openGroup: (group: string) => `Open ${group}`,
    retry: "Retry step",
    rate: "Rate it",
    joining: "Joining…",
    markRead: "Mark read",
    whereThingsStand: "Where things stand",
    waitingOnYou: "Waiting on you",
    waitingOnYouSub: "approvals, the baton, a pick",
    waitingOnOthers: "Waiting on others",
    waitingOnOthersSub: "your votes are in",
    moving: "Moving",
    movingSub: "no one is needed",
    keys: "Keys",
    keyMove: "next, previous",
    keyApprove: "approve, deny",
    keyRate: "rate, then approve",
    keyDone: "mark read",
    keyOpen: "open the session",
    quiet: "Quiet until the hour · mentions still come through",
  },

  /**
   * The glance (views/Glance.tsx): the menu-bar panel and the widgets' one surface. Three
   * questions a glance settles without opening the app: what waits for me, who is running,
   * what today has cost. Figures in mono; "nothing stops" at the foot when over budget.
   */
  glance: {
    title: "Henosis at a glance",
    needsYou: "Needs you",
    agents: "Agents",
    tokens: "Tokens today",
    nothing: "Nothing waits for you.",
    asOf: (at: string) => `As of ${at} · reconnecting`,
    /** The head's count, read aloud: "2 need you", "Nothing needs you". */
    count: (n: number) => (n === 0 ? "Nothing needs you" : `${n} need${n === 1 ? "s" : ""} you`),
    paused: (until: string) => `Notifications paused ${until}`,
    pausedUntil: (at: string) => `until ${at}`,
    pausedTomorrow: "until tomorrow",
    pausedAlways: "until you say",
    whoseAgent: (who: string) => `${who}'s agent`,
    wantsTo: "wants to",
    gate: "Gate",
    quorum: (votes: number, needed: number) => `${votes} of ${needed}`,
    approveWith: (n: number) => `Approve · ${n}`,
    approve: "Approve",
    deny: "Deny",
    /** After the vote, for a minute: what your ballot did. */
    granted: (rating: number | null) =>
      rating === null ? "Your approve granted it" : `Your ${rating} granted it`,
    denied: "Your deny stopped it",
    heard: (rating: number | null, votes: number, needed: number) =>
      `${rating === null ? "Your vote is in" : `Your ${rating} is in`} · ${votes} of ${needed}`,
    handoffs: (n: number) => `${n} handoff${n === 1 ? "" : "s"} offered to you`,
    andMore: (n: number) => `and ${n} more… in the queue`,
    running: (n: number) => `${n} running`,
    awaiting: (n: number) => `${n} waiting on an approval`,
    blocked: (n: number) => `${n} blocked`,
    open: (n: number) => `${n} open`,
    noAgents: "No agents running.",
    of: (budget: string) => `of ${budget}`,
    left: (n: string) => `${n} left`,
    noBudget: "no budget set",
    over: "Over the budget",
    nothingStops: "nothing stops",
    /** The lock screen's one line: "2 approvals · 3 running · 142.6k". */
    line: (approvals: number, running: number, tokens: string) =>
      `${plural(approvals, "approval")} · ${running} running · ${tokens}`,
    inbox: "Inbox",
    approvals: "Approvals",
    pause: "Pause notifications",
    pauseHour: "An hour",
    pauseTomorrow: "Until tomorrow",
    pauseAlways: "Until you say",
    resume: "Resume notifications",
    openHenosis: "Open Henosis",
    refresh: "Refresh",
    failed: "Henosis is out of reach",
  },

  /** The command palette (palette.tsx): five groups, one lit surface. */
  palette: {
    label: "Commands",
    placeholder: "Type a command or search",
    esc: "esc",
    actions: "Actions",
    actionsWhy: "on this session",
    switchSession: "Switch session",
    recent: "Recent",
    goTo: "Go to",
    people: "People and agents",
    peopleWhy: "on what matched",
    memory: "Team memory",
    nothing: "Nothing matches.",
    move: "move",
    run: "run",
    nextGroup: "next group",
    close: "close",
    /** With no workspace to name (a person in none yet) the count stands alone. */
    across: (shown: number, total: number, org: string) =>
      org ? `${shown} of ${total} across ${org}` : `${shown} of ${total}`,
    closeLabel: "Close commands",
    themeLight: "Switch to light theme",
    themeDark: "Switch to dark theme",
    rateFirst: "Rate it first",
    enterSends: (n: number) => `Enter alone sends ${n}`,
    alreadyRated: (who: string, n: number) => `${who} already rated ${n}`,
    approvalsQueue: "Approvals queue",
    waitingOnYou: (n: number) => `${n} waiting on you`,
    inbox: "Inbox",
    search: "Search",
    searchFor: (q: string) => `Search for “${q}”`,
    hints: {
      project: "project",
      team: "team",
      page: "page",
      person: "person",
      memory: "memory",
      agent: "agent",
    },
  },

  /** The search page (views/Search.tsx): everything the team keeps. */
  search: {
    title: "Search",
    removeFilter: (key: string, value: string) => `Remove ${key}:${value}`,
    kindTabs: "Kind",
    conflict: "conflict",
    subtitle: "everything the team keeps",
    placeholder: "Search sessions, messages, memory, people and agents",
    in: (org: string) => `in ${org}`,
    clear: "Clear",
    tryHint: "try",
    kinds: {
      all: "All",
      session: "Sessions",
      message: "Messages",
      memory: "Memory",
      person: "People",
      agent: "Agents",
      file: "Files",
    } as Record<string, string>,
    results: (n: number, s: string) => `${n} result${n === 1 ? "" : "s"} in ${s} s`,
    newestFirst: "newest first",
    bestFirst: "best match first",
    why: {
      session: "title, goal or intent",
      message: "what people and agents said",
      memory: "facts, decisions, conventions",
      person: "by name",
      agent: "by their owner",
      file: "by path, or by what the file says",
    } as Record<string, string>,
    showAll: (n: number) => `Show all ${n} →`,
    nothing: "Nothing matches.",
    nothingSub: "Try fewer words, or search a different kind.",
    empty: "Type to search across sessions, messages, memory, people and agents.",
    saidBy: "Said by",
    where: "Where",
    kindsOfMessage: "Kinds of message",
    keep: "Keep this search",
    keepSub: "Saved to your searches; something new that matches lands in your inbox.",
    kept: "Kept",
    saved: "Your searches",
    forget: "Forget",
    open: "open",
    throughAgent: (who: string) => `through ${who}'s agent`,
    driving: (title: string) => `driving ${title}`,
  },

  /** The shortcuts sheet (useShortcuts.tsx): a register of what each key does right now. */
  sheet: {
    title: "Keyboard shortcuts",
    subtitle: "What each key does right now",
    inSession: (title: string) => `in ${title}`,
    driving: "you are driving",
    notDriving: (who: string | null) => (who ? `${who} is driving` : "nobody is driving"),
    noSession: "open a session to use the session keys",
    groups: {
      session: "In this session",
      composer: "In the composer",
      anywhere: "Anywhere",
      queue: "In the approvals queue",
      palette: "In the palette",
    } as Record<string, string>,
    legend: "Would act now",
    legendSub: "on what waits in this session",
    note: "Letters work only when you are not typing;",
    startsTyping: "starts typing.",
    keysAs: "Keys as",
    close: "Close",
    or: "or",
    /** Single-key shortcuts switched off (Settings, Keyboard): the sheet says so. */
    singleOff: "Single-key shortcuts are off. Turn them on in Settings, Keyboard.",
  },

  /** The shortcut map (shortcuts.ts): what each key is called, on the sheet and in Settings. */
  keys: {
    steer: "Steer the agent",
    approve: "Approve the waiting call",
    deny: "Deny the waiting call",
    /** `h` with nothing to do right now: both things the key can mean. */
    handoff: "Hand off, or take the baton",
    /** `h` while someone offers the baton, and while driving with others here. */
    takeBaton: "Take the baton",
    handOff: "Hand off",
    fork: "Fork a branch",
    details: "Show or hide details",
    next: "Next session",
    previous: "Previous session",
    foldRail: "Fold the rail",
    expandRail: "Expand the rail",
    help: "Keyboard shortcuts",
    // Settings, Keyboard
    section: "Keyboard",
    single: "Single-key shortcuts",
    singleDetail:
      "Letters and digits act on their own: a approves, d denies, j and k move. Off, only chords with Ctrl or ⌘, the arrows, Enter and Escape act.",
    send: "Send to the agent, or to the team",
    newline: "New line",
    palette: "Command palette",
    inComposer: "Composer",
    inSession: "Session",
    anywhere: "Anywhere",
    offNote: "off",
  },

  /** Typed toasts (notify.tsx): the same sentence as the inbox row. */
  toast: {
    open: "Open",
    dismiss: "Dismiss",
    approve: "Approve",
    /** The toast's Approve as a screen reader hears it: which session's ask it answers. */
    approveIn: (where: string) => `Approve in ${where}`,
    deny: "Deny",
    rate: "Rate it",
    accept: "Take the baton",
    reply: "Reply",
    joining: "Joining…",
    tail: (n: number) => `${n} more wait${n === 1 ? "s" : ""} in the inbox`,
    openInbox: "Open",
    /** The approvals folded behind the one the corner shows. */
    queueTail: (n: number) => `and ${n} more`,
    openQueue: "Open the queue",
    dismissAll: "Dismiss all",
  },

  notify: {
    mentionTitle: (who: string, group: string) => `${who} mentioned you in #${group}`,
    approvalTitle: "Approval needed",
    approvalBody: (call: string, risk: string, where: string) => `${call} [${risk}] in ${where}`,
    handoffTitle: "You are offered the baton",
    handoffBody: (who: string, where: string) => `${who} wants to hand off ${where}`,
    contentionTitle: "Fleet contention",
    contentionBody: (kind: string, resource: string) => `${kind} on ${resource}`,
    planTitle: "A plan waits for your rating",
    planBody: (steps: number, where: string) => `${plural(steps, "step")} in ${where}`,
  },

  /**
   * Welcome an agent (SCREENS.md §19): the joining line and the arrival card at the top of a
   * young session, the hearing rule, and the drawer that shows what the system told it.
   */
  arrival: {
    label: (title: string) => `${title} has joined`,
    /** "<Checkout>, Ana's agent, joins the circle." (the title is rendered in italic by the view). */
    line: (owner: string) => `, ${owner}'s agent, joins the circle.`,
    agentOf: (owner: string) => `${owner}'s agent`,
    project: (p: string) => `project ${p}`,
    crew: (c: string) => `crew ${c}`,
    freshWorkspace: "fresh workspace",
    carriedWorkspace: (n: number) => `${plural(n, "file")} carried over`,
    on: "On ",
    noGoal: "Waiting for a goal.",
    status: "Status",
    mentionedBy: "Mentioned by",
    anyoneOn: (p: string) => `anyone on ${p}`,
    gate: "Gate",
    budget: "Budget",
    budgetLine: (used: string, budget: string | null) =>
      budget ? `${used} of ${budget}` : `${used} · no budget`,
    soft: "soft",
    /** The hearing rule with the ear: the same sentence the new-group sheet and the members drawer use. */
    hearsBefore: "In a group it hears only what ",
    hearsMentions: "mentions it",
    hearsMiddle: "; a mention steers this session, and its next words come back there as ",
    hearsAfter: (owner: string) => `, never as ${owner}.`,
    sayHello: "Say hello",
    openSession: "Open session",
    told: "What it was told",
    whoItJoined: "Who it joined",
    holdsGate: "holds the gate",
    crewmate: (owner: string) => `crewmate · ${owner}`,
    foot: (owner: string, project: string, when: string | null) =>
      `${owner} opened it on ${project}${when ? ` at ${when}` : ""}. The log keeps the join.`,
    /** The owner's toast on navy: "Checkout is in. Bo and Cy hold its gate." */
    isIn: (title: string, gate: readonly string[]) =>
      gate.length
        ? `${title} is in. ${list(gate)} hold${gate.length === 1 ? "s" : ""} its gate.`
        : `${title} is in.`,
  },

  /** The drawer "What <Checkout> was told": the welcome brief as a person reads it. */
  told: {
    title: (title: string) => `What ${title} was told`,
    close: "Close what it was told",
    heading: "The welcome brief",
    when: (when: string | null) => `${when ? `${when} · ` : ""}turn 0`,
    foot: "Written by the system from the ledger · kept in the log · replayable",
    asModel: "As the model reads it",
    tokens: (n: number) => `${n.toLocaleString("en-US")} tokens`,
    notRecorded:
      "The ledger has no record of this brief: the session was registered before briefs were kept.",
    dfoot: (owner: string) =>
      `${owner} wrote none of this; the system did, from the ledger, the way the handoff brief is written. The log keeps every version.`,
  },

  /**
   * The tour (tour, MOTION.md §10): five coach marks on the real session, in the product's
   * voice. Bodies read the policy so they say what this session does, not a fixture.
   */
  tour: {
    dialog: (n: number, of: number) => `Tour, step ${n} of ${of}`,
    step: (n: number, of: number) => `Step ${n} of ${of}`,
    skip: "Skip the tour",
    back: "Back",
    next: (what: string) => `Next · ${what}`,
    close: "Close the ring",
    /** "<Dee> is in the circle." */
    inCircle: (name: string) => `${name} is in the circle.`,
    reopen: "The tour lives in Settings whenever you want it back.",
    /** An arriving approval ends the tour: the ring closes and the card takes the halo. */
    endedByApproval: "An approval waits for you; the tour ends here. It lives in Settings.",
    keys: "→ ← esc",
    rail: {
      title: "The rail is the team.",
      body: "Every live agent is a card: what it is on, Solo or Team, who it is with, and what it has spent. Yours is here as soon as it starts.",
      next: "the stream",
    },
    stream: {
      title: "Everything is attributed.",
      body: "A person sets the goal. The agent answers with its tool steps underneath, each with what it cost. A note to the team goes to the people here and never to the agent. All of it replays, in order, for whoever comes next.",
      next: "the plan",
    },
    plan: {
      title: "Plans come first.",
      body: (min: number, average: number) =>
        `Before it writes a line the agent proposes steps with token estimates. The people here rate the plan; ${plural(min, "rating")} at ${average} or above open${min === 1 ? "s" : ""} it. Each step records what it took beside its estimate.`,
      bodyOff:
        "When a session is plan first, the agent proposes steps with token estimates before it writes a line, and the people here rate them. This session goes straight to work; a plan card appears when one is asked for.",
      tip: "Your rating counts once. A note helps the next person.",
      missing: "No plan yet: the card appears here when the agent proposes one.",
      next: "the release gate",
    },
    gate: {
      title: "The gate is held by the people who consume the code.",
      body: (rule: string, rating: number) =>
        `What cannot be undone waits at a release gate: ${rule}. An approve without a pick sends ${rating}.`,
      tip: "Approve stays live under the dim: a tour never blocks a vote.",
      missing:
        "Nothing waits at a gate right now: the notice appears in the stream when the agent asks.",
      next: "the composer",
    },
    composer: {
      title: "Agent, or Team.",
      body: "Agent steers this agent with a scope: goal, api, tests. It is weighed against everyone else's and applied at the next safe point. Team talks to the people here; it is kept in the log and never sent to the agent.",
    },
    settingsTitle: "Help",
    take: "Take the tour",
    takeDetail:
      "Five coach marks on a real session: the rail, the stream, the plan, the gate, the composer.",
    takeNext: "Opens on the next session you open.",
  },

  /** The bad moments (error-states, SYSTEM.md §8): what happened with a time, what still works, what Henosis is doing, one action. */
  bad: {
    asOf: (when: string) => `as of ${when}`,
    serverGone: "Henosis cannot reach its server right now.",
    youAreOffline: "You are offline.",
    serverLine: (host: string) =>
      `Your network is fine; the server at ${host} is not answering. Every session is logged there, so nothing anyone did is lost.`,
    offlineLine: "Henosis dials again the moment the browser says it is back.",
    again: (seconds: number) => `Trying again in ${seconds}s.`,
    lastSaw: (when: string) => `What it last saw · ${when}`,
    lastSawLine: (status: string, turn: number) => `${status}, turn ${turn}.`,
    nothingSeen: "This browser has not seen this session yet.",
    retry: "Retry",
    cli: (sessionId: string) => `henosis join ${sessionId} · the CLI sees the same thing`,
    /** A denied approval keeps both votes on the card: one voice does not carry a gate. */
    denied: "Denied",
    deniedAsk: (ask: string) => `The agent wanted to ${ask}.`,
    deniedSo: "The agent reads the denial and works around it.",
    oneVoice: "one voice does not carry a gate",
    /** A rejected plan: struck steps, the note as a quote, the one action. */
    rejectedSo:
      "The agent has stopped. It starts again when someone steers it; a revised plan will replace this card.",
    steerNew: "Steer towards a new plan",
  },

  /** Share and invite: the invite as the digest's hero, a person and an agent side by side. */
  invite: {
    title: "Invite",
    /** "Cy, Bo invites you to the circle." (the host's name is rendered in italic by the view). */
    heroBefore: (who: string) => (who.trim() ? `${who.trim()}, ` : ""),
    heroAfter: " invites you to the circle.",
    who: "Who to invite",
    whoHint: "Their name",
    person: "A person",
    personLine: "Opens the link and is in. ",
    /**
     * "Someone not on the project yet is added on the <project page> under Invite.": the view
     * sets the link between the two parts.
     */
    personFoot: {
      before: "Someone not on the project yet is added on the ",
      link: "project page",
      after: " under Invite.",
    },
    agent: "An agent",
    agentLine: "A runner or a harness joins the same session with one command.",
    /** The agent's own name for `--as`; the command shows the placeholder until one is typed. */
    agentName: "The agent's name",
    agentNameHint: "Its name",
    agentPlaceholder: "<agent name>",
    copyCommand: "Copy command",
    agentRule:
      "Same manners, same gate. It plans first and waits for ratings; irreversible steps wait at the release gate. Its owner answers for it; it never votes.",
  },

  /**
   * The workspace firewall and the guard (docs/21_network_and_guard.md): Settings, Workspace,
   * Network; a refused step in the stream; the guard's reason on an approval; the hosts a
   * session reached, in Details.
   */
  network: {
    title: "Network",
    pill: { allowlist: "Allowed hosts only", open: "Any public host" },
    intro: (strict: boolean) =>
      strict
        ? "What this workspace's agents can reach on the web. Nothing is reachable until a host is on the list."
        : "What the organisation's agents can reach on the web.",
    reading: "Reading the network settings",
    loadError: "The network settings could not be read.",
    retry: "Try again",
    memberLine: "An admin of the workspace sets this.",
    inherited:
      "This is what the server was started with. A change here becomes the organisation's own setting.",
    modeLabel: "Reach",
    mode: { allowlist: "Allowed hosts only", open: "Any public host" },
    modeLine: {
      allowlist: "Agents reach the hosts on the list and nothing else.",
      open: "Agents reach any public host on ports 80 and 443.",
    },
    openAsk: "Let agents reach any public host?",
    openAskLine:
      "An agent that was tricked could then send what it has read to a site nobody chose. The guard still holds outbound writes for a person.",
    openYes: "Open it",
    cancel: "Cancel",
    hostsTitle: "Allowed hosts",
    hostsEmpty: "No host is allowed yet. Agents cannot read the web.",
    hostsEmptyOpen: "No host is named.",
    addLabel: "Allow a host",
    addHint: "example.com or *.example.com",
    addEmpty: "Type a host, like example.com.",
    add: "Allow",
    adding: "Allowing",
    allowed: (host: string) => `${host} is allowed.`,
    remove: "Remove",
    removeLabel: (host: string) => `Remove ${host}`,
    removed: (host: string) => `${host} is off the list.`,
    forms:
      "*.example.com allows every subdomain, not example.com itself. A port other than 80 and 443 is named with the host: example.com:8443.",
    never: (strict: boolean) =>
      strict
        ? "Always refused, whatever the list says: loopback, private, link-local, carrier NAT and cloud metadata addresses, a redirect to one included."
        : "Cloud metadata addresses are always refused. An address inside your own network is reachable only when its host is named here.",
    guardLabel: "Guard",
    guard: { rules: "Rules", model: "Rules and model screen" },
    guardLine: {
      rules:
        "Once an agent has read private data or a web page, whatever it sends out waits for a person.",
      model:
        "The same rules, and before each outbound write the workspace's model is asked whether it follows from what people asked. It can hold a call. It cannot release one.",
    },
    screenMissing:
      "The screen runs on the workspace's own model key. Until one is connected, every outbound write waits for a person.",
    refusedTitle: "Refused attempts",
    refusedEmpty: "Nothing was refused.",
    /** "Bo's agent · Pricing notes · 6 min ago" */
    refusedBy: (who: string | null) => (who ? `${who}'s agent` : "An agent"),
    times: (n: number) => `${n} times`,
    allow: "Allow",
    allowLabel: (host: string) => `Allow ${host}`,
    dismiss: "Dismiss",
    dismissLabel: (host: string) => `Dismiss ${host}`,
    neverReachable: "never reachable",
    askedBy: (who: string) => `${who} asked for it`,
    saved: { allowlist: "Agents reach allowed hosts only.", open: "Agents reach any public host." },
    guardSaved: { rules: "The guard runs its rules.", model: "The guard also asks the model." },

    /** A refused step in the stream. */
    notice: {
      label: "Network refusal",
      kicker: "Network",
      guardKicker: "Guard",
      ask: (host: string) => `Ask an admin to allow ${host}`,
      asking: "Asking",
      asked: (workspace: string) => `Asked. ${workspace}'s admins have a notification.`,
      askedNobody:
        "Nobody is an admin here. Whoever runs the server allows hosts when starting it.",
      allow: (host: string) => `Allow ${host}`,
      allowedNow: (host: string) =>
        `${host} is allowed now. Say what you want again and the agent tries once more.`,
    },
    /** The guard's reason on an approval. */
    held: {
      label: "Why the guard held this",
      kicker: { rules: "Held by the guard", model: "Held by the model screen" },
      screen: "Model screen",
    },
    /** Details: what the session reached. */
    drawer: {
      title: "Network",
      none: "nothing reached",
      reached: (n: number) => `${n} host${n === 1 ? "" : "s"} reached`,
      empty: "This session has reached nothing outside.",
      refused: (n: number) => `${n} refused`,
      read: "The agent has read web content here. What it sends out waits for a person.",
      private: (sources: string) =>
        `The agent has read ${sources}. What it sends out waits for a person.`,
    },
    /** The step lines of the web tools. */
    steps: {
      fetch: (target: string) => ({
        ask: `read ${target}`,
        doing: `Reading ${target}`,
        done: `Read ${target}`,
        tried: `Read ${target}`,
      }),
      send: (target: string) => ({
        ask: `send data to ${target}`,
        doing: `Sending to ${target}`,
        done: `Sent to ${target}`,
        tried: `Send to ${target}`,
      }),
      fetched: "read",
      sent: "sent",
    },
  },

  /**
   * Model providers: the "Model keys" card in Settings, Workspace (one row per provider), the
   * provider and model pickers on an agent's profile, and the spend by provider on the team page.
   */
  providers: {
    title: "Model keys",
    /** A provider's name where the server gave none: a spend row, an older log. */
    label: (provider: string) =>
      provider === "anthropic"
        ? "Anthropic"
        : provider === "openai"
          ? "OpenAI"
          : provider === "google"
            ? "Google Gemini"
            : provider === "custom"
              ? "Custom endpoint"
              : provider === "demo"
                ? "Demo model"
                : provider === "server"
                  ? "Server's model"
                  : provider === "unrecorded"
                    ? "Not recorded"
                    : provider,
    /** The stand-in beside a member model's name, where no provider runs it. */
    standIn: "scripted",
    loading: "Reading the workspace's keys",
    failed: "The workspace's keys could not be read.",
    retry: "Try again",
    demoLine:
      "Agents here run the demo model, which only acts out a session. Connect a key for any provider below and every agent in this workspace runs on your own keys.",
    demoMember: (name: string) =>
      `Agents here run the demo model. An admin of ${name} can connect the workspace's own keys.`,
    serverLine: (model: string) =>
      `Agents here run on the server owner's model (${model}). Connect a key to run this workspace on its own.`,
    runningLine: (label: string, model: string) => `Agents here run on ${label} · ${model}.`,
    offlineLine:
      "This server has provider calls switched off, so agents run the demo model. A key connected here is stored without asking its provider.",
    needsModelLine: (label: string) =>
      `${label} is connected, but nothing runs on it until you pick its model.`,
    notConnected: "Not connected",
    connectOne: "Connect",
    connectLabel: (label: string) => `Connect ${label}`,
    keyLabel: (label: string) => `${label} API key`,
    keyHint: (provider: string) =>
      provider === "anthropic"
        ? "sk-ant-…"
        : provider === "openai"
          ? "sk-…"
          : provider === "google"
            ? "AIza…"
            : "the endpoint's token",
    keyKeep: "Leave empty to keep the key you connected",
    /** Where a key for this provider is made: the page, and the words of the link to it. */
    keyWhere: (provider: string): { href: string; text: string } | null =>
      provider === "anthropic"
        ? { href: "https://console.anthropic.com/settings/keys", text: "console.anthropic.com" }
        : provider === "openai"
          ? { href: "https://platform.openai.com/api-keys", text: "platform.openai.com" }
          : provider === "google"
            ? { href: "https://aistudio.google.com/apikey", text: "aistudio.google.com" }
            : null,
    keyWhereLead: (label: string) => `No key yet? Make one in your ${label} account at`,
    keyWhereTail: "It opens in a new tab.",
    keyPromise: (label: string) =>
      `The key is checked with ${label}, sealed on the server, and never shown again. Usage is billed by ${label} to the key's owner, not by Henosis.`,
    keyPromiseCustom:
      "The key is checked with your endpoint, sealed on the server, and never shown again. It is sent only to the address you give here.",
    connecting: (label: string) => `Checking with ${label}`,
    refused: (label: string) => `Refused by ${label}`,
    refusedLine: (label: string) =>
      `${label} turned this key down. Replace it, or check it again if you fixed it there.`,
    unreadableLine:
      "This server can no longer open the key it kept, so nothing runs on it. Connect the key again.",
    needsModel: "Pick a model",
    /** The same state as a member reads it: nothing they can pick. */
    noModel: "No model yet",
    isDefault: "Default",
    isDefaultHint: "What agents run on unless their own profile names another provider",
    makeDefault: "Make default",
    makeDefaultLabel: (label: string) => `Make ${label} the default`,
    madeDefault: (label: string) => `${label} is now the workspace default.`,
    checkLabel: (label: string) => `Check · ${label}`,
    replaceLabel: (label: string) => `Replace · ${label}`,
    disconnectLabel: (label: string) => `Disconnect · ${label}`,
    disconnectAsk: (label: string, last: boolean) =>
      last
        ? `Disconnect ${label}? Agents in this workspace go back to the demo model.`
        : `Disconnect ${label}? Agents that ran on it run on the workspace default.`,
    modelRow: "Model",
    modelDetail: (label: string) => `What runs on ${label} unless an agent's profile names another`,
    modelPick: "Pick a model",
    modelProviderDefault: (label: string, id: string) => `${label}'s default (${id})`,
    modelLabel: (label: string) => `Model · ${label}`,
    modelTyped: "Model id",
    modelTypedHint: (label: string) =>
      `${label} did not list its models here, so type the id as ${label} writes it.`,
    modelTypedOffline: (label: string) =>
      `Nobody can ask ${label} for its models while provider calls are off, so type the id as ${label} writes it.`,
    modelSave: "Save model",
    modelSaved: (id: string) => `Agents here now run ${id}.`,
    listFailed: (label: string) => `${label} did not list its models. Try again in a moment.`,
    // The custom endpoint
    customIntro:
      "Any OpenAI-compatible endpoint: OpenRouter, Mistral, Groq, or your own vLLM or Ollama serving open-source models.",
    customName: "Name",
    customNameHint: "what you call it, such as OpenRouter",
    customUrl: "Base URL",
    customUrlHint: "https://llm.example.com/v1",
    customPublic: "Here an endpoint is https on the public internet.",
    customPrivate:
      "This server runs on your own network, so http and private hosts are allowed here.",
    customAt: (url: string) => `at ${url}`,
    // An agent's profile
    workspaceDefault: "Workspace default",
    workspaceDefaultHint: (label: string, model: string) =>
      `Runs on the workspace default, now ${label} · ${model}`,
    providerHint: "A provider your workspace connected a key for",
    providerGone: (label: string) =>
      `${label} is not connected in your workspace, so this agent runs as the demo model until it is.`,
    modelOwn: (label: string, model: string) =>
      model ? `${label}'s workspace model (${model})` : `${label}'s workspace model`,
    modelOwnHint: "A model for this agent alone, from the provider's own list",
    // Spend
    spendTitle: "Tokens by provider",
    spendPeopleTitle: "Tokens by person and provider",
    spendNoun: "provider",
    /** The sentence under the person-and-provider chart: who, on which provider, took the most. */
    pairOnly: (name: string, provider: string) => `All of it was ${name} on ${provider}.`,
    pairTop: (name: string, provider: string, pct: number) =>
      `${name} on ${provider} took ${pct}% of the tokens.`,
    pairEven: "Even spread; no one person on one provider is over a third.",
    spendModels: (models: string[]) =>
      models.length > 2
        ? `${models.slice(0, 2).join(", ")} +${models.length - 2}`
        : models.join(", "),
  },

  /**
   * Team skills (docs/22_skills.md): the library page, the cards a session shows, the line a
   * used skill leaves in the stream, and the composer's saved prompts.
   */
  skills: {
    title: "Skills",
    /** The rail's entry; with more than one workspace it says whose. */
    rail: "Skills",
    orgSkills: (org: string) => `${org} skills`,
    all: "All skills",
    lede: (active: number, where: string) =>
      active === 0
        ? `No skill is in use in ${where} yet.`
        : `${active} skill${active === 1 ? " is" : "s are"} in use in ${where}. Every agent here is told of ${active === 1 ? "it" : "them"} at the start of a turn.`,
    ledeProposed: (n: number) =>
      n === 0 ? "" : `${n} ${n === 1 ? "draft waits" : "drafts wait"} for a lead.`,
    what: "A skill is a saved recipe for a kind of task: a name, when it applies, and what to do. Agents read one when it applies.",
    loading: "Reading the skills",
    failed: "The skills could not be read.",
    retry: "Try again",
    unreachable: "The server did not answer. Check the connection and try again.",
    notYoursTitle: "These skills are not yours to read",
    notYoursLine: "Skills belong to one workspace, and are read by its members.",
    noWorkspaceTitle: "No workspace yet",
    noWorkspaceLine: "Skills belong to a workspace. Make or join one first.",
    missingTitle: "That skill is not here",
    missingLine: "It may have been renamed, or it belongs to another workspace.",
    // the list
    filters: { active: "In use", prompt: "Prompts", retired: "Retired" } as Record<string, string>,
    filter: "Which skills",
    search: "Find a skill",
    none: "Nothing matches.",
    emptyTitle: "No skills yet",
    emptyLine:
      "A skill is drafted here when a session is corrected and then goes well. You can also write one, or bring some in.",
    emptyPrompts:
      "No saved prompts yet. A session offers to save one when its first try is approved with a high rating.",
    emptyRetired: "Nothing was retired.",
    write: "Write a skill",
    importButton: "Import",
    exportButton: "Export",
    exported: (n: number) => `Exported ${n} skill${n === 1 ? "" : "s"}.`,
    nothingToExport: "There is nothing to export yet.",
    status: { proposed: "proposed", active: "in use", retired: "retired" } as Record<
      string,
      string
    >,
    kind: { recipe: "skill", prompt: "prompt" } as Record<string, string>,
    scopeWorkspace: "Whole workspace",
    scopeProject: (name: string) => `Project ${name}`,
    uses: (n: number) => (n === 0 ? "not used yet" : `used ${n} time${n === 1 ? "" : "s"}`),
    version: (n: number) => `v${n}`,
    cameFrom: {
      session: (title: string) => `from the session ${title}`,
      prompt: (title: string) => `a prompt from ${title}`,
      hand: (who: string) => `written by ${who}`,
      import: (from: string) => (from ? `imported from ${from}` : "imported"),
    },
    // proposals
    proposals: "Drafts waiting for a lead",
    proposalsLine:
      "Drafted from sessions that were corrected and then went well, or proposed by a member. Nothing here is told to an agent until it is kept.",
    keep: "Keep",
    edit: "Edit",
    dismiss: "Dismiss",
    retire: "Retire",
    restore: "Restore",
    download: "Download SKILL.md",
    keepLabel: (name: string) => `Keep ${name}`,
    editLabel: (name: string) => `Edit ${name}`,
    dismissLabel: (name: string) => `Dismiss ${name}`,
    memberWaits: "A lead or an admin keeps it.",
    kept: (name: string) => `${name} is in use. Agents are told of it from their next turn.`,
    dismissed: (name: string) => `${name} was dismissed. It is under Retired if you want it back.`,
    retired: (name: string) => `${name} was retired. No agent is told of it any more.`,
    restored: (name: string) => `${name} is in use again.`,
    actionFailed: (what: string) => `Could not ${what}`,
    // the setting
    setting: "How drafts are kept",
    autoKeep: "Keep drafts automatically",
    autoKeepLine:
      "Off, a draft waits here until a lead keeps it. On, a draft from a session is in use at once, with nobody reading it first.",
    autoKeepAdmin: "An admin of the workspace chooses this.",
    autoKeepOn: "Drafts are kept automatically now.",
    autoKeepOff: "Drafts wait for a lead again.",
    // reading one
    whenToUse: "When to use it",
    body: "What to do",
    origin: "Where it came from",
    originHand: (who: string, when: string) => `Written by ${who}${when ? ` on ${when}` : ""}.`,
    originImport: (from: string, who: string, when: string) =>
      `Imported${from ? ` from ${from}` : ""} by ${who}${when ? ` on ${when}` : ""}.`,
    originSession: "Drafted from the session",
    originPrompt: "A prompt that was approved first time in",
    atTurn: (n: number) => `turn ${n}`,
    openAtTurn: (title: string, n: number | null) =>
      n ? `Open ${title} at turn ${n}` : `Open ${title}`,
    directive: "The directive",
    corrections: "What the team corrected",
    noCorrections: "Nobody corrected anything.",
    correction: {
      "plan.revised": (who: string, about: string) => `${who} ${about || "sent the plan back"}`,
      "plan.rated": (who: string, about: string) => `${who} ${about || "rated the plan low"}`,
      "step.denied": (who: string, about: string) => `${who} ${about || "denied a step"}`,
      "step.rated": (who: string, about: string) => `${who} ${about || "rated a step low"}`,
      steered: (who: string) => `${who} steered mid-turn`,
      asked: (who: string) => `${who} asked for a skill`,
    } as Record<string, (who: string, about: string) => string>,
    draftedAssembled: "The draft was assembled from the session's log, without a model.",
    draftedModel: (model: string, tokens: number) =>
      `The draft was written by ${model || "the workspace's model"} on the workspace's own key${tokens ? `, for ${tokens.toLocaleString("en-US")} tokens` : ""}.`,
    ratedAt: (n: number) => `Approved with a rating of ${n}.`,
    keptBy: (who: string, when: string) => `Kept by ${who}${when ? ` on ${when}` : ""}.`,
    keptAuto: (when: string) => `Kept automatically${when ? ` on ${when}` : ""}.`,
    retiredBy: (who: string, when: string) => `Retired by ${who}${when ? ` on ${when}` : ""}.`,
    usedBy: "Sessions that used it",
    usedNone: "No agent has read it yet.",
    usedMore: (n: number) => `and ${n} earlier`,
    history: "History",
    historyNone: "It has not been edited.",
    historyRow: (v: number, who: string, when: string) =>
      `Version ${v}, replaced by ${who}${when ? ` on ${when}` : ""}`,
    historyCurrent: (v: number) => `Version ${v} is the one above.`,
    showVersion: "What it said",
    // the editor
    newTitle: "Write a skill",
    editTitle: (name: string) => `Edit ${name}`,
    name: "Name",
    nameHint: "Lower case, digits and hyphens. Agents call it by this.",
    description: "When to use it",
    descriptionHint: "One paragraph. This is all an agent is told before it reads the skill.",
    bodyField: "What to do",
    bodyHint: "Markdown. Steps the agent follows; name a file in backticks if it should write one.",
    scope: "Scope",
    kindField: "Kind",
    kindRecipe: "A skill agents follow",
    kindPrompt: "A prompt people start from",
    note: "What changed",
    noteHint: "Optional. Kept with the earlier version.",
    bodyView: "Write or preview",
    writeTab: "Write",
    previewTab: "Preview",
    previewEmpty: "Nothing to preview yet.",
    save: "Save",
    saveNew: (leads: boolean) => (leads ? "Save and use" : "Propose"),
    saving: "Saving",
    cancel: "Cancel",
    saved: (name: string, v: number) => `${name} is saved as version ${v}.`,
    proposed: (name: string) => `${name} is proposed. A lead or an admin keeps it.`,
    needsAll: "A skill needs a name, a description and a body.",
    notAllowedEdit: "Only a lead or an admin of the workspace edits a skill.",
    // import
    importTitle: "Import skills",
    importLine:
      "A bundle exported from a workspace, or one SKILL.md. Pick a file or paste its text.",
    importFile: "A bundle or a SKILL.md",
    importPaste: "Or paste it here",
    importDo: "Import",
    importing: "Importing",
    imported: (n: number, leads: boolean) =>
      `${n} skill${n === 1 ? "" : "s"} imported${leads ? "" : " as proposals"}.`,
    importEmpty: "Pick a file or paste some text first.",
    close: "Close",
    // in a session
    used: "Used the skill",
    usedTried: "Looked for the skill",
    step: (name: string) => ({
      ask: `read the skill ${name}`,
      doing: `Reading the skill ${name}`,
      done: `Used the skill ${name}`,
      tried: `Look for the skill ${name}`,
    }),
    card: {
      region: "Skills from this session",
      title: "A skill from this session:",
      drawnFrom: "Drawn from",
      signals: {
        "plan.revised": "a plan sent back and then approved",
        "plan.rated": "a plan rated low and then approved",
        "step.denied": "a step denied and then approved",
        "step.rated": "a step rated low and then approved",
        steered: "a steer mid-turn that ended well",
        asked: "someone asking for it",
      } as Record<string, string>,
      drafting: "Drafting a skill from this session",
      keptLine: (name: string) => `${name} is in use across the workspace.`,
      open: "Read it",
      promptTitle: "This prompt worked first time.",
      promptLine: (rating: number) =>
        `It was approved with a rating of ${rating} and nobody had to correct it. Save it so the others can start from it.`,
      savePrompt: "Save this prompt",
      notNow: "Not now",
      promptName: "A name for it",
      promptSaved: (name: string, leads: boolean) =>
        leads
          ? `${name} is saved. Anyone here can start from it.`
          : `${name} is proposed. A lead or an admin keeps it.`,
    },
    prompts: {
      button: "Prompts",
      title: "Start from a saved prompt",
      filter: "Find a prompt",
      none: "No saved prompts match.",
      by: (who: string) => (who ? `kept by ${who}` : ""),
      use: (name: string) => `Start from ${name}`,
      manage: "All prompts",
    },
  },

  /**
   * The Work panel (work/WorkPanel.tsx, docs/23_work_panel.md): the files, the changes and the
   * document beside the conversation; the project page's Work section; the resume line.
   */
  work: {
    title: "Work",
    /** The top row's button, and what it says when pressed. */
    open: "Work",
    openTitle: (files: number) =>
      files === 0 ? "Work: no files yet" : `Work: ${plural(files, "file")} beside the conversation`,
    close: "Close work",
    face: "Files or changes",
    files: "Files",
    changes: "Changes",
    whereTitle: "The branch you are on. The panel follows the branch and the turn you look at.",
    asOfTurn: (turn: number) => `as of turn ${turn}`,
    filesLabel: (branch: string) => `Files on ${branch}`,
    fileRow: (
      path: string,
      who: string | null,
      turn: number | null,
      unread: boolean,
      conflict: boolean,
    ) =>
      [
        path,
        who && turn !== null ? `last written by ${who} in turn ${turn}` : "",
        unread ? "changed since you read it" : "",
        conflict ? "has conflict marks" : "",
      ]
        .filter(Boolean)
        .join(", "),
    conflict: "conflict",
    filesFoot: "Each file names who wrote it last and in which turn.",
    emptyTitle: "No files yet.",
    emptyLine: "What the agent writes, and what you write, shows here as it lands in the log.",
    emptyPast: "The workspace was empty at this point of the session.",
    emptyFile: "This file is empty.",
    viewAs: "Read as",
    views: { document: "Document", preview: "Preview", source: "Source" },
    copyLink: "Copy the link to this file",
    linkCopied: "Link copied. It opens this file in this session.",
    linkNotCopied: "The link could not be copied.",
    seeChanges: "Changes",
    lastBy: "Last written by",
    openFile: "Open the file",
    edit: "Edit",
    editing: (path: string) => `Editing ${path}`,
    save: "Save",
    saving: "Saving…",
    cancel: "Cancel",
    saved: (path: string) => `Saved ${path}. The log records it in your name.`,
    editFoot: "Saving records the file in the session log, in your name, on this branch.",
    editOffline: "Not connected. Your text stays here until you are back.",
    tooLong: (max: number) =>
      `A file edited here holds ${max.toLocaleString("en-US")} characters at most.`,
    moved: "This file changed while you were editing.",
    movedBy: (who: string, turn: number) =>
      `${who} changed this file in turn ${turn} while you were editing.`,
    movedLine: "Your text is kept. Saving it would replace the newer version.",
    keepMine: "Edit over the new version",
    reading: (path: string) => `Reading ${path}`,
    readFailed: (path: string) => `Could not read ${path}.`,
    retry: "Retry",
    notHeldTitle: "This server no longer holds this version.",
    notHeldLine:
      "The log still says who wrote it and in which turn. Its content was kept on a server that has since been replaced.",
    goneTitle: (path: string) => `${path} is not in the workspace.`,
    goneLine: "It was deleted, or it lives on another branch.",
    gonePast: "It did not exist at this point of the session.",
    sourceOf: (path: string) => `Source of ${path}`,
    sourceCut: (shown: number, all: number) =>
      `Showing the first ${shown.toLocaleString("en-US")} of ${all.toLocaleString("en-US")} lines.`,
    documentOf: (path: string) => `Document ${path}`,
    docFoot: "Select a passage to ask about it or to have it changed.",
    docFootPast: "This is the document as it was. Return to now to ask about it or change it.",
    passageLabel: "The selected passage",
    linesOf: (from: number, to: number) =>
      from === to ? `line ${from}` : `lines ${from} to ${to}`,
    ask: "Ask about this",
    change: "Change this",
    clearPassage: "Clear the selection",
    changedMark: "Changed:",
    changedSince: (n: number, who: string | null, turn: number | null) =>
      `${n === 0 ? "This document changed" : `${plural(n, "passage")} changed`} since you read it${
        who && turn !== null ? `, last by ${who} in turn ${turn}` : ""
      }.`,
    changedNotHeld:
      "This document changed since you read it. The version you read is no longer held, so the passages are not marked.",
    markRead: "Mark read",
    showChanged: "Show",
    linkNotInWorkspace: (path: string) => `${path} is not in the workspace`,
    image: (alt: string) => (alt ? `[image: ${alt}]` : "[image]"),
    taskDone: "Done",
    taskOpen: "Not done",
    staticPreview: "Static preview",
    previewLine:
      "The page runs here on its own. Nothing is fetched from the network, and links and forms do nothing.",
    previewOf: (path: string) => `Preview of ${path}`,
    reload: "Reload",
    notLoaded: "Not loaded: ",
    pageLeft: "The page tried to go somewhere else, so the preview was put away.",
    span: "Show",
    wholeSession: "The whole session",
    turnOption: (turn: number, files: number) => `Turn ${turn} · ${plural(files, "file")}`,
    changedFiles: (n: number) => `${plural(n, "file")} changed`,
    noChangesTitle: "Nothing has changed.",
    noChangesLine: "A write shows here as a diff the moment it lands.",
    noChangesPast: "Nothing had been written at this point of the session.",
    changeOf: (path: string) => `Change to ${path}`,
    diffOf: (path: string) => `Diff of ${path}`,
    added: "new",
    deleted: "deleted",
    countsLabel: (plus: number, minus: number) =>
      `${plural(plus, "line")} added, ${plural(minus, "line")} removed`,
    overTurns: (n: number, turn: number) => `${n} changes · last in turn ${turn}`,
    fromStep: (k: number, m: number) => `Step ${k} of ${m}:`,
    fromDirection: (who: string) => `From ${who}'s direction:`,
    fromBranch: (branch: string) => `United from ${branch}`,
    ownEdit: "Edited by hand",
    tooLarge: (before: number, after: number) =>
      `Too large to show as a diff: ${before.toLocaleString("en-US")} lines before, ${after.toLocaleString("en-US")} after.`,
    sameText: "The lines are the same. Only the line endings differ.",
    hunk: (a: number, an: number, b: number, bn: number) => `@@ -${a},${an} +${b},${bn} @@`,
    lineAdded: " added",
    lineRemoved: " removed",
    /** The step line's way into the panel ("Wrote PLAN.md"). */
    openChange: (path: string) => `Open the change to ${path}`,
    /** Resume: where the session was left, in one line (the handoff brief's first facts). */
    resumed: "Resumed",
    recap: (f: { turn: number; status: string; last: string; open: number; files: number }) =>
      [
        f.turn === 0 ? "The agent has not started" : `Left at turn ${f.turn}, ${f.status}`,
        f.last,
        f.open ? `${plural(f.open, "thing")} still open` : "",
        f.files ? `${plural(f.files, "file")} in the workspace` : "",
      ]
        .filter(Boolean)
        .map((part) => part.replace(/[.\s]+$/, ""))
        .join(" · "),
    readBrief: "Read the brief",
    dismissRecap: "Put the recap away",
    /** The project page's Work section. */
    project: {
      title: "Work",
      count: (files: number, sessions: number) =>
        `${plural(files, "file")} from ${plural(sessions, "session")}`,
      line: "Everything the project's sessions wrote. Each file leads back to the session that made it.",
      empty: "Nothing has been written yet.",
      emptyLine:
        "When an agent or a person writes a file in a session, it is listed here with the way back to that session.",
      loadFailed: "Could not load the project's work.",
      kinds: {
        document: "document",
        page: "page",
        code: "code",
        data: "data",
        text: "text",
      } as Record<string, string>,
      by: (who: string, turn: number) => `${who} · turn ${turn}`,
      open: "Open",
      openLabel: (path: string, session: string) => `Open ${path} in ${session}`,
      resume: "Resume",
      resumeLabel: (session: string) => `Resume ${session}`,
      showAll: (n: number) => `Show all ${n}`,
      showFewer: "Show fewer",
      ago: (ms: number) => {
        const m = Math.max(0, Math.round(ms / 60_000));
        if (m < 1) return "just now";
        if (m < 60) return `${m} min ago`;
        const h = Math.round(m / 60);
        if (h < 48) return `${plural(h, "hour")} ago`;
        const d = Math.round(h / 24);
        if (d < 60) return `${plural(d, "day")} ago`;
        return `${plural(Math.round(d / 30), "month")} ago`;
      },
      agoTitle: "When this server first stored that version of the file.",
      noTime: "time not kept",
      /** Table heads, for a reader that reads rows. */
      heads: { file: "File", session: "Session", by: "Last written by", when: "When" },
    },
  },
  // ---- connectors: the team's tools an agent acts in (docs/24_connectors.md) --------------
  connectors: {
    reading: "Reading the connectors",
    loadError: "The connectors could not be read.",
    retry: "Try again",
    status: {
      ok: "Connected",
      failing: "Not answering",
      refused: "Refused by the firewall",
      unchecked: "Not checked",
    },
    token: (last4: string) => `token ending ${last4}`,
    noToken: "no token",
    addedBy: (name: string) => `added by ${name}`,
    sharedBy: (name: string) => `shared with you by ${name}`,
    check: "Check",
    checking: "Checking",
    checkLabel: (name: string) => `Check ${name}`,
    checked: (name: string, status: string) =>
      status === "ok" ? `${name} answers.` : `${name} did not answer as a connector.`,
    remove: "Remove",
    removeLabel: (name: string) => `Remove ${name}`,
    removeAsk: (name: string) => `Remove ${name}? Its token is forgotten.`,
    removed: (name: string) => `${name} is removed.`,
    cancel: "Cancel",
    added: (name: string) => `${name} is added.`,
    addedAllowed: (name: string, host: string) =>
      `${name} is added. ${host} was added to the allowed hosts.`,
    noTools: "It lists no tools.",
    toolsUnknown: "Its tools are not known yet. Check it once it answers.",
    toolsSummary: (on: number, all: number) =>
      on === all ? `${plural(all, "tool")}` : `${on} of ${plural(all, "tool")} on`,
    toolsOf: (name: string) => `Tools of ${name}`,
    reads: "reads",
    writes: "writes",
    toolSwitch: (name: string) => `Offer ${name} to agents`,
    toolOn: "on",
    toolOff: "off",
    /** The word at the right of a step whose result this person may not read. */
    withheld: "not shared with you",
    workspace: {
      title: "Connectors",
      intro:
        "The team's tools every member's agent can act in: a tracker, a docs system. Each is a remote MCP server, reached through the workspace's firewall. A tool that writes asks a person first.",
      empty: "No connector yet. Agents cannot act in the team's tools.",
      memberLine: "An admin of the workspace adds connectors.",
      othersTitle: "People's own connectors",
      othersLine:
        "Added by a member for themselves. You can see that they exist and remove them. You cannot use them.",
    },
    yours: {
      section: "Your connectors",
      title: "Your connectors",
      titleIn: (workspace: string) => `Your connectors in ${workspace}`,
      intro:
        "Your own access: your inbox, your calendar. Your agent uses one only while everyone in the conversation has it. When someone who does not joins, it is set aside, and what it returned is not shown to them.",
      empty: "You have no connector of your own.",
      shareTitle: "Shared with",
      shareNobody: "There is nobody else in the workspace yet.",
      shareLine:
        "A person you share it with can be in the conversation while your agent uses it, and reads what it returned.",
    },
    add: {
      title: (scope: "workspace" | "personal") =>
        scope === "workspace" ? "Add a connector" : "Add a connector of your own",
      name: "Name",
      nameHintWorkspace: "Tracker",
      nameHintYours: "Mailbox",
      nameMissing: "Give the connector a name.",
      url: "Address",
      urlHint: "https://mcp.example.com/mcp",
      urlMissing: "Give the address of the connector's server.",
      token: "Token, when it asks for one",
      tokenHint: "Sent as a bearer token. Sealed, and never shown again.",
      tokenUnavailable: "This server keeps no tokens.",
      submit: "Add connector",
      adding: "Adding",
      allowLine: "Adding it allows its host on the workspace's network list in the same step.",
      memberAllowLine: "Its host has to be on the workspace's allowed list. An admin adds hosts.",
      strictLine:
        "Sign-in flows to other services are not built: a connector is an address and a token.",
    },
    session: {
      title: "Connectors",
      inUse: (n: number) => `${n} in use`,
      aside: (n: number) => `${n} set aside`,
      inUseLabel: "Connectors in use",
      asideLabel: "Connectors set aside",
      tools: (n: number) => plural(n, "tool"),
      loadError: "The connectors could not be read.",
    },
  },
  /**
   * The desk, its questions and follow-ups, and private sessions
   * (docs/25_desk_and_followups.md, docs/07 "Private sessions").
   */
  desk: {
    name: "The desk",
    kind: "Desk",
    askTitle: "Ask the desk",
    askLine:
      "It answers from what the team has written down and says where each answer came from. When the record does not hold it, it asks the person who would know.",
    askLabel: "Your question for the desk",
    askPlaceholder: "Where is Billing page? Which database does staging use?",
    askIn: "Workspace",
    ask: "Ask",
    asking: "Looking it up",
    askAgain: "Ask something else",
    needsQuestion: "Write a question first.",
    failed: "The desk could not be reached. Try again.",
    retry: "Try again",
    sources: "Sources",
    sourceWhere: (label: string, where: string) => `${label} · ${where}`,
    byRecord: "Assembled from the record, word for word.",
    byModel: "Written by your workspace's model from these sources.",
    askedNote: (name: string) => `${name} has the question in their inbox. Nothing more to do.`,
    /** In a group. */
    mentionSub: "the workspace's own agent · answers from the record",
    chatMeta: "answered from the record",
    chatTo: (name: string) => `to ${name}`,
    /** The inbox's opening line when nothing else needs the person. */
    inboxLede: (n: number) =>
      n === 1 ? "One thing from the desk waits on you." : `${n} things from the desk wait on you.`,
    /** The inbox. */
    questionsTitle: "Questions for you",
    questionsWhy: "Someone needs an answer only you have.",
    fromAgent: (owner: string) => `${owner}'s agent asks you`,
    fromDesk: (asker: string) => `The desk asks you, for ${asker}`,
    askedIn: (place: string) =>
      place === "the home page" ? "asked on the home page" : `asked in ${place}`,
    becauseYou: (why: string) => `Asked of you because ${why}.`,
    answerLabel: "Your answer",
    answerPlaceholder: "Write what you know. It goes back to whoever asked.",
    remember: "Remember this",
    rememberHint:
      "Kept in team memory in your name, so the same question is answered from there next time.",
    noRemember: "Asked from a private session, so your answer is not kept in team memory.",
    send: "Send answer",
    sending: "Sending",
    needsAnswer: "Write an answer first.",
    answered: "Sent. It went back to whoever asked.",
    answeredKept: "Sent, and kept in team memory.",
    remindersTitle: "Still waiting on you",
    remindersWhy: "The desk reminds you once per step. Snooze it, or say it is not yours.",
    waited: (words: string) => `waiting ${words}`,
    open: "Open",
    snooze: "Snooze a day",
    notMine: "Not mine",
    notMineHint: "The project's lead is told instead.",
    snoozed: "Snoozed. You will be reminded tomorrow.",
    handed: "The lead was told. It will not come back to you.",
    youAsked: "You asked",
    waitingOn: (name: string) => `waiting on ${name}`,
    loadFailed: "The desk's questions could not be read.",
    /** Settings → Workspace → Follow-ups. */
    followTitle: "Follow-ups",
    followIntro:
      "The desk reminds a person of what waits on them: an approval, a plan to rate, a question, a mention that asked something, a blocked session. Once per step, and never of a thing already decided.",
    followOn: "Remind people",
    followOff: "Reminders are off. Nothing is followed up.",
    first: "First reminder after",
    second: "Second reminder after",
    lead: "Tell the project's lead after",
    hours: "hours",
    hoursOf: (n: number) => `${n} hours`,
    workingHours: "Count working hours only",
    workingHoursHint: "Monday to Friday, 09:00 to 17:00, in the time zone of whoever saved this.",
    weeklyDigest: "Post a weekly status digest in each project's group",
    save: "Save",
    saving: "Saving",
    saved: "Follow-ups saved.",
    readOnly: "A lead or an admin changes these.",
    sweepNote:
      "The desk looks every five minutes while the server runs. On the hosted service it looks when somebody uses the workspace, at most that often.",
    checkNow: "Look now",
    checked: (n: number) =>
      n === 0 ? "Nothing new to remind." : `${n} reminder${n === 1 ? "" : "s"} sent.`,
    reading: "Reading the follow-ups",
    yes: "On",
    no: "Off",
    /** The manager's view. */
    staleTitle: "Waiting on people",
    staleLine: "What has waited past the first reminder, and who the desk reminded.",
    staleEmpty: "Nothing has waited past the first reminder.",
    staleOn: (names: string) => `on ${names}`,
    remindedNone: "nobody reminded yet",
    reminded: (name: string, times: number) =>
      `reminded ${name} ${times === 1 ? "once" : times === 2 ? "twice" : `${times} times`}`,
    leadTold: (name: string) => `${name} was told as the lead`,
    kinds: {
      approval: "Approval",
      plan: "Plan",
      question: "Question",
      mention: "Mention",
      blocked: "Blocked",
    } as Record<string, string>,
    digestNow: "Post status digest",
    digestPosted: "The digest is in the project's group.",
    digestNoGroup: "This project has no group to post in. Make one scoped to the project first.",
  },
  privacy: {
    badge: "Private",
    /** What a lead reads in place of a private session's title. */
    hiddenTitle: "Private session",
    leadSees: "you see that it exists and what it spends, not its title or contents",
    newPrivate: "Private",
    newPrivateHint:
      "Only you and the people you share it with can find or open it. A lead sees that it exists and what it spends.",
    title: "Who can find it",
    switchLabel: "Private session",
    openLine: (project: string) => `Open: anyone on ${project} can find it and open it.`,
    privateLine:
      "Private: only you and the people below can find it, open it, search it or read its files.",
    linkLine: "The link opens for the people on its list, and for nobody else.",
    leadLine:
      "A lead of the project still sees that a private session exists and what it spends, never its title or contents.",
    unsendLine: "Making it private does not unsend what people have already read.",
    notOwner: "Only the session's owner changes this.",
    sharedWith: "Shared with",
    nobody: "Nobody yet. Add a person below.",
    shareWith: "Share with",
    pick: "Pick a person",
    add: "Add",
    remove: (name: string) => `Stop sharing with ${name}`,
    madePrivate: "This session is private now.",
    madeOpen: "This session is open to the project again.",
    reading: "Reading who can find it",
    failed: "That did not save. Try again.",
    gone: "This session is private, and you are not on its list.",
  },
  /** Governance (docs/26_governance.md): the audit trail, spend limits, export and retention. */
  governance: {
    auditTitle: "Audit trail",
    auditIntro:
      "One row for every time an agent ran: which agent, who asked, what it touched, what it changed, and where in the log it is.",
    ruleAdmin:
      "Admins read the whole workspace. Of a private session you are not on the list of, you see that a run happened, who asked, the model, the tokens and where it went, never a file name, a command or a step.",
    ruleLead:
      "You read the projects you lead. Of a private session you are not on the list of, you see that a run happened, who asked, the model, the tokens and where it went, never a file name, a command or a step.",
    openAudit: "Open the audit trail",
    workspaceLabel: "Workspace",
    reading: "Reading the audit trail",
    loadError: "The audit trail could not be read.",
    retry: "Try again",
    notAllowed:
      "The audit trail is read by the workspace's admins, and by leads for their own projects.",
    notFound: "That workspace does not exist.",
    noWorkspace: "You are in no workspace yet, so there is no trail to read.",
    back: "Back to Settings",
    empty: "No agent has run in this workspace yet.",
    emptyFiltered: "Nothing matches these filters.",
    clear: "Clear filters",
    filters: "Filters",
    apply: "Apply",
    notAllowedTitle: "For admins and leads",
    filtersCount: (n: number) => (n ? `Filters (${n})` : "Filters"),
    from: "From",
    to: "To",
    person: "Asked by",
    anyone: "Anyone",
    agent: "Agent",
    anyAgent: "Any agent",
    project: "Project",
    anyProject: "Any project",
    session: "Session",
    sessionHint: "A session's id",
    action: "Action",
    anyAction: "Any action",
    destination: "Destination",
    destinationHint: "A host or a connector",
    changedOnly: "Changed something",
    kinds: {
      turn: "Session agent",
      council: "Council member",
      desk: "Desk",
      "skill-draft": "Skill draft",
      guard: "Guard screen",
      export: "Workspace export",
      delete: "Deletion",
      policy: "Setting changed",
      admin: "Admin action",
    } as Record<string, string>,
    actions: {
      read: "Read files",
      write: "Wrote files",
      command: "Ran commands",
      web: "Read the web",
      send: "Sent something out",
      connector: "Used a connector",
      memory: "Used memory",
      skill: "Read a skill",
      plan: "Did plan steps",
      approval: "Asked for approval",
    } as Record<string, string>,
    colWhen: "When",
    colAgent: "Agent",
    colAsked: "Asked by",
    colWhere: "Where",
    colTouched: "Touched",
    colChanged: "Changed",
    colTokens: "Tokens",
    noTime: "Before times were kept",
    noTimeHint: "This run is from before the server kept the time of each turn.",
    nobody: "Nobody named",
    turnOf: (turn: number, branch: string | null) =>
      branch && branch !== "main" ? `turn ${turn} on ${branch}` : `turn ${turn}`,
    touched: (n: number) => (n === 0 ? "nothing" : `${n} ${n === 1 ? "thing" : "things"}`),
    rowLabel: (agent: string, when: string) =>
      `${agent}, ${when}. Show what it touched and changed.`,
    showing: (from: number, to: number, total: number) =>
      `${from.toLocaleString("en-US")} to ${to.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`,
    rows: (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "run" : "runs"}`,
    newer: "Newer",
    older: "Older",
    exportCsv: "Export CSV",
    exportJson: "Export JSON",
    exporting: "Exporting",
    exported: (name: string) => `${name} is in your downloads.`,
    exportFailed: "The export did not arrive. Try again.",
    verifyAll: "Verify all",
    verifying: "Verifying",
    verifyOne: "Verify this log",
    verifiedAll: (intact: number, checked: number, events: number) =>
      checked === 0
        ? "No session log is in this query."
        : intact === checked
          ? `${checked.toLocaleString("en-US")} of ${checked.toLocaleString("en-US")} logs are intact. ${events.toLocaleString("en-US")} events were hashed again and every chain holds.`
          : `${intact.toLocaleString("en-US")} of ${checked.toLocaleString("en-US")} logs are intact.`,
    brokenLine: (id: string, branch: string, seq: number, reason: string) =>
      `${id} does not verify: branch ${branch}, event ${seq}, ${reason}.`,
    verifiedOne: (events: number, branches: number) =>
      `The log is intact: ${events.toLocaleString("en-US")} events on ${branches} ${branches === 1 ? "branch" : "branches"} hash to the ids they carry.`,
    brokenOne: (branch: string, seq: number, reason: string) =>
      `The log does not verify: branch ${branch}, event ${seq}, ${reason}.`,
    verifyFailed: "The log could not be checked. Try again.",
    detailTitle: (agent: string) => `What ${agent} did`,
    close: "Close",
    which: "Which agent",
    on: "Ran on",
    asked: "Who asked",
    spender: "Tokens count as",
    outcome: "Ended",
    touchedTitle: "What it touched",
    changedTitle: "What it changed",
    filesRead: "Files read",
    memoryRead: (n: number) => `Looked in memory ${n === 1 ? "once" : `${n} times`}`,
    hosts: "Web hosts reached",
    connectors: "Connectors read",
    skills: "Skills read",
    filesChanged: "Files written",
    lines: (added: number | null, removed: number | null) =>
      added === null ? "" : `+${added} -${removed ?? 0}`,
    fileDeleted: "deleted",
    commands: "Commands run",
    sends: "Sent out",
    sendTo: (tool: string, destination: string) => `${tool} to ${destination}`,
    memoryWritten: "Memory written",
    planSteps: "Plan steps done",
    refused: "Refused by the firewall",
    approvals: "Approvals",
    approvalLine: (call: string, decision: string, names: string) =>
      `${call || "A call"} ${decision}${names ? ` by ${names}` : ""}`,
    decision: { approved: "approved", denied: "denied", pending: "still waiting" } as Record<
      string,
      string
    >,
    tools: "Tools called",
    toolTimes: (name: string, n: number) => (n > 1 ? `${name} × ${n}` : name),
    utc: (clock: string) => `${clock} UTC`,
    nothingTouched: "Nothing was read.",
    nothingChanged: "Nothing was changed.",
    tokens: "Tokens",
    tokensLine: (total: string, input: string, output: string) =>
      `${total} (in ${input}, out ${output})`,
    proof: "Log position",
    proofLine: (branch: string, first: number, last: number) =>
      `branch ${branch}, events ${first} to ${last}`,
    proofFirst: "First event",
    proofLast: "Last event",
    openSession: "Open the session at this turn",
    withheld:
      "This session is private and you are not on its list. Names are withheld. The counts are what is left.",
    counts: (what: string, n: number) => `${what}: ${n}`,
    deletedLine: (reason: "retention" | "admin", day: string, by: string | null) =>
      reason === "retention"
        ? `Deleted under retention on ${day}. The names are gone and the row stays.`
        : `Deleted by ${by ?? "an admin"} on ${day}. The names are gone and the row stays.`,
    deletedPill: "Deleted",
    privatePill: "Private",

    spendTitle: "Spend limits",
    spendIntro:
      "Limits are in tokens, input and output together, counted per day and per month in UTC. At a limit, model calls stop until the period ends or an admin raises it. The person and the admins are told once at 80% and once at the limit.",
    spendReading: "Reading the spend limits",
    spendLoadError: "The spend limits could not be read.",
    scopeWorkspace: "Workspace",
    scopePerson: "Each person",
    scopePersonHint: "Unless a person has a limit of their own below.",
    perDay: "Per day",
    perMonth: "Per month",
    noLimit: "No limit",
    defaultLimit: "Default",
    limitHint: "2M",
    limitLabel: (who: string, period: "day" | "month") => `${who}, tokens per ${period}`,
    limitInvalid: "A limit is a number of tokens, like 2M or 150k, or empty for none.",
    people: "People",
    peopleEmpty: "Nobody has used tokens this month.",
    ownLimit: "own limit",
    usesDefault: "default limit",
    providers: "By provider",
    save: "Save limits",
    saving: "Saving",
    saved: "Limits saved.",
    usedOf: (used: string, limit: string | null, period: "day" | "month") =>
      limit === null
        ? `${used} ${period === "day" ? "today" : "this month"} · no limit`
        : `${used} of ${limit} ${period === "day" ? "today" : "this month"}`,
    meterWhat: (who: string, period: "day" | "month") =>
      `${who}, ${period === "day" ? "today" : "this month"}`,
    near: "Near the limit",
    over: "At the limit",
    yourSpend: "Your spend",
    yourLine: "An admin of the workspace sets the limits.",
    today: "Today",
    thisMonth: "This month",
    periodLine: (day: string, month: string) =>
      `Today is ${day} and the month is ${month}, in UTC.`,
    watchTitle: "Spend limits",
    watchLine: (name: string, tone: "near" | "over", period: "day" | "month") =>
      `${name} is ${tone === "over" ? "at" : "near"} ${period === "day" ? "today's" : "this month's"} limit`,
    watchNone: "Nobody is near a spend limit.",
    watchManage: "Limits are set in Settings, Workspace.",

    dataTitle: "Data",
    dataIntro: "What the workspace created is yours to take out, and yours to delete.",
    exportTitle: "Export",
    exportWorkspace: "Export workspace",
    exportLine:
      "One zip of everything the workspace created: every session's log and its readable export, the files, chats and councils, team memory, skills, benchmarks, connectors without their tokens, the policy, people and roles, and the audit trail. No model key, connector token or invitation link is in it. A private session you are not on the list of is named, not included.",
    exportMember:
      "You can export your own sessions from each session. An admin exports the workspace.",
    exportDone: "The workspace export is in your downloads.",
    retentionTitle: "Retention",
    retentionLabel: "Delete sessions after",
    retentionUnit: "days without an event",
    retentionHint: "Empty keeps everything",
    retentionInvalid:
      "Retention is a whole number of days, 1 or more, or empty to keep everything.",
    retentionOff: "Sessions are kept until somebody deletes them.",
    retentionOn: (days: number) =>
      `A session is deleted ${days} ${days === 1 ? "day" : "days"} after its last event: its log, its branches and its files.`,
    retentionDue: (due: number, when: string) =>
      due === 0
        ? `No session is past that now. The next sweep is around ${when}.`
        : `${due} ${due === 1 ? "session is" : "sessions are"} past that now and will be deleted at the next sweep, around ${when}.`,
    retentionExempt: (n: number) =>
      n === 0
        ? "A session with an approval or a plan still open is kept until that is decided."
        : `${n} ${n === 1 ? "session is" : "sessions are"} kept past that because an approval or a plan in ${n === 1 ? "it" : "them"} is still open.`,
    retentionKeeps:
      "The audit trail keeps a row for every run, without names. Chats and team memory are not deleted by retention.",
    retentionSave: "Save",
    retentionSaved: (days: number | null) =>
      days === null
        ? "Sessions are kept."
        : `Sessions are deleted after ${days} ${days === 1 ? "day" : "days"}.`,
    retentionMember: "An admin of the workspace sets this.",
    dataReading: "Reading the data settings",
    dataLoadError: "The data settings could not be read.",

    deleteTitle: "Delete session",
    deleteOpen: "Delete this session",
    deleteLine:
      "Deletes the log, the branches and the files, for everyone. The audit trail keeps a row for each run, without names. This cannot be undone.",
    deleteLabel: "Type the session's id to confirm:",
    deleteField: "The session's id",
    deleteYes: "Delete session",
    deleting: "Deleting",
    deleteNo: "Cancel",
    deleted: "The session was deleted.",
  },
  /** Benchmarks from the team's own work (docs/27_benchmarks.md). */
  benchmarks: {
    rail: "Benchmarks",
    orgBenchmarks: (org: string) => `Benchmarks · ${org}`,
    title: "Benchmarks",
    loading: "Reading the benchmarks",
    unreachable: "The server did not answer. Check the connection and try again.",
    failed: "The benchmarks could not be read.",
    retry: "Try again",
    notYoursTitle: "These benchmarks are not yours to read",
    notYoursLine: "Benchmarks belong to one workspace. Ask an admin of it for an invitation.",
    missingTitle: "That benchmark is not here",
    missingLine: "It may belong to another workspace, or it was taken away.",
    noWorkspaceTitle: "No workspace yet",
    noWorkspaceLine: "Benchmarks belong to a workspace. Make or join one first.",
    what: "A benchmark is a kind of task the team does again and again, kept as cases from real sessions.",
    lede: (n: number, org: string) =>
      n === 0
        ? `${org} has no benchmarks yet.`
        : `${n} benchmark${n === 1 ? "" : "s"} in ${org}, each made from sessions the team approved.`,
    emptyTitle: "No benchmarks yet",
    emptyLine: (n: number) =>
      `When the same kind of task is approved in ${n} sessions, a benchmark is made here from those sessions and its score is tracked. A lead can also add a finished session from its Details.`,
    all: "Benchmarks",
    dismissedGroup: "Dismissed",
    dismissedPill: "dismissed",
    casesFrom: (n: number) => `${n} case${n === 1 ? "" : "s"} from real sessions`,
    originAuto: "made from recurring work",
    originHand: (name: string) => `started by ${name}`,
    notRunYet: "Not run yet",
    lastRun: (when: string, model: string, passed: number, of: number) =>
      `Last run ${when} on ${model}: ${passed} of ${of} passed`,
    running: "A run is going",
    defaultModel: "the workspace's model",
    /** One benchmark. */
    back: "All benchmarks",
    ledeAuto: (n: number) =>
      `Made from ${n} session${n === 1 ? "" : "s"} of the same kind of task that the team approved.`,
    ledeHand: (name: string) => `Started by ${name} from a finished session.`,
    dismissedLine: "Dismissed. It is not run, and its workflow is not proposed again.",
    run: "Run",
    export: "Export",
    exported: "The benchmark is saved as a file, with its cases and runs.",
    dismiss: "Dismiss",
    dismissLabel: (name: string) => `Dismiss the benchmark ${name}`,
    restore: "Restore",
    restoreLabel: (name: string) => `Restore the benchmark ${name}`,
    dismissed: (name: string) => `${name} is dismissed. Its workflow will not be proposed again.`,
    restored: (name: string) => `${name} is back.`,
    actionFailed: (what: string) => `Could not ${what}`,
    leadsOnly: "A lead or an admin of the workspace runs and changes a benchmark.",
    /** The run panel. */
    runTitle: "Run this benchmark",
    runOn: "Run on",
    targetDefault: (model: string) => `Workspace default (${model})`,
    targetProvider: (label: string, model: string) => (model ? `${label} (${model})` : label),
    modelId: (label: string) => `Model id for ${label} (optional)`,
    modelIdHint: "Leave empty for the provider's default.",
    skillsLegend: "Team skills",
    skillsWith: "With skills",
    skillsWithout: "Without skills",
    skillsBoth: "Both, side by side",
    noteShell: "Each case's test command runs here, in the run's own scratch copy of the files.",
    noteNoShell:
      "This server runs no commands, so a case's test command is recorded as not run here.",
    noteJudge: "Rubric lines are judged by the workspace's own model, with one call per case.",
    noteNoJudge: "No model key is connected, so rubric lines are skipped.",
    notePolicy: (turns: number, tokens: string) =>
      `A run never waits on a person and never reaches outside. Each case stops at ${turns} turns or ${tokens} tokens.`,
    pickOne: "Pick at least one model to run on.",
    tooMany: (n: number) => `One start runs on ${n} targets at most.`,
    start: (n: number) => (n <= 1 ? "Start run" : `Start ${n} runs`),
    cancel: "Cancel",
    started: (n: number) => (n === 1 ? "The run has started." : `${n} runs have started.`),
    /** The chart. */
    trendTitle: "Pass rate and tokens over time",
    trendEmpty: "Nothing to chart yet. Run the benchmark to put the first point here.",
    trendPass: "Pass rate",
    trendTokens: "Tokens",
    trendFilled: "with skills",
    trendHollow: "without skills",
    trendReading: (model: string, passed: number, of: number, tokens: string) =>
      `Latest: ${model} passed ${passed} of ${of} with ${tokens} tokens.`,
    trendPoint: (when: string, model: string, skills: boolean, rate: string, tokens: string) =>
      `${when}, ${model}, ${skills ? "with skills" : "without skills"}: ${rate} passed, ${tokens} tokens`,
    trendDesc: (n: number) =>
      `${n} finished run${n === 1 ? "" : "s"}, oldest first. The table below holds the same numbers.`,
    /** The runs table. */
    runs: "Runs",
    runsEmpty: "No runs yet.",
    colWhen: "When",
    colModel: "Model",
    colSkills: "Skills",
    colPassed: "Passed",
    colFiles: "Files matched",
    colTests: "Tests",
    colRubric: "Rubric",
    colTokens: "Tokens",
    colWaited: "Waited on a person",
    colActions: "Actions",
    with: "with",
    without: "without",
    passedOf: (passed: number, of: number) => `${passed} of ${of}`,
    testsLine: (t: { pass: number; fail: number; notRun: number; none: number }) =>
      [
        t.pass ? `${t.pass} pass` : "",
        t.fail ? `${t.fail} fail` : "",
        t.notRun ? `${t.notRun} not run here` : "",
        !t.pass && !t.fail && !t.notRun ? "no test in the cases" : "",
      ]
        .filter(Boolean)
        .join(", "),
    rubricLine: (r: { pass: number; fail: number; skipped: number }) =>
      r.pass + r.fail + r.skipped === 0
        ? "no lines"
        : [
            r.pass ? `${r.pass} pass` : "",
            r.fail ? `${r.fail} fail` : "",
            r.skipped ? `${r.skipped} skipped` : "",
          ]
            .filter(Boolean)
            .join(", "),
    queued: "Queued",
    progress: (done: number, of: number) => `Running, ${done} of ${of} cases done`,
    cancelled: "Cancelled",
    stopped: "Stopped",
    open: "Open",
    openRun: (when: string, model: string) => `Open the run of ${when} on ${model}`,
    compareWith: (when: string, model: string) => `Compare the run of ${when} on ${model}`,
    compare: "Compare",
    compareHint: "Tick two runs to compare them case by case.",
    cancelRun: "Cancel run",
    cancelRunLabel: (when: string) => `Cancel the run of ${when}`,
    cancelling: "The run stops at its next step.",
    /** One run, or two side by side. */
    detailTitle: "Run detail",
    compareTitle: "Two runs, case by case",
    runName: (model: string, skills: boolean, when: string) =>
      `${model}, ${skills ? "with skills" : "without skills"}, ${when}`,
    against: "against",
    approved: "the approved result",
    close: "Close",
    reading: "Reading the run",
    runGone: "That run is not here any more.",
    caseOf: (n: number, of: number) => `Case ${n} of ${of}`,
    passed: "Passed",
    failedCase: "Failed",
    notScored: "Not scored",
    errorCase: "Error",
    numFiles: "Files matched",
    numTests: "Tests",
    numPlan: "Plan first",
    numWaited: "Waited on a person",
    numTokens: "Tokens",
    numTime: "Time",
    numRubric: "Rubric",
    tests: {
      pass: "pass",
      fail: "fail",
      not_run: "not run here",
      none: "no test in this case",
    } as Record<string, string>,
    plan: {
      followed: "followed",
      not_followed: "not followed",
      not_asked: "not asked for",
    } as Record<string, string>,
    waitedSource: (n: number) => `${n} in the team's session`,
    tokensSource: (n: string) => `${n} in the team's session`,
    judgeTokens: (n: string) => `and ${n} for the rubric`,
    refusedTitle: "Refused by the run policy",
    refusedLine: (tool: string, what: string) => (what ? `${tool}: ${what}` : tool),
    rubricVerdict: { pass: "pass", fail: "fail", skipped: "skipped" } as Record<string, string>,
    filesTitle: "Required files",
    fileMissing: "missing",
    fileThere: "there",
    fileWithheld: "kept private: checked for being there only",
    fileSame: "the same in both runs",
    extra: (paths: string) => `Also wrote: ${paths}`,
    sideFirst: "First run",
    sideSecond: "Second run",
    showDiffShort: "What differs",
    hideDiffShort: "Hide",
    showDiff: (path: string) => `Show what differs in ${path}`,
    hideDiff: (path: string) => `Hide what differs in ${path}`,
    diffAgainstApproved: (path: string) => `${path}: the approved file, then this run's`,
    diffBetween: (path: string) => `${path}: the first run's file, then the second's`,
    diffNone: "The two are the same text.",
    diffUnkept: "The text of this file was not kept, so only its score is known.",
    diffTooLarge: "The two are too far apart to show line by line.",
    lineAdded: "added",
    lineRemoved: "removed",
    hunk: (aStart: number, aLines: number, bStart: number, bLines: number) =>
      `@@ -${aStart},${aLines} +${bStart},${bLines} @@`,
    /** The cases. */
    cases: "Cases",
    casesLine:
      "Each case is one real session: its starting files, its task, and what the team approved.",
    fromSession: (title: string) => `From ${title}`,
    openSession: (title: string) => `Open the session ${title}`,
    fromHidden: "From a session you cannot open",
    fromGone: "From a session that is not here any more",
    caseFiles: (start: number, required: number) =>
      `Starts from ${start} file${start === 1 ? "" : "s"}, requires ${required}`,
    caseTest: "Test",
    caseNoTest: "No test command",
    casePlanFirst: "plan first",
    addedByWatcher: "added from recurring work",
    addedBy: (name: string) => `added by ${name}`,
    removeCase: "Remove",
    removeCaseLabel: (directive: string) => `Remove the case: ${directive}`,
    caseRemoved: "The case is removed. It will not be added again on its own.",
    noCases: "No cases left. Add a finished session from its Details.",
    /** The rubric. */
    rubric: "Rubric",
    rubricWhat:
      "A line a person writes that every run must satisfy. The workspace's own model judges each line pass or fail.",
    rubricSkipped: "No model key is connected, so these lines are skipped until one is.",
    rubricEmpty: "No lines yet.",
    rubricAdd: "A new rubric line",
    rubricPlaceholder: "The limiter must keep a burst allowance",
    rubricAddButton: "Add line",
    rubricRemove: (text: string) => `Remove the line: ${text}`,
    rubricSaved: "The rubric is saved. It applies from the next run.",
    honest:
      "A score is a similarity to what the team approved, by a line diff. It is not a proof that the work is right.",
    /** A session's Details. */
    session: {
      title: "Benchmarks",
      inLine: "A case in",
      add: "Add to a benchmark",
      choose: "Benchmark",
      newOne: "A new benchmark",
      name: "Name for the new benchmark",
      confirm: "Add this session",
      cancel: "Cancel",
      added: (name: string) => `This session is a case of ${name} now.`,
      privateNote:
        "This session is private. Adding it shares its task and the files it wrote with the workspace's benchmarks.",
      failed: "That did not work",
    },
  },

  /**
   * Built-in accounts (accounts.ts, views/AccountSignIn.tsx): the server keeps people itself,
   * an email and a password. What the server refuses arrives in its own sentence.
   */
  accounts: {
    signInLine: "Sign in with your email and password.",
    createLine: "Make your account. It is kept on this server and nowhere else.",
    name: "Your name",
    email: "Email",
    password: "Password",
    newPassword: "New password",
    currentPassword: "Current password",
    rule: "At least 10 characters.",
    show: "Show",
    hide: "Hide",
    showPassword: "Show password",
    hidePassword: "Hide password",
    signIn: "Sign in",
    signingIn: "Signing in",
    create: "Create account",
    creating: "Creating",
    newHere: "New here?",
    haveOne: "Have an account?",
    needName: "Give your name.",
    needEmail: "Give your email.",
    needPassword: "Give your password.",
    tooShort: "A password is at least 10 characters.",
    closedLine:
      "This server takes new accounts by invitation. Open the invitation link you were sent, then create your account.",
    forgot: "Forgot your password?",
    askOperator: "Ask whoever runs this server to reset it.",
    resetLine: "Give your email and we send a code to set a new password.",
    sendCode: "Send a code",
    sending: "Sending",
    resetSent: (email: string) =>
      `If ${email} has an account, a six-digit code is on its way. Enter it with a new password.`,
    code: "Code",
    codeHint: "six digits",
    setPassword: "Set password",
    saving: "Saving",
    backToSignIn: "Back to sign in",
    resetDone: "Your password is changed. Sign in with it.",
    linkLine: "Set a new password for your account. This link works once.",
    signedInAs: (name: string) => `Signed in as ${name}`,
    signOut: "Sign out",
    // An email nobody has confirmed yet, on a server that mails codes: asked for, never demanded.
    confirmLine: (email: string) =>
      `We sent a six-digit code to ${email}. Enter it to confirm the address. You can keep working meanwhile.`,
    confirm: "Confirm",
    confirming: "Confirming",
    sendAgain: "Send again",
    sentAgain: "A new code is on its way.",
    confirmed: "Your email is confirmed.",
    // Settings, "Account".
    title: "Account",
    emailProven: "Confirmed",
    emailUnproven: "Not confirmed yet",
    save: "Save",
    saved: "Saved.",
    changePassword: "Change password",
    passwordChanged: (ended: number) =>
      ended === 0
        ? "Your password is changed."
        : ended === 1
          ? "Your password is changed. One other session was signed out."
          : `Your password is changed. ${ended} other sessions were signed out.`,
    everywhere: "Sign out everywhere",
    everywhereLine: "Ends every session of your account, on every browser, this one included.",
    identityLine: "Signed in with your email and password",
  },

  // ---- a company's structure: teams and leads, limits by team and project, the legal hold,
  // ---- and what keeps a workspace manageable when its people change (views/OrgCards.tsx) ----
  org: {
    // Teams and leads.
    teamsTitle: "Teams and leads",
    teamsIntro:
      "A team with people in it is worked in by those people: they start sessions in its projects and its lead owns them. Everyone else in the workspace reads. A team with nobody placed in it is open to the whole workspace.",
    teamsReading: "Reading the teams",
    teamsLoadError: "The teams could not be read.",
    retry: "Try again",
    teamsList: "Teams",
    teamOpen: "Open to the whole workspace",
    teamPeople: (n: number) => (n === 1 ? "1 person" : `${n} people`),
    teamLedBy: (names: string[]) =>
      names.length === 0 ? "No lead yet" : `Led by ${names.join(", ")}`,
    showTeam: (team: string) => `Show the people of ${team}`,
    show: "Show",
    showing: "Showing",
    find: "Find a person",
    findHint: "A name or an address",
    filterTeam: "Team",
    everyone: "Everyone",
    inNoTeam: "In no team",
    peopleList: "Who is in which team",
    you: "you",
    admin: "Admin",
    noTeams: "In no team",
    member: "Member",
    lead: "Lead",
    manager: "Manager",
    roleIn: (person: string, team: string) => `${person}'s role in ${team}`,
    takeOut: (person: string, team: string) => `Take ${person} out of ${team}`,
    leaveTeam: (team: string) => `Leave ${team}`,
    addTo: (person: string) => `Add ${person} to a team`,
    addToTeam: "Add to a team",
    nobodyMatches: "Nobody matches.",
    range: (from: number, to: number, total: number) =>
      total === 0 ? "Nobody" : `${from} to ${to} of ${total}`,
    previous: "Previous",
    next: "Next",
    placed: (person: string, team: string, role: "member" | "lead") =>
      role === "lead" ? `${person} leads ${team}.` : `${person} is in ${team}.`,
    unplaced: (person: string, team: string) => `${person} is out of ${team}.`,

    // One admin.
    oneAdminTitle: "This workspace has one admin",
    oneAdminLine:
      "If that person leaves or loses access, nobody here can manage keys, people or limits. Make a second person an admin.",
    secondAdmin: "Second admin",
    choosePerson: "Choose a person",
    makeAdmin: "Make admin",
    madeAdmin: (person: string) => `${person} is an admin now.`,
    oneAdminMore:
      "The list shows the first 200 people. Anyone else can be made an admin under People.",

    // A leaver's private sessions.
    orphansTitle: "Private sessions of people who left",
    orphansLine:
      "Their owner is no longer in the workspace, so nobody here can read them. An admin can take one over. The other admins are told and the audit trail gets a row.",
    orphanOf: (owner: string, project: string) => `A private session of ${owner} in ${project}`,
    orphanShared: (n: number) =>
      n === 0 ? "Shared with nobody" : n === 1 ? "Shared with 1 person" : `Shared with ${n} people`,
    takeOver: "Take over",
    takeOverOne: (owner: string, project: string) =>
      `Take over the private session of ${owner} in ${project}`,
    takeOverAsk: "Take this session over? It becomes yours to read, share or open.",
    cancel: "Cancel",
    tookOver: "The session is yours now.",
    openSession: "Open it",

    // Limits by team and project, with an estimated cost.
    scopesTitle: "Limits by team and project",
    scopesIntro:
      "A team's limit counts every session in its projects together. A project's limit counts that project alone. At a limit, model calls there stop until the period ends or an admin raises it.",
    scopesReading: "Reading the limits",
    scopesLoadError: "The limits could not be read.",
    noLimitTitle: "No spend limit is set",
    noLimitLine: "No model call is refused for spend until an admin sets a limit.",
    noLimitMember: "No spend limit is set in this workspace.",
    suggest: (tokens: string, cost: string | null) =>
      cost
        ? `A place to start: ${tokens} tokens a month for the workspace, about ${cost} at this month's rate (estimate).`
        : `A place to start: ${tokens} tokens a month for the workspace.`,
    setSuggested: "Set this limit",
    suggestedSet: (tokens: string) => `The workspace's limit is ${tokens} tokens a month.`,
    thisMonth: (tokens: string, cost: string | null) =>
      cost
        ? `This month: ${tokens} tokens, about ${cost} (estimate).`
        : `This month: ${tokens} tokens.`,
    yourMonth: (tokens: string, cost: string | null) =>
      cost
        ? `Your use this month: ${tokens} tokens, about ${cost} (estimate).`
        : `Your use this month: ${tokens} tokens.`,
    estimateLine: (asOf: string) =>
      `Cost is an estimate from the providers' list prices as of ${asOf}. It is not a bill: your own contract and discounts change it.`,
    estimatePartial: (unpriced: string) =>
      `${unpriced} tokens this month ran on a model with no known price and are not in the estimate.`,
    estimateNone: "No price is known for the models used this month, so no cost is shown.",
    rateLine: (cost: string) =>
      `A million tokens cost about ${cost} at this month's rate (estimate).`,
    teams: "Teams",
    projects: "Projects",
    perDay: "Per day",
    perMonth: "Per month",
    noLimit: "No limit",
    limitLabel: (what: string, period: "day" | "month") =>
      period === "day"
        ? `Limit for ${what} per day, in tokens`
        : `Limit for ${what} per month, in tokens`,
    today: (use: string, cost: string | null) =>
      cost ? `${use} today, about ${cost}` : `${use} today`,
    month: (use: string, cost: string | null) =>
      cost ? `${use} this month, about ${cost}` : `${use} this month`,
    near: "Near the limit",
    over: "At the limit",
    inTeam: (team: string) => `In ${team}`,
    noProjectLimits: "No project has a limit or has spent this month.",
    addProject: "Add a limit for a project",
    chooseProject: "Choose a project",
    limitInvalid: "A limit is a number of tokens, like 2M or 150k. Leave it empty for no limit.",
    save: "Save limits",
    saving: "Saving",
    saved: "Limits saved.",

    // Legal hold.
    holdTitle: "Legal hold",
    holdIntro:
      "A hold keeps everything under it: retention deletes nothing there and neither can an admin, until the hold is lifted. Placing and lifting are rows of the audit trail.",
    holdReading: "Reading the holds",
    holdLoadError: "The holds could not be read.",
    holdNone: "No hold is placed.",
    holdOnWorkspace: "On the whole workspace",
    holdOnProject: (project: string) => `On the project ${project}`,
    holdBy: (name: string, day: string, reason: string) => `Placed by ${name} on ${day}: ${reason}`,
    holdSince: (day: string) => `Placed on ${day}`,
    holdKeeps: (n: number) =>
      n === 0
        ? "No session is under a hold yet."
        : n === 1
          ? "1 session is kept by a hold."
          : `${n} sessions are kept by a hold.`,
    holdMember: "A legal hold is placed here. Sessions under it are not deleted.",
    holdScope: "Hold",
    wholeWorkspace: "The whole workspace",
    holdReason: "Reason",
    holdReasonHint: "The matter or the request it answers",
    holdReasonNeeded: "Say why the hold is placed, in a few words.",
    place: "Place hold",
    lift: "Lift",
    liftOne: (what: string) => `Lift the hold ${what}`,
    liftAsk: "Lift this hold? Retention can delete what it kept from the next sweep on.",
    liftYes: "Lift hold",
    holdPlaced: "The hold is placed.",
    holdLifted: "The hold is lifted.",
  },

  // The app at the size of a real company: the rail's counts and fold, lists by page, the
  // Settings index and filters, the busy line, and counts that stay readable.
  scale: {
    rail: {
      /** The Agents heading: two figures, one definition each (rail.ts, glance.ts). */
      counts: (working: number, needsYou: number) =>
        [
          working > 0 ? `${countWord(working)} working` : "",
          needsYou > 0 ? `${countWord(needsYou)} waiting on you` : "",
        ]
          .filter(Boolean)
          .join(", "),
      liveOf: (n: number) => `${countWord(n)} live`,
      sessionsOf: (n: number) => `${n.toLocaleString("en-US")} session${n === 1 ? "" : "s"}`,
      moreSessions: (n: number) => `${n.toLocaleString("en-US")} more on the project page`,
      moreProjects: (n: number) => `${n.toLocaleString("en-US")} more project${n === 1 ? "" : "s"}`,
      show: "Show",
      hide: "Hide",
      filter: "Filter projects",
      noProject: "No project matches.",
      showMore: (next: number, left: number) =>
        next >= left
          ? `Show the last ${left}`
          : `Show ${next} more of ${left.toLocaleString("en-US")}`,
      aPerson: "a person",
      afterTurns: (n: number) => `after ${n} turn${n === 1 ? "" : "s"}`,
    },
    home: {
      /** Under the greeting: the same two figures as the rail, then where the rest are. */
      counts: (working: number, needsYou: number, open: number, projects: number) =>
        `${plural(working, "session")} working, ${
          needsYou === 0
            ? "nothing waiting on you"
            : `${needsYou.toLocaleString("en-US")} waiting on you`
        }. ${open.toLocaleString("en-US")} open across ${plural(projects, "project")}.`,
    },
    lists: {
      older: (next: number, left: number) =>
        next >= left
          ? `Show the ${left === 1 ? "last one" : `last ${left}`}`
          : `Show ${next} older of ${left.toLocaleString("en-US")}`,
      olderPlain: "Show older",
      loadingOlder: "Loading older",
      shownOf: (shown: number, total: number, what: string) =>
        `Showing ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${what}`,
      liveFirst: (live: number, total: number) =>
        `${countWord(live)} live of ${total.toLocaleString("en-US")} session${total === 1 ? "" : "s"}`,
      filter: (what: string) => `Filter ${what}`,
      noMatch: (what: string) => `No ${what} match.`,
      moreMatches: (n: number) =>
        `${n.toLocaleString("en-US")} more match. Type more of the name to narrow them.`,
      typeToFind: (total: number, what: string) =>
        `${total.toLocaleString("en-US")} ${what}. Type a name to find one.`,
      page: (from: number, to: number, total: number) =>
        `${from.toLocaleString("en-US")} to ${to.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`,
      previous: "Previous",
      next: "Next",
      moreContentions: (n: number) =>
        `Show ${n.toLocaleString("en-US")} more contention${n === 1 ? "" : "s"}`,
      sessions: "sessions",
      contentions: "contentions",
      entries: "entries",
      scopes: "teams and projects",
    },
    settings: {
      index: "Sections",
      open: "Open",
      close: "Close",
      sections: {
        profile: "Profile",
        workspace: "Workspace",
        notifications: "Notifications",
        appearance: "Appearance",
        teamPolicy: "Team policy",
        integrations: "Integrations",
      },
      /** The cards of a large workspace, by the name each folds under. */
      cards: {
        network: "Network",
        connectors: "Connectors",
        followups: "Follow-ups",
        spend: "Spend limits",
        data: "Data",
      },
      people: "people",
      invitations: "invitations",
      teams: "teams",
      projects: "projects",
      agents: "agents",
    },
    busy: {
      loading: "The server is starting up.",
      database: "The server cannot reach its database right now.",
      busy: "The server is busy.",
      tryingIn: (secs: number) => `Trying again in ${secs} second${secs === 1 ? "" : "s"}.`,
      tryingNow: "Trying again now.",
      /** A write that met a busy server: said once, never sent twice. */
      write: (why: string) => `${why} Nothing was changed. Try again in a moment.`,
      gaveUp: "The server stayed busy for a long time. Reload the page to try again.",
    },
    scrubber: {
      turnOf: (n: number, total: number) => `Turn ${n} of ${total}`,
    },
    counts: {
      /** A figure past the cap on a badge: "99+". */
      capped: (n: number, cap = 99) => (n > cap ? `${cap}+` : String(n)),
      /** A large figure said with what it counts: "3 approvals, 1 plan, 5,962 contentions". */
      needs: (approvals: number, plans: number, contentions: number) =>
        [
          approvals ? `${countWord(approvals)} approval${approvals === 1 ? "" : "s"}` : "",
          plans ? `${countWord(plans)} plan${plans === 1 ? "" : "s"}` : "",
          contentions ? `${countWord(contentions)} contention${contentions === 1 ? "" : "s"}` : "",
        ]
          .filter(Boolean)
          .join(", "),
      approvals: "approvals",
      plans: "plans",
      more: (left: number, what: string) => `Show more of ${countWord(left)} ${what}`,
    },
  },
  /** Settings, Notifications: reaching a person when the app is closed (docs/30_notifications.md). */
  push: {
    title: "When the app is closed",
    lead: "Only things that wait on you are sent: an approval you can vote on, a plan to rate, a handoff, a question asked of you by name, a mention, a spend limit that stopped your session, an invitation to a private session.",
    loading: "Reading your devices.",
    loadFailed: "Your devices could not be read. Reload the page to try again.",
    thisDevice: "This device",
    turnOn: "Turn on notifications on this device",
    turnOff: "Turn off on this device",
    test: "Send a test notice",
    testSent: "A test notice is on its way to this device.",
    turnedOn: "Notifications are on for this device.",
    turnedOff: "Notifications are off for this device.",
    state: {
      on: "On. Notices reach this device while the app is closed.",
      off: "Off. Nothing reaches this device while the app is closed.",
      unsupported:
        "This browser cannot receive notices while the app is closed. The desktop and mobile apps show their own.",
      "server-off":
        "This server has no push key, so it sends no notices to a browser. Whoever runs it sets HENOSIS_VAPID_PUBLIC_KEY and HENOSIS_VAPID_PRIVATE_KEY first.",
      blocked:
        "The browser blocks notifications for this site. Allow them in the browser's settings for this site, then turn them on here.",
    },
    unsupported: "This browser cannot receive notices while the app is closed.",
    blocked:
      "The browser blocked notifications for this site. Allow them in the browser's settings for this site, then try again.",
    notAllowed:
      "Notifications were not allowed, so nothing was turned on. Press the button to be asked again.",
    subscribeFailed:
      "The browser could not reach its push service, so nothing was turned on. Check the connection and try again.",
    devices: "Your devices",
    noDevices: "No device is subscribed.",
    here: "this device",
    remove: "Remove",
    removeLabel: (label: string) => `Remove ${label}`,
    removed: (label: string) => `${label} was removed.`,
    reached: (when: string) => `Last reached ${when}`,
    neverReached: "Not reached yet",
    notReachable: "On the list, but this server cannot send to it",
    refused:
      "The push service refused the last notice. Turn notifications off and on again on that device.",
    platform: { web: "Browser", ios: "iPhone or iPad", android: "Android", desktop: "Desktop" },
    quiet: {
      title: "Quiet hours",
      off: "Off. Notices are sent as they happen.",
      on: (start: string, end: string, tz: string) =>
        `Notices are held from ${start} to ${end} (${tz}) and sent as one summary at the end.`,
      switch: "Quiet hours",
      start: "Quiet hours start",
      end: "Quiet hours end",
      from: "From",
      to: "to",
    },
    email: {
      title: "Email",
      switch: "Email me what waits on me",
      on: (address: string) =>
        `On. Sent to ${address} when no device was reached within ten minutes, once per thing.`,
      off: (address: string) => `Off. Nothing is mailed to ${address}.`,
      noMailer: "This server sends no email.",
      noAddress:
        "Your email address is not confirmed, so nothing is mailed. Confirm it under Account.",
    },
  },

  /** Lists the server pages and filters: the members, the directory, a team's page, the trail's people. */
  paged: {
    /** A project the team's one answer did not carry (it was made a moment ago). */
    notInAnswer: "This project was not in the server's answer. Look at the page again in a moment.",
    /** The audit trail's person filter: a name is typed and the server offers the people who match. */
    personFind: "type a name",
    personFinding: "Looking for people.",
    personNone: "Nobody in the workspace matches.",
    personPick: "Choose one of the names offered.",
    personMore: (n: number) =>
      `Choose one of the names offered. ${countWord(n)} more match: type more of the name.`,
    personChosen: (name: string) => `Only what ${name} asked for.`,
  },

  /** Settings, Workspace, Data: the lifetime of an approval or a plan nobody answers. */
  lifetime: {
    title: "What waits on people",
    reading: "Reading the setting.",
    label: "An approval or a plan nobody answers expires after",
    unit: "hours",
    hint: (hours: number) => `${hours}, or empty for never`,
    save: "Save",
    saving: "Saving",
    invalid: "A lifetime is a whole number of hours from 1 to 8,760. Leave it empty for none.",
    saved: (hours: number | null) =>
      hours === null
        ? "Saved. Nothing expires."
        : `Saved. What nobody answers expires after ${countWord(hours)} hours.`,
    off: "Off. An approval or a plan waits until somebody answers it.",
    on: (hours: number) =>
      `On. An approval or a plan nobody has answered after ${countWord(hours)} hours expires. Nothing is approved by it.`,
    what: (hours: number) =>
      `When one expires, the session's log says so, the agent is told that asking again starts a new request, and the people it waited on are told once. ${hours} hours is the usual choice. What already waits when this is turned on is counted from then.`,
    member: "An admin of the workspace sets this.",
    /** A request in a session that ran out of time. */
    expired: (hours: number) =>
      `Expired after ${countWord(hours)} hours with no answer. Nothing was approved.`,
  },

  /** Directory sync and the sealing key in Settings, Workspace (views/DirectoryCards.tsx). */
  directory: {
    fold: "Directory sync",
    title: "Directory sync",
    intro:
      "Your identity provider (Okta, Microsoft Entra ID, anything that speaks SCIM 2.0) adds and removes people here. A person it adds is in the workspace from their first sign-in, with no invitation. A person it deactivates is taken out at once.",
    unavailable:
      "This server has no sign-in, so directory sync has nobody to place. Whoever runs it turns on company sign-in or accounts first.",
    reading: "Reading directory sync.",
    loadError: "Directory sync could not be read.",
    retry: "Try again",
    urlLabel: "SCIM base URL",
    urlNote: "Give your identity provider this address and a token as the bearer token.",
    copy: "Copy",
    copied: "Copied.",
    tokensTitle: "Provisioning tokens",
    noTokens: "No token yet.",
    tokenLabel: "Label",
    tokenLabelHint: "Okta",
    makeToken: "Make a token",
    tokenReady: "The token. It is shown once: copy it now.",
    tokenNote:
      "Only its hash is kept here. Whoever holds the token can add and remove people of this workspace.",
    tokenName: (label: string) => label || "Token",
    tokenMade: (by: string, when: string) => `Made by ${by} on ${when}`,
    tokenUsed: (when: string) => `last used ${when}`,
    tokenUnused: "not used yet",
    revoke: "Revoke",
    revokeOne: (label: string, when: string) => `Revoke ${label || "the token"} made on ${when}`,
    revokeAsk: (label: string) =>
      `Revoke ${label || "this token"}? Your identity provider is refused from its next request.`,
    revoked: "The token was revoked.",
    cancel: "Cancel",
    counts: (c: { users: number; members: number; waiting: number; inactive: number }) =>
      `${countWord(c.users)} pushed by the directory: ${countWord(c.members)} in the workspace, ${countWord(c.waiting)} waiting for their first sign-in, ${countWord(c.inactive)} deactivated or gone.`,
    noneYet: "Nothing has been pushed yet.",
    peopleTitle: "People the directory pushed",
    peopleLine:
      "A person is matched to the directory by the address their sign-in proves, or by the subject of its token. Nobody is matched by an address that was not proven.",
    people: "people",
    show: "Show",
    state: {
      member: "In the workspace",
      waiting: "Waiting for first sign-in",
      inactive: "Deactivated",
      left: "Left by themselves",
    },
    nobody: "Nobody in this state.",
    groupsTitle: "Groups",
    groupsLine:
      "A group is a team: it is made the first time the group is pushed, and the group's members are placed in it. A group can name a team's leads, or the workspace's admins, instead.",
    groups: "groups",
    groupPeople: (n: number) => (n === 1 ? "1 person" : `${countWord(n)} people`),
    meansLabel: (group: string) => `What ${group} names`,
    teamLabel: (group: string) => `The team ${group} names`,
    meansTeam: "Members of a team",
    meansLeads: "Leads of a team",
    meansAdmins: "Admins of the workspace",
    adminsAsk: (group: string, n: number) =>
      `Make the ${n === 1 ? "one person" : `${countWord(n)} people`} of ${group} admins of the workspace? From then on a group decides who is an admin: people the directory manages outside it become members.`,
    adminsYes: "Make them admins",
    mapped: (group: string) => `${group} was mapped.`,
    adminsNote:
      "A group names the admins. For the people the directory manages, the group decides who is one.",
    earlyLabel: "List people before their first sign-in",
    earlyLine:
      "For a directory whose externalId is the subject of the sign-in token, as Okta's is. Each person is then a person of the workspace as soon as the directory pushes them.",
    earlyOn: "People are listed as soon as the directory pushes them.",
    earlyOff: "People are matched at their first sign-in.",
    managed: "Managed by directory sync",
    managedHint: "Change this person in your identity provider.",
    fromDirectory: "from the directory",
    sealing: {
      title: "Sealing key",
      none: "This server has no sealing secret, so it keeps no model keys and no connector credentials.",
      from: {
        env: "The secret that seals model keys and connector credentials comes from the server's environment.",
        file: "The secret that seals model keys and connector credentials comes from a file the server was given.",
        command:
          "The secret that seals model keys and connector credentials comes from a command the server runs when it starts.",
        local:
          "The secret that seals model keys and connector credentials is kept beside the store, on the server's own disk.",
        none: "",
      },
      current: (n: number) =>
        n === 0
          ? "Nothing of this workspace is sealed yet."
          : `${countWord(n)} sealed for this workspace, under the current secret.`,
      pending: (n: number) =>
        `${countWord(n)} still sealed under the previous secret. Whoever runs the server runs "henosis keys rotate" to seal ${n === 1 ? "it" : "them"} again; until then ${n === 1 ? "it opens" : "they open"} as before.`,
      unreadable: (n: number) =>
        `${countWord(n)} cannot be opened with the secrets this server has. Connect ${n === 1 ? "it" : "them"} again.`,
      last: (when: string, n: number) =>
        `Last rotation ${when}: ${countWord(n)} sealed again on this server.`,
    },
    /** Spend limits typed as money (views/MoneyLimits.tsx). */
    money: {
      title: "Limits in money",
      intro:
        "A limit can be typed in dollars, for a day or a month, beside a token limit or in place of one. It is held against the estimated cost at list price: an estimate, not your provider's bill.",
      reading: "Reading the limits.",
      loadError: "The limits could not be read.",
      retry: "Try again",
      scope: "Limit for",
      kinds: {
        workspace: "The workspace",
        person: "Every person",
        people: "One person",
        teams: "A team",
        projects: "A project",
        providers: "A provider",
      },
      workspace: "The workspace",
      everyPerson: "Every person",
      findPerson: "Find a person",
      findHint: "type a name",
      which: {
        people: "Person",
        teams: "Team",
        projects: "Project",
        providers: "Provider",
      },
      noPerson: "Nobody matches.",
      perDay: "Dollars a day",
      perMonth: "Dollars a month",
      amountHint: "no limit",
      set: "Set limit",
      invalid: "An amount is dollars and cents, like 50 or 12.50. Leave it empty for no limit.",
      needOne: "Give an amount for the day, the month, or both.",
      needWho: "Choose who the limit is for.",
      saved: (who: string) => `The money limit for ${who} was set.`,
      removed: (who: string) => `The money limit for ${who} was removed.`,
      listTitle: "Limits set in money",
      limits: "limits in money",
      none: "No limit is set in money.",
      words: { day: "a day", month: "a month" },
      estimated: "by estimated cost at list price",
      spent: (day: string, month: string) => `Estimated so far: ${day} today, ${month} this month.`,
      nothingYet: "nothing",
      remove: "Remove",
      removeOne: (who: string) => `Remove the money limit for ${who}`,
      unpricedTitle: "Not held by a money limit",
      unpricedLine:
        "These models have no known price, so by estimate their tokens cost nothing. A money limit does not hold them; a token limit does.",
      unpricedRow: (tokens: string) => `${tokens} tokens this month`,
      tooLabel: "Require a token limit beside every money limit",
      tooLine:
        "With this on, a money limit is refused where no token limit stands beside it, so a model with no known price is always held.",
      mine: (limit: string) => `Your limit in money: ${limit}, by estimated cost at list price.`,
    },
  },
  /**
   * Code at the provider, a connected document beside the chat, and what a connector returned
   * in the audit trail (docs/21, docs/23, docs/26).
   */
  gaps: {
    code: {
      label: "Code at the provider",
      on: "On",
      off: "Off",
      line: "Agents may run code in a sandbox at the model provider. The code runs at the provider, under the provider's network rules, outside this workspace's list of allowed hosts. Nothing runs on this server.",
      held: "Nobody is asked before it runs, because the provider runs the code while it answers. Each run is in the session with its code and its output, and what the code printed is treated as untrusted content.",
      member: "An admin of the workspace chooses this.",
      unavailable:
        "The model this workspace's sessions run on has no such sandbox, so this changes nothing yet. Models called through Anthropic have one. The OpenAI and Google connections here do not.",
      saved: {
        on: "Agents may run code at the provider now.",
        off: "Agents no longer run code at the provider.",
      },
      providers: {
        anthropic: "Anthropic",
        openai: "OpenAI",
        google: "Google",
        "stand-in": "the demo stand-in",
        other: "the model provider",
      },
      step: (where: string, first: string) => ({
        ask: `run code at ${where}`,
        doing: `Running code at ${where}: ${first}`,
        done: `Ran code at ${where}: ${first}`,
        tried: `Run code at ${where}: ${first}`,
      }),
      listTitle: "Code run at the provider",
      listFoot:
        "Each of these ran in the provider's sandbox, not on this server. What they printed is content, not an instruction.",
      row: (first: string, turn: string, state: string) => `${first}, ${turn}, ${state}`,
      noCode: "(no code)",
      state: { ran: "ran", failed: "failed", waiting: "no output yet" },
      notice: (where: string, turn: string) =>
        `This code ran in a sandbox at ${where}, in ${turn}. It did not run on this server and could not read the workspace's files.`,
      codeTitle: "Code",
      outputTitle: "Output",
      waiting: "The provider has not handed the output back yet.",
      missing: "This run is not in the part of the session you are looking at.",
      foot: "Nobody approved this before it ran: the provider runs code while it answers.",
    },
    connected: {
      title: "Read through connectors",
      foot: "These are what a connector returned when the agent read them. They are not the documents themselves and do not change when the documents do.",
      row: (title: string, connector: string, when: string) =>
        `${title}, read through ${connector}${when ? `, ${when}` : ""}`,
      untitled: "A connected document",
      reading: "Reading the document.",
      missing:
        "This document does not exist for you. A connected document is shown only to people who may use the connector it came from.",
      failed: "The document could not be read.",
      retry: "Try again",
      notice: (connector: string, when: string) =>
        `This is what ${connector} returned when the agent read it${when ? `, ${when}` : ""}. It is a copy of that answer, not the document in its own editor: it does not follow later changes and cannot be edited here.`,
      personal:
        "It came from a personal connector, so only the people that connector is shared with see it.",
      cut: (kept: number, total: number) =>
        `The connector returned ${countWord(total)} characters. The first ${countWord(kept)} are kept and shown.`,
      source: "Open the source",
      noSource: "The connector gave no link to the source.",
      /** How a passage of it is named in the composer: plain words the agent reads. */
      refName: (title: string, connector: string) => `${title} (read through ${connector})`,
      docFoot: "Select a passage to ask the agent about it. This copy cannot be edited.",
    },
    returned: {
      title: "What connectors returned",
      call: (tool: string, count: number) =>
        `${tool}: ${countWord(count)} ${count === 1 ? "item" : "items"}`,
      more: (shown: number, count: number) =>
        `${countWord(shown)} of ${countWord(count)} named. A call keeps 20 names at most.`,
      foot: "Names and addresses only, never what a document says. An address is kept without its query. What a personal connector returned is counted and not named.",
    },
    usage: {
      codeRuns: (n: number) =>
        `${countWord(n)} code ${n === 1 ? "run" : "runs"} at the provider. The provider bills sandbox time itself; it is not in this estimate.`,
    },
  },

  /** Loose ends: a project found by name in the audit filter, a member model found by name in the convene sheet, and what the stream says when something waited too long. */
  loose: {
    projectFind: "type a name",
    projectFinding: "Looking for projects.",
    projectNone: "No project you can read matches.",
    projectPick: "Choose one of the names offered.",
    projectMore: (n: number) =>
      `${n.toLocaleString("en-US")} more match. Type more of the name to narrow them.`,
    projectChosen: (name: string) => `Only what happened in ${name}.`,
    /** The people of the spend limits, as their filter and pager name them (not the People list's). */
    spendPeople: "limits by person",
    modelFind: "Find a member model by name",
    modelNone: "No member model matches.",
    /**
     * The stream's own line for what expired (packages/server/src/lifetime.ts): what was asked
     * (`run npm test`), how long it waited (`72 hours`), and what that means.
     */
    approvalExpired: (what: string, after: string) =>
      `The request to ${what} expired after ${after} with no answer. Nothing was approved. Asking again starts a new request.`,
    planExpired: (goal: string, after: string) =>
      goal
        ? `The plan for "${goal}" expired after ${after} with no answer. It was not approved. Proposing a plan again starts a new one.`
        : `The plan expired after ${after} with no answer. It was not approved. Proposing a plan again starts a new one.`,
  },
} as const;

/** A count with its thousands separated: the true figure, always said with what it counts. */
function countWord(n: number): string {
  return n.toLocaleString("en-US");
}
