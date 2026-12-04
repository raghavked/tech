/**
 * Websocket and HTTP front door. One process hosts many projects; each project is a
 * ProjectHost owning its sessions. Phase-0 auth: an optional shared token plus a users.json
 * that maps asserted user ids to memberships; without it, the first human in owns a session.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  CHAT_MESSAGE_TYPES,
  ChatClientMessage,
  type ChatDirectory,
  type ChatEvent,
  type ChatScope,
  type ChatServerMessage,
  councilLabel,
  councilsOf,
  DESK_MENTION,
  type Group,
  isMember as isGroupMember,
  memberName,
  memberOfMention,
  unreadIn,
} from "@henosis/chat";
import {
  type AgentProfile,
  deriveProjectRole,
  MODEL_ID_PATTERN,
  PROJECT_RANK,
  ProjectClientMessage,
  type ProjectEvent,
  type ProjectState,
  TeamTheme,
} from "@henosis/fleet";
import { KernelError, type SerializedLog, type Session } from "@henosis/kernel";
import { Curator, MemoryStore, type SerializedMemory } from "@henosis/memory";
import {
  ClientMessage,
  DEFAULT_SESSION_POLICY,
  GlanceVote,
  type GlanceVoteResult,
  MAIN_BRANCH,
  type ServerMessage,
  type SessionEvent,
  type SessionPolicy,
  type UsageQuery,
  type UsageReport,
} from "@henosis/protocol";
import {
  checkClaudeKey,
  type EgressOptions,
  type EgressPolicy,
  type KeyCheck,
  listClaudeModels,
  type Model,
  type ToolRegistry,
} from "@henosis/runner";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { type AccountMailer, Accounts } from "./accounts.js";
import { clientAddress, handleAccountsApi } from "./accountsApi.js";
import { applyAdminGrants } from "./adminGrants.js";
import { agentRow, handleAgentsApi } from "./agentsApi.js";
import { handleAuditApi } from "./auditApi.js";
import { Auth, type AuthConfig, AuthError, type AuthMode, type Principal } from "./auth.js";
import { BenchmarkRunner, BenchmarkWatcher } from "./benchmarkRun.js";
import { type Benchmark, BenchmarkError, BenchmarkRegistry } from "./benchmarks.js";
import { handleBenchmarksApi, withBenchmarkUsage } from "./benchmarksApi.js";
import { handleBranchApi } from "./branchApi.js";
import { ChatHost, type ChatSubscriber } from "./chatHost.js";
import { handleConnectedApi } from "./connectedDocs.js";
import { ConnectorRegistry } from "./connectors.js";
import { handleConnectorsApi } from "./connectorsApi.js";
import { CouncilHost, plainStepText } from "./councilHost.js";
import { Desk, deskMessage, SWEEP_INTERVAL_MS } from "./desk.js";
import { handleDeskApi } from "./deskApi.js";
import { assertEndpoint, guardedFetch, type Resolver } from "./endpoints.js";
import { EXPORT_PATH, exportHeaders, exportSessionMarkdown } from "./export.js";
import {
  castGlanceVote,
  computeGlance,
  GLANCE_PATH,
  GLANCE_VOTE_PATH,
  type GlanceSource,
  GlanceVoteError,
  type GlanceVoteSource,
  UsageDays,
} from "./glance.js";
import { Governance } from "./governance.js";
import type { ClientLink, SessionHost } from "./host.js";
import { bearerOf, MAX_FRAME_BYTES, RateLimit, RequestError, readBody, readJson } from "./http.js";
import { type KeysSecretSource, KeyVault, type SealCounts, Sealer } from "./keys.js";
import { handleLifetimeApi, WaitLifetime } from "./lifetime.js";
import { resolveLimits, type ServerLimits } from "./limits.js";
import { memoryFeed, memoryQueryOf } from "./memoryQuery.js";
import {
  isMetricsToken,
  METRICS_PATH,
  Metrics,
  REQUEST_ID_HEADER,
  withRequestId,
} from "./metrics.js";
import {
  agentProviderOf,
  type KeyedEndpoint,
  ModelFactory,
  type ModelUse,
  meteredModel,
  offlineFromEnv,
} from "./models.js";
import { WorkspaceNetwork } from "./network.js";
import { handleNetworkApi } from "./networkApi.js";
import type { NoticeMailer } from "./noticeMail.js";
import { Notifier } from "./notify.js";
import { DEFAULT_AUTO_JOIN, isRegistryDoc, OrgRegistry, type Tenancy } from "./orgs.js";
import { type PriceRow, PriceTable } from "./prices.js";
import { PRIVATE_TITLE, redactUsage, SessionPrivacy, type Sight } from "./privacy.js";
import { leanState, ProjectHost, type ProjectSubscriber } from "./projectHost.js";
import { handleProvidersApi, providerCalls } from "./providersApi.js";
import { handleMailStop, handlePushApi } from "./pushApi.js";
import { handleRailApi, type SessionPage, type SessionRow, sessionList } from "./railApi.js";
import { Reach } from "./reach.js";
import { DEFAULT_ABSENT_DAYS, Revocations, SeenLog } from "./revocation.js";
import { schemaSentence } from "./schemaSentence.js";
import { Directory } from "./scim.js";
import { handleDirectoryApi, handleScimApi, ScimLimits } from "./scimApi.js";
import { applyRotation, handleSealingApi, sealingCounts } from "./sealing.js";
import {
  MAX_SAVED_QUERY,
  SAVED_SEARCH_PATH,
  SavedSearches,
  SEARCH_PATH,
  type SearchSource,
  search,
  searchQueryOf,
} from "./search.js";
import { SkillWatcher, type WatchedSession } from "./skillCapture.js";
import { type Skill, SkillRegistry } from "./skills.js";
import { handleSkillsApi, skillStanding } from "./skillsApi.js";
import {
  AWAY_MESSAGE,
  durableSender,
  FileStore,
  holdReply,
  type LiveStore,
  LogWriter,
  MirrorStore,
  StoreBusyError,
} from "./store/index.js";
import { type ProjectSummary, Summaries, summariseStored } from "./summaries.js";
import { handleTeamsApi } from "./teamsApi.js";
import { computeUsage, pageUsage, USAGE_PATH, UsageMemo, usageQueryOf } from "./usageApi.js";
import type { Vapid } from "./webpush.js";
import { handleWorkApi } from "./workApi.js";
import { handleWorkspaceApi } from "./workspaceApi.js";
import { YouFeed, type YouFigure, type YouMessage, type YouTopic } from "./you.js";

export interface ServerOptions {
  /** The store root: the file store's folder; on a database, where a copy of file contents is kept. */
  root: string;
  /** The clock of the audit trail, the spend limits' periods and retention; tests inject one. */
  now?: (() => number) | undefined;
  /** The store every log and document is read from and flushed to; a `FileStore` on `root` when absent. */
  store?: LiveStore | undefined;
  model: Model;
  /**
   * The model a council member speaks through, from its profile (docs/19_council.md). By
   * default a `claude` profile gets the Claude model it names when a key is available, and
   * everything else speaks through `model`.
   */
  modelFor?: ((profile: AgentProfile) => Model) | undefined;
  tools: ToolRegistry;
  token?: string | undefined;
  /**
   * Identity (auth.ts): dev mode with `token` as the shared token when absent; oidc mode
   * verifies ID tokens from the provider named (`authConfigFromEnv` reads HENOSIS_OIDC_*).
   */
  auth?: AuthConfig | undefined;
  /**
   * Built-in accounts (accounts.ts): the mailer codes go out through and the address they
   * come from; without both, no email is proven and no password is reset by mail.
   */
  mail?: { mailer: AccountMailer & NoticeMailer; from: string } | undefined;
  /**
   * Reaching a person when the app is closed (reach.ts; docs/30_notifications.md). `vapid` is
   * the server's push key pair (webpush.ts `vapidFrom`); without it web push is off and
   * Settings says so. `pushHosts` are push hosts allowed beside the browsers' own. `appUrl`
   * is where the web app is served: a mail's links point there, and without it no notice is
   * mailed. `pushFetch` is the test seam for the call to a push service.
   */
  vapid?: Vapid | null | undefined;
  pushHosts?: readonly string[] | undefined;
  appUrl?: string | undefined;
  pushFetch?: typeof fetch | undefined;
  /**
   * How many proxies in front of this server write `x-forwarded-for` (accountsApi.ts). 0, the
   * default, counts the account limits by the socket's own address and reads no header.
   */
  trustProxy?: number | undefined;
  defaultPolicy?: SessionPolicy;
  /**
   * How long a session at rest stays hosted after it was last touched (projectHost.ts
   * `SESSION_IDLE_MS`, ten minutes, when absent). It is hosted again when someone opens it.
   */
  sessionIdleMs?: number | undefined;
  /**
   * How long a claim lasts while its session says nothing (`CLAIM_IDLE_MS`, one hour, when
   * absent; 0 keeps it until the session comes to rest).
   */
  claimIdleMs?: number | undefined;
  /**
   * How long the server waits between the projects it opens by itself after a start (the ones
   * with a live session), so the first pages are answered in between. One second when absent.
   */
  wakePauseMs?: number | undefined;
  log?: (line: string) => void;
  /**
   * How many audit rows derived from session logs are kept in memory at once (auditIndex.ts);
   * 2,000 when absent. The trail is read a page at a time whatever this is.
   */
  auditRowsKept?: number | undefined;
  /**
   * The least time between two `you` messages to one person (you.ts); a second when absent.
   * Tests shorten it.
   */
  youEveryMs?: number | undefined;
  /** Which adapters run beside this server; reported by GET /api/integrations. */
  integrations?: Partial<Integrations>;
  /**
   * How the server holds organisations (orgs.ts): `shared`, the one-company server, by
   * default; `workspaces` for the hosted service, where each company makes its own workspace
   * and sees only that.
   */
  tenancy?: Tenancy | undefined;
  /**
   * The secret workspaces' model keys are sealed with (keys.ts, `keysSecretFrom`). Without it
   * the server keeps no keys and Settings says so.
   */
  keysSecret?: string | null | undefined;
  /**
   * The secret that sealed them before (keys.ts `keysSecretsFrom`): accepted for opening
   * while `henosis keys rotate` seals everything again under `keysSecret`. And where
   * `keysSecret` came from, for the health answer and Settings.
   */
  keysSecretPrevious?: string | null | undefined;
  keysSecretSource?: KeysSecretSource | undefined;
  /**
   * On a database: how often an idle server looks for what an operator's command left
   * (`OPERATOR_LOOK_DB_MS` when absent). A test's seam.
   */
  operatorLookMs?: number | undefined;
  /**
   * On a database: how old the documents may be before a read looks for what another process
   * wrote (`FRESH_FOR_MS`, two seconds, when absent). A test's seam.
   */
  freshForMs?: number | undefined;
  /**
   * Whether the server's own environment key may be called. True by default (`henosis serve`
   * on a person's own machine); the hosted service passes false, so only the key a workspace
   * connected ever reaches the provider for that workspace.
   */
  envKey?: boolean | undefined;
  /** Whether every provider call is blocked; HENOSIS_OFFLINE by default (tests inject). */
  offline?: (() => boolean) | undefined;
  /** How a key is checked with the provider, its models listed and its model built (tests inject stubs). */
  buildKeyed?: ((apiKey: string, modelId: string, endpoint: KeyedEndpoint) => Model) | undefined;
  checkKey?: ((key: string, model?: string) => Promise<KeyCheck>) | undefined;
  listModels?: ((key: string) => Promise<{ id: string; name: string }[]>) | undefined;
  /**
   * The workspace firewall (network.ts). `defaults` is the policy of an organisation that has
   * set none, on a one-organisation server (`henosis serve --allow`, `--egress open`); a
   * server of workspaces always starts a workspace with an empty allowed list. `resolve` and
   * `dial` are the gate's test seams.
   */
  egress?:
    | {
        defaults?: EgressPolicy | undefined;
        resolve?: EgressOptions["resolve"];
        dial?: EgressOptions["dial"];
      }
    | undefined;
  /**
   * Other addresses for the providers with a fixed one (providersApi.ts), and how a custom
   * endpoint's host name is resolved before it is called (endpoints.ts): tests point the
   * first at a stub on this machine and answer the second themselves.
   */
  providerBaseUrls?: Partial<Record<"openai" | "google", string>> | undefined;
  resolveHost?: Resolver | undefined;
  /**
   * How much a workspace and a person may hold (limits.ts): teams, projects, open invitations,
   * workspaces per person, connectors, council members. The defaults when absent.
   */
  limits?: Partial<ServerLimits> | undefined;
  /** Prices whoever runs the server gives, looked at before the list prices (prices.ts). */
  prices?: PriceRow[] | undefined;
  /**
   * The operator's token for `GET /api/metrics` (metrics.ts). On a server of workspaces the
   * route exists only with it; on a one-organisation server its admins read the metrics too.
   */
  metricsToken?: string | null | undefined;
  /**
   * How often every open socket's token is verified again (30 seconds when absent), so a
   * socket whose sign-in expired or was revoked is closed within a minute. Dev mode has none.
   */
  socketRecheckMs?: number | undefined;
  /**
   * How many requests one workspace's identity provider may make over SCIM: a burst, then a
   * steady rate a second (scimApi.ts; 300 and 40 when absent).
   */
  scimRate?: { burst?: number | undefined; perSecond?: number | undefined } | undefined;
}

/** How `attach` mounts the server on an http server it did not create (docs/20_hosting.md). */
export interface AttachOptions {
  /**
   * The path websocket upgrades are accepted on; `/ws` by default. Null accepts an upgrade on
   * any path, for a platform that rewrote `/ws` to the function's own path.
   */
  wsPath?: string | null | undefined;
  /**
   * A prefix the platform puts before every route (`/api/server` on Vercel, where the
   * function is reached as `/api/server` plus the rewritten path); stripped before routing.
   */
  apiPrefix?: string | undefined;
}

/** settings-page hook point: adapters flip their flag here (the CLI's `slack` command does). */
export interface Integrations {
  slack: boolean;
  /** The GitHub adapter runs beside this server: attached sessions keep a comment on their pull request. */
  github: boolean;
  /** A mailer is configured: leads get the digest. */
  email: boolean;
}

const DEFAULT_POLICY: SessionPolicy = { ...DEFAULT_SESSION_POLICY };

/** How often the server looks for an admin grant the operator's command left. */
const GRANTS_LOOK_MS = 2000;
/**
 * The same look on a database, where it is a question to the database each time (which
 * documents were written since the last look): a little slower, and still within the time
 * `henosis keys rotate` and `henosis workspace admin` wait for the server.
 */
export const OPERATOR_LOOK_DB_MS = 5000;

/** How often an open socket's token is verified again. */
const SOCKET_RECHECK_MS = 30_000;

/** How old the documents of a shared database may be before a read refreshes them. */
const FRESH_FOR_MS = 2000;
/** How many messages that are not messages a socket may send before it is closed. */
const MAX_BAD_MESSAGES = 5;
/** How long `close()` waits for the http server before it stops waiting. */
const CLOSE_GRACE_MS = 2000;

const issuesOf = (err: z.ZodError): string =>
  err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");

/** `POST /api/search/saved`: a query to keep, at most 200 characters. */
const SavedSearchInput = z.object({
  q: z.string().trim().min(1).max(MAX_SAVED_QUERY),
  name: z.string().trim().max(MAX_SAVED_QUERY).optional(),
  org: z.string().min(1).max(64).optional(),
});
/** `POST /api/notifications`: the ids to mark read. */
const ReadInput = z.object({ read: z.array(z.string().max(64)).max(500).default([]) });
/** `POST /api/memory/:org/keep` and `/retract`. */
const MemoryActionInput = z.object({
  conflictId: z.string().max(128).optional(),
  winnerId: z.string().max(128).nullable().optional(),
  entryId: z.string().max(128).optional(),
  reason: z.string().max(2000).optional(),
  note: z.string().max(2000).optional(),
});

/** `GET /api/teams/:team/board`: a team's projects for its manager's page, in one answer. */
const TEAM_BOARD_PATH = /^\/api\/teams\/([^/]+)\/board$/;
/** The latest sessions of each project it lists beside the live ones, unless `recent` asks. */
export const TEAM_BOARD_RECENT = 20;

/** Rows of each list on one page of `GET /api/chat/:org/directory`, and the most one request may ask for. */
export const DIRECTORY_PAGE = 50;
export const DIRECTORY_PAGE_MAX = 200;

/** The one message a socket sends to ask whether the server is there, and its answer. */
const BEAT = '{"type":"beat"}';

function isBeat(raw: RawData): boolean {
  return Buffer.isBuffer(raw) && raw.length === BEAT.length && raw.toString() === BEAT;
}

function isHealthPath(path: string): boolean {
  return path === "/health" || path === "/api/health" || path === READY_PATH;
}

/**
 * `GET /api/ready`: 200 only from a server that holds the store and answers requests. A
 * standby that waits, a server that is still loading, one whose database is away and one that
 * lost the store all answer 503, so a load balancer in front of two servers sends requests to
 * the one that serves (docs/28_private_cloud.md, "Standby").
 */
const READY_PATH = "/api/ready";

/** Ids the system writes under (the curator, an agent, a model, a session): never a person's. */
const NOT_A_PERSON = /^(curator|agent|system|council|anonymous|unknown)$|^(model|session|agent):/;

/** Where an OpenID Connect provider posts a logout token (revocation.ts). */
export const BACKCHANNEL_LOGOUT_PATH = "/api/auth/backchannel-logout";

/** The header a client names the signed-in person in, beside (or instead of) `?user=`. */
export const USER_HEADER = "x-henosis-user";

/** What a socket is told when its person was taken out of the workspace it was reading. */
const NO_LONGER_IN = "unauthorized: you are no longer in this workspace";
/** What a socket is told when the session it was reading was made private without it. */
const NOW_PRIVATE = "This session is private now, and you are not on its list.";
/** What a socket still in a session reads when the session is deleted (governance.ts). */
const SESSION_DELETED = "This session was deleted.";
/** The token ceiling of a council in a workspace on its own key, when the convener named none. */
export const DEFAULT_KEYED_COUNCIL_BUDGET = 400_000;
/** How many councils one person may have open at once in a workspace of the hosted service. */
export const MAX_OPEN_COUNCILS_PER_PERSON = 5;

/** What a socket sends, after it said who it is, to be told what waits on its person (you.ts). */
const YOU = '{"type":"you"}';

function isYou(raw: RawData): boolean {
  return Buffer.isBuffer(raw) && raw.length === YOU.length && raw.toString() === YOU;
}

/** One open socket, as the server needs it when a person is taken out of a workspace. */
interface Connection {
  userId(): string | null;
  /** Drop everything the socket holds of an organisation and say why. */
  dropOrg(orgId: string, why: string): void;
  /** A session's list changed: a socket whose person is no longer on it lets go of the session. */
  dropSession(sessionId: string, gone?: string): void;
  /** Close the socket (the person's sessions ended); a client still signed in dials again. */
  end(): void;
  /** Verify the socket's token again and close the socket when its sign-in has ended. */
  recheck(): Promise<void>;
}

type AnyClientMessage = ClientMessage | ProjectClientMessage | ChatClientMessage;
const AnyClientMessageSchema = ClientMessage.or(ProjectClientMessage).or(ChatClientMessage);

type OutgoingMessage =
  | ServerMessage
  | { type: "project.snapshot"; projectId: string; events: ProjectEvent[] }
  | { type: "project.event"; event: ProjectEvent }
  | { type: "fleet.brief"; markdown: string }
  | YouMessage
  | ChatServerMessage;

/** A mention of an agent that is waiting for the agent's next words. */
interface PendingReply {
  orgId: string;
  groupId: string;
  messageId: string;
  projectId: string;
  sessionId: string;
  /** The seq of the directive in the session; only later words answer it. */
  afterSeq: number;
}

export class HenosisServer {
  /** The storage seam (docs/04, "Storage"); the server owns it and closes it with itself. */
  readonly store: LiveStore;
  readonly projects = new Map<string, ProjectHost>();
  readonly orgs: OrgRegistry;
  readonly memories = new Map<string, MemoryStore>();
  /** One chat host per organisation, loaded on start and persisted on every event. */
  readonly chats = new Map<string, ChatHost>();
  /** What waits on each person who has a socket open (you.ts). */
  readonly you: YouFeed;
  /** The lifetime a workspace gives an approval or a plan nobody answers (lifetime.ts). */
  readonly lifetime: WaitLifetime;
  /** One council host per organisation: it runs the councils its chat log convenes. */
  readonly councils = new Map<string, CouncilHost>();
  /** The workspaces' own model keys, sealed (keys.ts). */
  readonly vault: KeyVault;
  /** The workspaces' connectors and their sealed tokens (connectors.ts). */
  readonly connectors: ConnectorRegistry;
  readonly notifier: Notifier;
  /** What reaches a person whose app is closed: their devices, the queue, the mail (reach.ts). */
  readonly reach: Reach;
  /** Who is asking: dev-mode assertions or verified ID tokens (auth.ts). */
  readonly auth: Auth;
  /** The server's own accounts and their sessions; null outside `accounts` mode. */
  readonly accounts: Accounts | null;
  /** Tokens per person per calendar day, for the glance's "tokens today" (glance.ts); a file under `root` in every edition. */
  readonly usageDays: UsageDays;
  /** What the usage report keeps between two requests (usageApi.ts). */
  readonly usageMemo = new UsageMemo();
  /** "Keep this search": saved queries per person, persisted at <root>/searches.json. */
  readonly searches: SavedSearches;
  /** Live adapter status; mutable so an adapter started after `listen` can report itself. */
  readonly integrations: Integrations;
  /** Member models (docs/19_council.md): the `Model` a profile runs on, by provider and model id. */
  readonly models: ModelFactory;
  /** The tools an agent may call here: every one given, less those a server of workspaces must not run. */
  readonly tools: ToolRegistry;
  /** Each workspace's network policy and the gate its agents' tools go through (network.ts). */
  readonly network: WorkspaceNetwork;
  /** Team skills (docs/22_skills.md): each workspace's library, and the watcher that drafts from sessions. */
  readonly skills: SkillRegistry;
  readonly skillWatcher: SkillWatcher;
  /** Benchmarks from the team's own work (docs/27_benchmarks.md): the cases, the watcher, the runs. */
  readonly benchmarks: BenchmarkRegistry;
  readonly benchmarkWatcher: BenchmarkWatcher;
  readonly benchmarkRunner: BenchmarkRunner;
  /** Private sessions: who may read which (privacy.ts). */
  readonly privacy: SessionPrivacy;
  /** The desk: the workspace's own agent, its questions and its follow-ups (desk.ts). */
  readonly desk: Desk;
  /** The audit trail, spend limits and retention of every workspace (governance.ts). */
  readonly governance: Governance;
  /** The last summary of every project (summaries.ts): what the glance and the lists read. */
  readonly summaries: Summaries;
  /** What each workspace's identity provider pushed over SCIM, and what it means here (scim.ts). */
  readonly directory: Directory;
  /** oidc: the sign-ins the provider ended before their tokens did (revocation.ts); null elsewhere. */
  readonly revocations: Revocations | null;
  /** oidc: the day each person last showed a valid token (revocation.ts); null elsewhere. */
  readonly seen: SeenLog | null;
  /** Logout tokens one address may post: a burst, then one a second. */
  private readonly logouts = new RateLimit(60, 1);
  private readonly scimLimits: ScimLimits;
  private deskTimer: NodeJS.Timeout | null = null;
  /** Verifies every open socket's token again on a timer (see `ServerOptions.socketRecheckMs`). */
  private authTimer: NodeJS.Timeout | null = null;
  /** Looks for what the operator's commands left, on a store no request has to read first. */
  private operatorTimer: NodeJS.Timeout | null = null;
  /** What whoever runs the server watches: counters, timings and the request ids (metrics.ts). */
  readonly metrics = new Metrics();
  /** When the session hosts were last swept for idle ones, and whether the live ones were opened. */
  private lastHostSweep = 0;
  private woke = false;
  /** Display names learned from sessions and chat subscriptions for people users.json does not know. */
  private readonly names = new Map<string, string>();
  private readonly pendingReplies = new Map<string, PendingReply[]>();
  /** Writes per person: a burst, then a steady few a second (http.ts `RateLimit`). */
  private readonly writes = new RateLimit(120, 20);
  /** Forced reads of the shared documents: a burst, then four a second. */
  private readonly refreshes = new RateLimit(8, 4);
  /** Every open socket with what it is subscribed to, so a removal reaches it (`evict`). */
  private readonly connections = new Set<Connection>();
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;

  constructor(private readonly opts: ServerOptions) {
    // Every line logged while a request is answered names that request (metrics.ts).
    const rawLog = opts.log;
    if (rawLog) {
      opts = { ...opts, log: (line: string) => rawLog(withRequestId(line)) };
      this.opts = opts;
    }
    this.store = opts.store ?? new FileStore(opts.root);
    this.orgs = new OrgRegistry(this.store);
    this.orgs.limits = resolveLimits(opts.limits);
    // Under oidc nothing else holds the people a token named across a restart (orgs.ts).
    this.orgs.keepResolved = opts.auth?.mode === "oidc";
    this.summaries = new Summaries(
      this.store,
      (projectId) => this.orgs.project(projectId)?.orgId ?? null,
    );
    this.auth = new Auth(opts.auth ?? { mode: "dev", token: opts.token });
    this.accounts =
      opts.auth?.mode === "accounts"
        ? new Accounts({
            store: this.store,
            signup: opts.auth.signup,
            mailer: opts.mail?.mailer,
            mailFrom: opts.mail?.from,
            log: opts.log,
          })
        : null;
    const accounts = this.accounts;
    if (accounts)
      this.auth.useAccounts({
        // A token this process does not know may be one another instance just made.
        verify: async (token) =>
          accounts.principalOfToken(token) ??
          (this.store.refreshDocs
            ? this.freshen(true).then(() => accounts.principalOfToken(token))
            : null),
        describe: () => ({ signup: accounts.signup, mail: accounts.mail }),
      });
    this.notifier = new Notifier(this.store, null, opts.log ?? (() => {}));
    // Kept with the store, so on a database they outlive the machine (docs/20_hosting.md).
    this.usageDays = new UsageDays(this.store, undefined, opts.root);
    this.searches = new SavedSearches(this.store, opts.root);
    // Every push payload carries the needs-you figure, so the badge and the tab agree.
    this.notifier.badge = (userId) => this.glance(userId).needsYou;
    // The notices that wait on a person leave the server from a queue of their own (reach.ts).
    this.reach = new Reach({
      store: this.store,
      vapid: opts.vapid ?? null,
      pushHosts: opts.pushHosts,
      mail: opts.mail ?? null,
      appUrl: opts.appUrl ?? null,
      // The stop link of a mail is signed with the secret the server already keeps.
      secret: opts.keysSecret ?? opts.vapid?.privateKey ?? null,
      // A link in a mail sent before the secret changed is honoured while the old one is given.
      previousSecret: opts.keysSecretPrevious ?? null,
      // A browser's push keys are sealed like the other secrets the server keeps (keys.ts).
      sealer: new Sealer(opts.keysSecret ?? null, opts.keysSecretPrevious ?? null),
      // Built-in accounts know whose address was proven by a mailed code; elsewhere it is
      // the address a verified sign-in carried (`reach.seen`).
      ...(accounts
        ? {
            emailOf: (userId: string) => accounts.provenEmail(userId),
          }
        : {}),
      waiting: (userId, tag) => this.notifier.waiting(userId, tag),
      isPrivate: (n) => {
        const m = n.link.match(/^henosis:\/\/p\/[^/?#]+\/s\/([^/?#]+)/);
        return m ? this.privacy.isPrivate(decodeURIComponent(m[1] as string)) : false;
      },
      badge: (userId) => this.glance(userId).needsYou,
      fetch: opts.pushFetch,
      now: opts.now,
      log: opts.log,
    });
    this.notifier.watcher = this.reach;
    // What waits on a person, said on the sockets they hold when it changes (you.ts).
    this.you = new YouFeed({
      read: (userId, topic) => this.youFigure(userId, topic),
      inOrg: (userId, orgId) => !this.orgs.strict || this.orgs.isMember(userId, orgId),
      everyMs: opts.youEveryMs,
      log: opts.log,
    });
    this.notifier.onChange = (userId) => {
      this.you.touch(userId, "inbox");
      // What settles or files a decision moves the needs-you figure with it.
      this.you.touch(userId, "glance");
    };
    this.integrations = { slack: false, github: false, email: false, ...opts.integrations };
    this.vault = new KeyVault(this.store, opts.keysSecret ?? null, opts.keysSecretPrevious ?? null);
    this.models = new ModelFactory({
      vault: this.vault,
      fallback: opts.model,
      ...(opts.envKey === false ? { claude: () => false } : {}),
      ...(opts.offline ? { offline: opts.offline } : {}),
      ...(opts.buildKeyed ? { buildKeyed: opts.buildKeyed } : {}),
      ...(opts.providerBaseUrls ? { baseUrls: opts.providerBaseUrls } : {}),
      customFetch: this.customFetch,
      // The workspace's spend limits: asked before every model call, told after (governance.ts).
      meter: {
        before: (...a) => this.governance.meter.before(...a),
        after: (...a) => {
          this.metrics.model(a[2], a[4]);
          this.governance.meter.after(...a);
        },
      },
      // A store other processes write: what the provider says of a key is recorded on the
      // keys as the store holds them at that moment.
      ...(this.store.refreshDocs ? { fresh: () => this.freshen(true) } : {}),
      log: opts.log,
    });
    this.skills = new SkillRegistry(this.store);
    this.skillWatcher = new SkillWatcher({
      registry: this.skills,
      // A draft is written by a model only on the workspace's own key; otherwise it is assembled.
      modelFor: (orgId, from) =>
        this.models.keyed(orgId)
          ? this.models.sessionModel(orgId, undefined, () => ({
              purpose: "skill-draft",
              who: from?.session.state().ownerId ?? null,
              projectId: from?.projectId,
              sessionId: from?.sessionId,
            }))
          : null,
      onDrafted: (w, skill) => {
        this.raiseSkill(w, skill);
        this.governance.enrich(w.orgId, "skill-draft", w.session.state().ownerId ?? null, {
          agent: "Skill writer",
          projectId: w.projectId,
          sessionId: w.sessionId,
          outcome: "drafted",
          note: `Drafted the skill ${skill.name}`,
        });
      },
      ...(this.store.refreshDocs ? { fresh: () => this.freshen(true) } : {}),
      log: opts.log,
    });
    this.privacy = new SessionPrivacy(this.store);
    this.desk = new Desk({
      store: this.store,
      privacy: this.privacy,
      projects: this.projects,
      projectsOf: (orgId) =>
        this.orgs.orgs.orgs
          .find((o) => o.id === orgId)
          ?.teams.flatMap((t) =>
            t.projects.map((pr) => ({ projectId: pr.id, teamId: t.id, name: pr.name })),
          ) ?? [],
      project: (projectId) => this.project(projectId),
      chat: (orgId) => this.chat(orgId),
      memory: (orgId) => this.memory(orgId),
      skills: (orgId) => this.skills.list(orgId),
      searchSource: (orgId, viewer, view) => this.searchSource(orgId, viewer, view),
      // The answer is written by a model only on the workspace's own key; otherwise assembled.
      model: (orgId, asker) =>
        this.models.keyed(orgId)
          ? this.models.sessionModel(orgId, undefined, () => ({
              purpose: "desk",
              who: asker ?? null,
            }))
          : null,
      onAnswer: (orgId, askerId, answer) =>
        this.governance.enrich(orgId, "desk", askerId, {
          agent: "Desk",
          outcome: answer.asked
            ? "asked a person"
            : answer.by === "model"
              ? "answered by the model"
              : answer.found
                ? "answered from the record"
                : "no answer",
          note: `Read ${answer.sources.length} ${answer.sources.length === 1 ? "source" : "sources"} of the record`,
        }),
      people: (orgId) => this.peopleOf(orgId),
      nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
      leadsOf: (orgId, projectId) => this.leadsOf(orgId, projectId),
      sight: (userId, sessionId) => this.sight(userId, sessionId),
      notify: (userId, input) => {
        // On a server of workspaces a person taken out of the workspace is told nothing more.
        if (!NOT_A_PERSON.test(userId)) this.notifier.notify(userId, input);
      },
      settle: (tags) => this.notifier.settle(tags),
      orgIds: () => this.orgs.orgs.orgs.map((o) => o.id),
      onUsage: (userId, usage) => this.usageDays.record(userId, usage),
      log: opts.log,
    });
    this.governance = new Governance({
      store: this.store,
      root: opts.root,
      orgs: this.orgs,
      projects: this.projects,
      chats: this.chats,
      privacy: this.privacy,
      nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
      notify: (userId, input) => {
        if (!NOT_A_PERSON.test(userId)) this.notifier.notify(userId, input);
      },
      removeSession: (projectId, sessionId) => this.removeSession(projectId, sessionId),
      ...(opts.prices ? { prices: new PriceTable(opts.prices) } : {}),
      sessionRowsKept: opts.auditRowsKept,
      now: opts.now,
      log: opts.log,
    });
    this.lifetime = new WaitLifetime({
      store: this.store,
      orgs: this.orgs,
      projects: this.projects,
      now: opts.now,
      log: opts.log,
    });
    this.benchmarks = new BenchmarkRegistry(this.store);
    this.benchmarkWatcher = new BenchmarkWatcher({
      registry: this.benchmarks,
      sessionsOf: (orgId) => this.benchmarkSessions(orgId),
      isPrivate: (sessionId) => this.privacy.isPrivate(sessionId),
      namesOf: (orgId) => this.peopleOf(orgId).map((p) => p.name),
      onProposed: (orgId, benchmark) => this.raiseBenchmark(orgId, benchmark),
      ...(this.store.refreshDocs ? { fresh: () => this.freshen(true) } : {}),
      log: opts.log,
    });
    this.benchmarkRunner = new BenchmarkRunner({
      registry: this.benchmarks,
      tools: () => this.tools,
      modelFor: (orgId, target) => this.benchmarkModel(orgId, target.provider, target.model),
      // A rubric line is judged only on the workspace's own key, never on one of the server's.
      judgeFor: (orgId) => (this.models.keyed(orgId) ? this.models.sessionModel(orgId) : null),
      skillsFor: (orgId, projectId) => this.skills.inScope(orgId, projectId, "recipe"),
      onUsage: (_orgId, userId, usage) => this.usageDays.record(userId, usage),
      ...(this.store.refreshDocs ? { fresh: () => this.freshen(true) } : {}),
      log: opts.log,
    });
    this.orgs.tenancy = opts.tenancy ?? "shared";
    // A server of workspaces runs nothing on its own machine for anyone: a tool that starts a
    // process here (the shell) would run with this process's files and environment, which hold
    // every workspace's logs and the secret their keys are sealed with.
    this.tools = this.orgs.strict ? opts.tools.withoutHostTools() : opts.tools;
    this.network = new WorkspaceNetwork({
      store: this.store,
      strict: () => this.orgs.strict,
      nameOf: (orgId) => this.orgs.orgs.orgs.find((o) => o.id === orgId)?.name ?? orgId,
      defaults: opts.egress?.defaults,
      screenModel: (orgId) => this.screenModel(orgId),
      resolve: opts.egress?.resolve,
      dial: opts.egress?.dial,
    });
    this.connectors = new ConnectorRegistry({
      store: this.store,
      secret: opts.keysSecret ?? null,
      previousSecret: opts.keysSecretPrevious ?? null,
      network: this.network,
      strict: () => this.orgs.strict,
      // A server one organisation runs reaches its own network; `dial` is a test's seam.
      allowHttp: () => !this.orgs.strict || opts.egress?.dial !== undefined,
      inWorkspace: (userId, orgId) => this.orgs.canSee(userId, orgId),
      nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
      limits: () => this.orgs.limits,
      log: opts.log,
    });
    // supabase mode on a one-org server: a verified stranger is placed by the auto-join rules
    // (orgs.ts). On a server of workspaces nobody is placed: people make or join a workspace.
    this.orgs.autoJoin =
      (opts.auth?.mode === "supabase" || opts.auth?.mode === "accounts") && !this.orgs.strict
        ? (opts.auth.autoJoin ?? DEFAULT_AUTO_JOIN)
        : [];
    this.scimLimits = new ScimLimits(opts.scimRate);
    const oidc = this.auth.mode === "oidc";
    this.revocations = oidc ? new Revocations(this.store, opts.now) : null;
    this.seen = oidc ? new SeenLog(this.store, opts.now) : null;
    if (this.revocations) this.auth.useRevocations(this.revocations);
    // The mapping's claims are read from the registry as it stands (auth.ts).
    this.auth.useMapping(() => this.orgs.sso);
    this.auth.log = opts.log ?? null;
    this.directory = new Directory({
      store: this.store,
      orgs: this.orgs,
      onRemoved: (orgId, userId) => this.castOut(orgId, userId),
      onRole: (orgId, userId) => this.syncLedgerRoles(orgId, userId),
      audit: (orgId, by, act, note) =>
        void this.governance.recordAdmin(orgId, by, act, note, { agent: "Directory sync" }),
      // One organisation under company sign-in: the directory and the sign-in are one company's.
      canListEarly: () => !this.orgs.strict && this.auth.mode === "oidc",
      // A one-organisation server shows itself to anyone who can sign in, so there a person
      // the directory deactivated is refused at sign-in too.
      blocks: () => !this.orgs.strict,
      now: opts.now,
      log: opts.log,
    });
    for (const o of this.orgs.orgs.orgs) this.chat(o.id);
    // What `henosis workspace admin` left while no server ran is taken in now.
    this.applyGrants(true);
  }

  /**
   * How a workspace's own endpoint is called (endpoints.ts). A server of workspaces calls
   * only https hosts on the public internet; a one-organisation server, which runs on that
   * organisation's own network, may call http and private hosts (its own Ollama or vLLM).
   */
  private get endpointPolicy() {
    return { allowPrivate: !this.orgs.strict };
  }

  private readonly customFetch: typeof fetch = (input, init) =>
    guardedFetch(this.endpointPolicy, this.opts.resolveHost)(input, init);

  /** What `/health` reports beside the sessions: the model, the store and the identity mode in use. */
  describe(): {
    model: "scripted" | "claude";
    store: "file" | "postgres";
    auth: AuthMode;
    tenancy: Tenancy;
    keys: boolean;
    sealing: { source: KeysSecretSource; previous: boolean; pending: number; unreadable: number };
  } {
    return {
      // The server's own model: what a workspace without a key of its own runs on.
      model: this.opts.model.name.startsWith("scripted") ? "scripted" : "claude",
      store: this.store instanceof MirrorStore ? "postgres" : "file",
      auth: this.auth.mode,
      tenancy: this.orgs.tenancy,
      // Whether workspaces can connect their own model key here (the vault has a secret).
      keys: this.vault.configured,
      // Where the sealing secret comes from, whether the one before it is still accepted, and
      // how much is still sealed under that one (`henosis keys rotate` brings it to none).
      sealing: {
        source: this.keysSource,
        previous: Boolean(this.opts.keysSecretPrevious),
        pending: this.sealed().previous,
        unreadable: this.sealed().unreadable,
      },
    };
  }

  /** Where the sealing secret came from, as whoever built the server said. */
  private get keysSource(): KeysSecretSource {
    return this.opts.keysSecretSource ?? (this.opts.keysSecret ? "env" : "none");
  }

  private sealedMemo: { at: number; counts: SealCounts } | null = null;

  /** Every sealed secret by the secret it opens under; counted again every few seconds at most. */
  private sealed(): SealCounts {
    const now = Date.now();
    if (!this.sealedMemo || now - this.sealedMemo.at > 5000)
      this.sealedMemo = { at: now, counts: sealingCounts(this.vault, this.connectors) };
    return this.sealedMemo.counts;
  }

  /**
   * The model the guard's screen asks for a workspace (runner/guard.ts): the workspace's own
   * key, or on a one-organisation server the model its owner started it with. Never the
   * scripted stand-in and, on a server of workspaces, never anyone's key but the workspace's:
   * null then, and the screen asks a person instead.
   */
  private screenModel(orgId: string): Model | null {
    const source = this.models.source(orgId);
    if (source === "workspace" || (source === "server" && !this.orgs.strict))
      return this.models.sessionModel(orgId, undefined, () => ({ purpose: "guard", who: null }));
    return null;
  }

  /**
   * A session was deleted (governance.ts): every socket lets go of it, its host closes, the
   * project's ledger marks it closed, and nothing that points at it stays in an inbox.
   */
  private removeSession(projectId: string, sessionId: string): void {
    for (const c of this.connections) c.dropSession(sessionId, SESSION_DELETED);
    const host =
      this.projects.get(projectId) ??
      (this.orgs.project(projectId) ? this.project(projectId) : null);
    host?.closeSession(sessionId);
    if (host?.state().sessions[sessionId]?.open) host.project.closeSession(sessionId);
    const link = `henosis://p/${projectId}/s/${sessionId}`;
    const orgId = this.orgs.project(projectId)?.orgId;
    for (const p of orgId ? this.orgs.members(orgId) : [])
      this.notifier.drop(p.id, (n) => n.link === link);
    host?.resend();
  }

  // ---- private sessions and the desk -------------------------------------------------------

  /**
   * How much of a session a person may read (privacy.ts): all of an open one; of a private one
   * all for its owner and the people it names, existence and spend for a lead of its project,
   * nothing for anyone else.
   */
  sight(userId: string | null, sessionId: string): Sight {
    const r = this.privacy.record(sessionId);
    if (!r || this.privacy.reads(userId, sessionId)) return "all";
    return userId && this.leadsProject(userId, r.projectId) ? "spend" : "none";
  }

  /** A lead or admin of a project, as identity says now (and, on a one-org server, as its ledger remembers). */
  private leadsProject(userId: string, projectId: string): boolean {
    const ref = this.orgs.project(projectId);
    if (!ref) return false;
    if (this.isLead(userId, ref.orgId, { projectId, teamId: ref.teamId })) return true;
    return (
      !this.orgs.strict &&
      (this.projects.get(projectId)?.project.rankOf(userId) ?? 0) >= PROJECT_RANK.lead
    );
  }

  /** The people of a workspace: who a question can go to, who a session can be shared with. */
  private peopleOf(orgId: string): { id: string; name: string }[] {
    const dir = this.chatDirectory(orgId);
    const people = new Map<string, { id: string; name: string }>();
    const add = (id: string, name?: string) => {
      if (people.has(id) || NOT_A_PERSON.test(id)) return;
      const p = dir.person(id);
      if (p) people.set(id, { id, name: name ?? p.name });
    };
    for (const m of this.orgs.members(orgId)) add(m.id, m.name);
    for (const u of this.orgs.users.values()) add(u.id, u.name);
    for (const [id] of this.names) add(id);
    for (const [projectId, host] of this.projects)
      if (this.orgs.project(projectId)?.orgId === orgId)
        for (const m of Object.values(host.state().members)) add(m.userId, m.name);
    return [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The leads of a project (with null, of the workspace): the project's own first, then the admins. */
  private leadsOf(orgId: string, projectId: string | null): string[] {
    const people = this.peopleOf(orgId).map((p) => p.id);
    const ofProject = projectId ? people.filter((id) => this.leadsProject(id, projectId)) : [];
    const admins = people.filter((id) => this.isLead(id, orgId, {}));
    // The project's own leads before the people who lead everything.
    const own = ofProject.filter((id) => !admins.includes(id));
    return [...new Set([...own, ...ofProject, ...admins])];
  }

  /**
   * A search source for one workspace as one person may read it (search.ts). `own`: the person's
   * whole view, their private memory included (the desk on the home page). `shared`: only what
   * every person of the workspace's sessions may read (a session agent's search). A group id:
   * what everyone in that group may read (the desk answering in the group). Absent: the search
   * page, as it always was, less the private sessions the person is not on the list of.
   */
  private searchSource(
    orgId: string | null,
    viewer: string | null,
    view?: "own" | "shared" | { groupId: string },
  ): SearchSource {
    const narrow = view === "shared" || typeof view === "object";
    return {
      root: this.opts.root,
      projects: this.projects,
      orgs: this.orgs,
      chats: this.chats,
      memory: (o) => this.memory(o),
      // On a server of workspaces a learned name is a person of the searched workspace
      // or nobody: names are learned from every session of every workspace.
      names: this.orgs.strict
        ? new Map([...this.names].filter(([id]) => orgId && this.orgs.isMember(id, orgId)))
        : this.names,
      // What was said in a group is found by the group's own people.
      readsGroup: (group) =>
        typeof view === "object"
          ? group.id === view.groupId
          : view !== "shared" && Boolean(viewer) && isGroupMember(group, viewer as string),
      // A private session is found by the people on its list, and by nobody through a place
      // that others read.
      readsSession: (sessionId) =>
        narrow ? !this.privacy.isPrivate(sessionId) : this.privacy.reads(viewer, sessionId),
      ...(view === "own" ? { reader: viewer } : {}),
      // What a personal connector returned is found only by the people who have it, and by
      // nobody through a place that others read.
      sessionEvents: (org, events) => this.connectors.viewFor(org, narrow ? null : viewer)(events),
    };
  }

  /** A session's list changed: the ledgers, the sockets and the inboxes that showed it follow. */
  private onPrivacy(projectId: string, sessionId: string): void {
    for (const c of this.connections) c.dropSession(sessionId);
    const host = this.projects.get(projectId);
    host?.resend();
    // A summary counts private sessions apart: it is taken again.
    host?.touchSummary();
    const st = host?.peekState(sessionId);
    const link = `henosis://p/${projectId}/s/${sessionId}`;
    for (const p of Object.values(st?.participants ?? {}))
      if (p.actor.kind === "human" && !this.privacy.reads(p.actor.id, sessionId))
        this.notifier.drop(p.actor.id, (n) => n.link === link);
  }

  /**
   * A private session's list changed. A person put on it is told once, by name, and that is
   * all the notice says: the session's title and what is in it stay inside it. A person
   * taken off it is told nothing more, and the invitation leaves their inbox.
   */
  private onShared(
    projectId: string,
    sessionId: string,
    change: { added: string[]; removed: string[] },
    by: string,
  ): void {
    const ref = this.orgs.project(projectId);
    const tag = (userId: string) => `invite:${sessionId}:${userId}`;
    for (const userId of change.removed) this.notifier.drop(userId, (n) => n.tag === tag(userId));
    const who = this.orgs.user(by)?.name ?? this.names.get(by) ?? by;
    for (const userId of change.added) {
      if (userId === by || NOT_A_PERSON.test(userId)) continue;
      if (this.orgs.strict && (!ref || !this.orgs.isMember(userId, ref.orgId))) continue;
      this.notifier.notify(userId, {
        kind: "mention",
        who,
        verb: "invited you to",
        what: "a private session.",
        body: "It is shared with you by name · open it to read it",
        link: `henosis://p/${projectId}/s/${sessionId}`,
        tag: tag(userId),
        waits: true,
      });
    }
  }

  /** The desk was mentioned in a group: it answers there, from what the whole group may read. */
  private askDeskInChat(host: ChatHost, group: Group, e: ChatEvent, authorName: string): void {
    if (e.kind !== "message.posted") return;
    const messageId = e.payload.messageId;
    const question = e.payload.text.replace(DESK_MENTION, "$1").trim();
    const say = (text: string) => {
      try {
        host.chat.deskReply(group.id, messageId, text);
      } catch (err) {
        this.opts.log?.(
          `desk: reply in ${group.id} dropped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
    if (!question) {
      say("Ask me a question after my name and I will look it up.");
      return;
    }
    void this.desk
      .ask(host.orgId, { userId: e.actor, name: authorName }, question, {
        kind: "chat",
        groupId: group.id,
        messageId,
      })
      .then((answer) => say(deskMessage(answer)))
      .catch((err: unknown) => {
        this.opts.log?.(`desk: ${err instanceof Error ? err.message : String(err)}`);
        say("I could not look that up just now. Ask me again in a moment.");
      });
  }

  /**
   * The glance for a person: what needs them, the top gate, the agents running and the
   * tokens today, over the projects identity gives them (every project for an unknown user,
   * as `/api/me` lists them).
   */
  glance(userId: string) {
    return computeGlance(this.glanceSource(userId), userId);
  }

  /**
   * One of the three figures `you` carries (you.ts), from what the three lists answer: the
   * unread inbox, the glance's needs-you number, the unread chat of the person's groups.
   * `of` is what a tab shows of each, so a change of any of it moves the figure's mark.
   */
  private youFigure(userId: string, topic: YouTopic): YouFigure {
    if (topic === "inbox") {
      const items = this.notifier.list(userId, false, 0);
      return {
        count: items.filter((n) => !n.read).length,
        of: items.map((n) => [n.id, n.read, n.at, n.title, n.body]),
      };
    }
    if (topic === "glance") {
      const g = this.glance(userId);
      return {
        count: g.needsYou,
        // The agents at work and the tokens of the day move all the time and are not what
        // waits on a person: whether anything runs at all is.
        of: [
          g.approvals,
          g.handoffs,
          g.topGate,
          g.agents.running > 0,
          g.agents.awaitingApproval,
          g.agents.blocked,
        ],
      };
    }
    let count = 0;
    const of: unknown[] = [];
    for (const o of this.orgs.orgsFor(userId)) {
      const st = this.chat(o.id).state();
      for (const g of Object.values(st.groups)) {
        if (!g.members.some((m) => m.kind === "human" && m.userId === userId)) continue;
        const unread = unreadIn(st, userId, g.id);
        count += unread;
        of.push([
          g.id,
          g.name,
          g.purpose,
          g.members.length,
          g.lastSeq,
          unread,
          councilsOf(st.councils ?? {}, g.id).map((c) => [c.id, c.status, c.lastSeq]),
        ]);
      }
    }
    return { count, of };
  }

  /**
   * Approve or Deny from a widget (glance.ts `castGlanceVote`): the App Intent's server half.
   * The same vote as in the session; a plain approve under a release gate sends
   * `DEFAULT_RATING`. The session is driven on, as after a vote over the socket.
   */
  glanceVote(userId: string, input: GlanceVote): GlanceVoteResult {
    const source = this.glanceSource(userId);
    const mine = new Set(this.glanceProjects(userId));
    // On a server of workspaces a vote reaches only a project of the person's own workspaces;
    // any other project answers as a project that does not exist, whatever it holds.
    if (this.orgs.strict && !mine.has(input.projectId)) throw new GlanceVoteError(404, "not found");
    const src: GlanceVoteSource = {
      ...source,
      // The vote is a write: the project and the session it names are opened for it.
      find: (projectId, sessionId) => {
        if (!mine.has(projectId)) return null;
        try {
          return this.project(projectId).open(sessionId) ?? null;
        } catch {
          return null;
        }
      },
      nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
    };
    const result = castGlanceVote(src, userId, input);
    const sh = this.projects.get(input.projectId)?.hosts.get(input.sessionId);
    if (sh) void sh.drive("main");
    return result;
  }

  /**
   * The projects a person's glance and rail count: the ones identity gives them. A one-org
   * server also counts the projects that are open; a person sees only their own workspaces'
   * on a server of several.
   */
  glanceProjects(userId: string): string[] {
    const ids = new Set(this.orgs.projectsFor(userId).map((p) => p.projectId));
    if (!this.orgs.strict) for (const id of this.projects.keys()) ids.add(id);
    return [...ids];
  }

  /**
   * A project's summary without opening it (summaries.ts): the open host's own when the
   * project is open, else the one kept in the store, else (a store from before summaries were
   * kept) one pass over its ledger, kept from then on. Null for a project nothing ever happened in.
   */
  summaryOf(projectId: string): ProjectSummary | null {
    const open = this.projects.get(projectId);
    if (open) return open.summary();
    const kept = this.summaries.get(projectId);
    if (kept) return kept;
    const made = summariseStored(this.store, projectId, (id) => this.privacy.isPrivate(id));
    if (made) this.summaries.set(made);
    return made;
  }

  private glanceSource(userId: string): GlanceSource {
    const ids = this.glanceProjects(userId);
    const user = this.orgs.user(userId);
    return {
      // No project is opened for a glance: each is read from its summary.
      projects: () =>
        ids.flatMap((id) => {
          const s = this.summaryOf(id);
          return s ? [s] : [];
        }),
      user: user ? { id: user.id, name: user.name } : null,
      roleIn: (projectId, ownerId) => {
        const ref = this.orgs.project(projectId);
        return ref ? this.orgs.sessionRole(userId, ref, ownerId) : null;
      },
      usageDays: this.usageDays,
      reads: (sessionId) => this.privacy.reads(userId, sessionId),
    };
  }

  /** Get or create the host for a project known to the org registry (or "default"). */
  project(projectId: string): ProjectHost {
    let p = this.projects.get(projectId);
    if (p) return p;
    const ref = this.orgs.project(projectId);
    if (!ref) throw new KernelError("not_found", `unknown project ${projectId}`);
    const base = {
      root: this.opts.root,
      store: this.store,
      projectId,
      orgId: ref.orgId,
      teamId: ref.teamId,
      name: ref.name,
      // The workspace's own key when it connected one, else the server's model (models.ts).
      model: this.models.sessionModel(ref.orgId),
      // A session's agent runs on the workspace default unless its owner's profile says otherwise.
      modelFor: (sessionId: string) => {
        const ownerOf = () =>
          this.projects.get(projectId)?.hosts.get(sessionId)?.session.state().ownerId ?? null;
        return this.models.sessionModel(
          ref.orgId,
          () => {
            const ownerId = ownerOf();
            return ownerId ? this.orgs.personalAgent(ownerId) : null;
          },
          // A session's tokens are its owner's, as the usage report counts them.
          () => ({ purpose: "session", who: ownerOf(), projectId, sessionId }),
        );
      },
      tools: this.tools,
      sessionPolicy: this.opts.defaultPolicy ?? DEFAULT_POLICY,
      memory: this.memory(ref.orgId),
      // The workspace's firewall: every outbound call of its agents' tools goes through it.
      firewall: this.network.firewall(ref.orgId),
      // The skills of the workspace this project is in, and of no other.
      skills: (sessionId: string) => this.skills.accessFor(ref.orgId, projectId, sessionId),
      // The connectors of the workspace this project is in, and of no other.
      connectors: () => this.connectors.forSession(ref.orgId),
      // Private sessions: what each person may read of the ledger, and what an agent is told.
      sight: (userId: string | null, sessionId: string) => this.sight(userId, sessionId),
      isPrivate: (sessionId: string) => this.privacy.isPrivate(sessionId),
      // The desk: the record an agent may look an answer up in, and a named person to ask.
      desk: (sessionId: string) => this.desk.accessFor(ref.orgId, projectId, sessionId),
      sessionIdleMs: this.opts.sessionIdleMs,
      claimIdleMs: this.opts.claimIdleMs,
      // The sessions the kept summary lists as live are hosted as the project opens.
      liveHint: Object.keys(this.summaries.get(projectId)?.cards ?? {}),
      onSummary: (summary: ProjectSummary) => {
        this.summaries.set(summary);
        // The glance is read from the summaries: when one was made again, what needs the
        // people of the workspace may have changed (you.ts looks, at most once a second).
        this.you.touchOrg(ref.orgId, "glance");
      },
    };
    p = new ProjectHost(this.opts.log ? { ...base, log: this.opts.log } : base);
    this.projects.set(projectId, p);
    this.summaries.set(p.summary());
    const host = p;
    host.project.onEvent((e) => {
      this.metrics.event("ledger");
      const leads = Object.values(host.state().members)
        .filter((m) => m.role !== "member")
        .map((m) => m.userId);
      this.notifier.onProjectEvent(projectId, e, leads, host.state().name || ref.name);
    });
    host.onSessionAttached((sessionId, sh) => {
      sh.session.onEvent((raw) => {
        this.metrics.event("session");
        // The audit trail clocks every turn: a log's own clock is logical (governance.ts).
        this.governance.onSessionEvent(ref.orgId, sessionId, raw);
        this.lifetime.onSessionEvent(ref.orgId, sessionId, raw);
        // What is told outside the session (a notification, a group, a kept search) is the
        // event as nobody in particular may read it: nothing of a personal connector.
        const e = sh.publicEvent(raw);
        const st = sh.session.state(e.branch);
        const participants = Object.values(st.participants)
          // On a server of workspaces a person taken out of the workspace is told nothing more
          // of a session they once joined.
          .filter(
            (pp) =>
              pp.actor.kind !== "human" ||
              !this.orgs.strict ||
              this.orgs.isMember(pp.actor.id, ref.orgId),
          )
          // A person who joined before the session went private and is not on its list hears
          // nothing more of it.
          .filter((pp) => pp.actor.kind !== "human" || this.privacy.reads(pp.actor.id, sessionId))
          .map((pp) => ({
            id: pp.actor.id,
            name: pp.actor.name,
            role: pp.role,
            isDriver: st.driver === pp.actor.id,
            kind: pp.actor.kind,
          }));
        // A turn that ends after the team denied one of its steps is told as stopped, not finished.
        const turn = e.kind === "agent.turn.ended" ? e.payload.turn : null;
        const denied =
          turn !== null &&
          Object.values(st.approvals).some((a) => a.status === "denied" && a.turn === turn);
        this.notifier.onSessionEvent(projectId, sessionId, e, participants, st.policy, {
          title: st.title,
          ownerId: st.ownerId,
          projectName: host.state().name || ref.name,
          titleOf: (id) =>
            this.privacy.isPrivate(id) ? null : (host.state().sessions[id]?.title ?? null),
          denied,
        });
        if (e.kind === "agent.model.completed" && e.payload.usage)
          this.usageDays.record(st.ownerId ?? "unknown", e.payload.usage);
        // A refused outbound call is kept for the workspace's admins (Settings, Network).
        if (e.kind === "egress.refused")
          this.network.noteRefused(
            ref.orgId,
            {
              projectId,
              sessionId,
              sessionTitle: this.privacy.isPrivate(sessionId)
                ? PRIVATE_TITLE
                : st.title || sessionId,
              who: st.ownerId,
              whoName: st.ownerId
                ? (this.orgs.user(st.ownerId)?.name ?? this.names.get(st.ownerId) ?? null)
                : null,
            },
            e.payload,
          );
        if (e.kind === "participant.joined" && e.payload.actor.kind === "human")
          this.names.set(e.payload.actor.id, e.payload.actor.name);
        this.answerMentions(sessionId, e);
        this.matchSavedSearches(projectId, sessionId, st.title || sessionId, e);
        this.notifier.settle(settledTags(st, e));
        // The desk's follow-ups: a thing that starts to wait is clocked from now, and a
        // reminder of a thing that was decided goes read with it.
        if (e.branch === MAIN_BRANCH) {
          if (
            e.kind === "approval.requested" ||
            e.kind === "plan.proposed" ||
            e.kind === "agent.turn.ended"
          )
            this.desk.noteWaiting(ref.orgId);
          this.notifier.settle(
            settledTags(st, e).flatMap((tag) => {
              const [kind, id = ""] = tag.split(":");
              // The desk clocks an approval by its call (desk.ts `waiting`), a plan by its id.
              const key =
                kind === "approval" ? st.approvals[id]?.call.id : kind === "plan" ? id : null;
              return key
                ? [
                    `followup:${kind}:${sessionId}:${key}`,
                    `followup:${kind}:${sessionId}:${key}:lead`,
                  ]
                : [];
            }),
          );
        }
        // Team skills: a correction that ended well is drafted once the session rests. A
        // private session teaches the team nothing: what is in it stays in it.
        if (!this.privacy.isPrivate(sessionId))
          this.skillWatcher.onSessionEvent(
            { orgId: ref.orgId, projectId, sessionId, session: sh.session },
            e,
          );
        // Benchmarks: a workflow that recurs is noticed when a session of it comes to rest.
        if (!this.privacy.isPrivate(sessionId)) this.benchmarkWatcher.onSessionEvent(ref.orgId, e);
      });
    });
    return p;
  }

  // ---- groups and chats ------------------------------------------------------------------

  /** The organisation's chat host, persisted at store/chat/<org>.json. */
  chat(orgId: string): ChatHost {
    let c = this.chats.get(orgId);
    if (c) return c;
    if (!this.orgs.orgs.orgs.some((o) => o.id === orgId))
      throw new KernelError("not_found", `unknown organisation ${orgId}`);
    const base = {
      root: this.opts.root,
      store: this.store,
      orgId,
      directory: this.chatDirectory(orgId),
    };
    c = new ChatHost(this.opts.log ? { ...base, log: this.opts.log } : base);
    c.chat.councilMembersMax = this.orgs.limits.councilMembers;
    this.chats.set(orgId, c);
    const host = c;
    host.chat.onEvent((e) => this.onChatEvent(host, e));
    // A message, a read mark, a group or a council changes somebody's unread chat.
    host.chat.onEvent((e) => {
      // A read mark is its reader's alone; anything else of a group is its members' (and a
      // member just taken out, who no longer has it); what names no group is everyone's.
      if (e.kind === "group.read") return this.you.touch(e.actor, "chat");
      const payload = e.payload as { groupId?: string; member?: { userId?: string } };
      const group = payload.groupId ? host.state().groups[payload.groupId] : undefined;
      if (!group) return this.you.touchOrg(orgId, "chat");
      for (const m of group.members) if (m.kind === "human") this.you.touch(m.userId, "chat");
      if (payload.member?.userId) this.you.touch(payload.member.userId, "chat");
    });
    host.chat.onEvent((e) => {
      this.metrics.event("chat");
      this.governance.onChatEvent(orgId, e);
    });
    // The council host (docs/19_council.md) runs what the chat log convenes, now and after a restart.
    const council = new CouncilHost({
      orgId,
      chat: host.chat,
      projectFor: (group) => this.projectForGroup(orgId, group),
      profile: (profileId) => this.orgs.agentProfile(profileId, orgId),
      // A member's tokens are its owner's; a shared team agent's, the convener's.
      modelFor: (profile, member, convener) =>
        this.memberModel(orgId, profile, () => ({
          purpose: "council",
          who: member.userId ?? convener ?? null,
        })),
      personName: (userId) => this.orgs.user(userId)?.name ?? this.names.get(userId) ?? userId,
      onUsage: (userId, usage) => this.usageDays.record(userId, usage),
      log: this.opts.log,
    });
    this.councils.set(orgId, council);
    council.resume();
    return c;
  }

  /** The council host for an organisation (created with its chat host). */
  council(orgId: string): CouncilHost {
    this.chat(orgId);
    const c = this.councils.get(orgId);
    if (!c) throw new KernelError("not_found", `unknown organisation ${orgId}`);
    return c;
  }

  /**
   * The project a group's councils run their sessions in: the group's project, else the
   * first project of the group's team, else the org's first project.
   */
  private projectForGroup(orgId: string, group: Group): ProjectHost | null {
    const org = this.orgs.orgs.orgs.find((o) => o.id === orgId);
    if (!org) return null;
    const own = org.teams.flatMap((t) => t.projects);
    const team = group.scope.teamId ? org.teams.find((t) => t.id === group.scope.teamId) : null;
    // A scope naming a project of another organisation (a group in an older log) is not
    // followed: a council never opens a project outside its own organisation.
    const scoped = own.find((p) => p.id === group.scope.projectId)?.id;
    const projectId = scoped ?? team?.projects[0]?.id ?? own[0]?.id;
    return projectId ? this.project(projectId) : null;
  }

  /**
   * Whether a group's scope names a team and a project of this organisation (and the project
   * is in the team, when both are named). An empty scope is the organisation itself.
   */
  private scopeInOrg(orgId: string, scope: ChatScope): boolean {
    const org = this.orgs.orgs.orgs.find((o) => o.id === orgId);
    if (!org) return false;
    const team = scope.teamId ? org.teams.find((t) => t.id === scope.teamId) : null;
    if (scope.teamId && !team) return false;
    if (!scope.projectId) return true;
    const within = team ? [team] : org.teams;
    return within.some((t) => t.projects.some((p) => p.id === scope.projectId));
  }

  /** On the hosted service a person keeps a few councils open at once, not any number. */
  /** An admin's act, as a row of a workspace's audit trail (governance.ts `recordAdmin`). */
  private readonly auditAct = (orgId: string, by: string | null, act: string, note: string) => {
    this.governance.recordAdmin(orgId, by, act, note);
  };

  /** The metrics in the Prometheus text format (metrics.ts), with this moment's gauges. */
  private answerMetrics(res: ServerResponse): void {
    // The mirror counts what it was given and what the database has: the difference waits.
    const q = this.store as unknown as { enqueued?: unknown; settled?: unknown };
    const waiting =
      typeof q.enqueued === "number" && typeof q.settled === "number"
        ? Math.max(0, q.enqueued - q.settled)
        : 0;
    let hosted = 0;
    for (const p of this.projects.values()) hosted += p.hosts.size;
    const body = this.metrics.render({
      openSockets: this.connections.size,
      hostedSessions: hosted,
      openProjects: this.projects.size,
      storeWaiting: waiting,
      databaseAway: this.store.away?.() ?? false,
    });
    res.writeHead(200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  }

  /**
   * Whether a person may start a session in a project. Once a team has members, someone of
   * the workspace outside it reads its projects; the refusal says who can change that.
   */
  private admitNewSession(userId: string | null, projectId: string): void {
    const ref = this.orgs.project(projectId);
    if (!ref || !userId || this.orgs.contributes(userId, ref)) return;
    throw new KernelError(
      "invalid",
      `You read ${ref.name}: it is the ${ref.teamName} team's. A lead of ${ref.teamName} or an admin of the workspace can add you to the team; then you can start sessions here.`,
    );
  }

  private admitCouncil(host: ChatHost, userId: string, members = 0): void {
    const most = this.orgs.limits.councilMembers;
    if (members > most)
      throw new KernelError(
        "invalid",
        `A council holds at most ${most} member models and this one names ${members}. Take ${members - most === 1 ? "one" : members - most} out and convene again.`,
      );
    if (!this.orgs.strict) return;
    const open = Object.values(host.state().councils).filter(
      (c) => c.by === userId && c.status !== "concluded",
    ).length;
    if (open >= MAX_OPEN_COUNCILS_PER_PERSON)
      throw new KernelError(
        "invalid",
        `You have ${open} councils open. End one before you convene another.`,
      );
  }

  /**
   * The model a member profile speaks through in a workspace's council: the workspace's own
   * key when it connected one; else what the server offers (models.ts), the server's model
   * being the offline fallback.
   */
  private memberModel(orgId: string, profile: AgentProfile | null, use: () => ModelUse): Model {
    if (!profile) return this.models.sessionModel(orgId, undefined, use);
    if (this.opts.modelFor && !this.models.keyed(orgId))
      return meteredModel(this.opts.modelFor(profile), orgId, this.models.meter, use);
    return this.models.modelFor(profile, orgId, use);
  }

  /** A profile as a workspace's people read it: on its own keys, the model id it resolves to there. */
  private agentRowIn(orgId: string, profile: AgentProfile) {
    const row = agentRow(profile);
    return this.models.keyed(orgId)
      ? { ...row, modelName: this.models.runsOn(orgId, profile).model }
      : row;
  }

  /** Who is in the organisation, which sessions it runs and who leads, as the chat needs them. */
  private chatDirectory(orgId: string): ChatDirectory {
    const org = () => this.orgs.orgs.orgs.find((o) => o.id === orgId);
    const projectIds = () => org()?.teams.flatMap((t) => t.projects.map((p) => p.id)) ?? [];
    const teamIds = () => org()?.teams.map((t) => t.id) ?? [];
    const inOrg = (userId: string) => {
      const u = this.orgs.user(userId);
      // Phase-0 identity: a person users.json does not know is in, as they are for projects
      // and sessions (first in owns); a known person is in only where their memberships say.
      // On a server of workspaces nobody is in a workspace on trust.
      if (!u) return !this.orgs.strict;
      return (
        u.orgs.some((o) => o.orgId === orgId) ||
        u.teams.some((t) => teamIds().includes(t.teamId)) ||
        u.projects.some((p) => projectIds().includes(p.projectId))
      );
    };
    return {
      person: (userId) => {
        if (!inOrg(userId)) return null;
        const u = this.orgs.user(userId);
        return { id: userId, name: u?.name ?? this.names.get(userId) ?? userId };
      },
      agent: (projectId, sessionId) => {
        if (!projectIds().includes(projectId)) return null;
        const ph = this.projects.get(projectId) ?? this.project(projectId);
        const ss = ph.state().sessions[sessionId];
        if (ss) return { projectId, sessionId, title: ss.title, ownerId: ss.ownerId };
        const sh = ph.hosts.get(sessionId);
        if (!sh) return null;
        const st = sh.session.state();
        return { projectId, sessionId, title: st.title, ownerId: st.ownerId };
      },
      isLead: (userId, scope) => this.isLead(userId, orgId, scope),
      scope: (scope) => this.scopeInOrg(orgId, scope),
      inScope: (userId, scope) => {
        if (!inOrg(userId) || !this.scopeInOrg(orgId, scope)) return false;
        const u = this.orgs.user(userId);
        // A person on trust is in every team and project of the organisation, as for sessions.
        if (!u || (!scope.teamId && !scope.projectId)) return true;
        if (u.orgs.some((o) => o.orgId === orgId && o.role === "admin")) return true;
        if (scope.projectId) {
          const ref = this.orgs.project(scope.projectId);
          return ref ? deriveProjectRole(u, ref) !== null : false;
        }
        const team = org()?.teams.find((t) => t.id === scope.teamId);
        return (
          u.teams.some((t) => t.teamId === scope.teamId) ||
          u.orgs.some((o) => o.orgId === orgId) ||
          Boolean(team?.projects.some((p) => u.projects.some((m) => m.projectId === p.id)))
        );
      },
      // Phase-0 identity (no users.json, no agents.json) takes member models on trust.
      ...(this.orgs.strict || this.orgs.users.size > 0 || this.orgs.agents.agents.length > 0
        ? {
            profile: (profileId: string) => {
              const p = this.orgs.agentProfile(profileId, orgId);
              if (!p || !this.orgs.agentInOrg(p, orgId)) return null;
              return { id: p.id, name: p.name, ownerId: p.ownerId };
            },
          }
        : {}),
    };
  }

  /** A lead or admin for the scope: an org admin, a team lead or manager, a project lead or admin. */
  private isLead(userId: string, orgId: string, scope: ChatScope): boolean {
    const u = this.orgs.user(userId);
    if (!u) return false;
    if (u.orgs.some((o) => o.orgId === orgId && o.role === "admin")) return true;
    // A scope outside the organisation gives nobody authority here.
    if (!this.scopeInOrg(orgId, scope)) return false;
    if (scope.projectId) {
      const ref = this.orgs.project(scope.projectId);
      const role = ref ? deriveProjectRole(u, ref) : null;
      if (role === "lead" || role === "admin") return true;
      // On a server of workspaces authority is the role identity gives now, never a rank the
      // project's ledger remembers from before.
      if (
        !this.orgs.strict &&
        (this.projects.get(scope.projectId)?.project.rankOf(userId) ?? 0) >= PROJECT_RANK.lead
      )
        return true;
    }
    if (scope.teamId && u.teams.some((t) => t.teamId === scope.teamId && t.role !== "member"))
      return true;
    return false;
  }

  /**
   * A message that mentions an agent member becomes a steer in that agent's session, in the
   * scope "chat", authored by the person who wrote it (joined as a contributor first when the
   * identity rules allow); a mention of a person lands in their inbox.
   */
  /** Something said in a session: a steer, a note to the team, or the agent's words. */
  private matchSavedSearches(
    projectId: string,
    sessionId: string,
    title: string,
    e: SessionEvent,
  ): void {
    const text =
      e.kind === "directive.submitted"
        ? e.payload.input.text
        : e.kind === "note.posted"
          ? e.payload.text
          : e.kind === "agent.model.completed"
            ? e.payload.text
            : null;
    if (!text?.trim()) return;
    const ref = this.orgs.project(projectId);
    const st = this.projects.get(projectId)?.hosts.get(sessionId)?.session.state();
    this.notifySavedSearches(text, {
      author: e.actor,
      authorName: st?.participants[e.actor]?.actor.name ?? this.names.get(e.actor) ?? e.actor,
      place: title,
      orgId: ref?.orgId ?? "default",
      link: `henosis://p/${projectId}/s/${sessionId}`,
      ref: e.id,
      sessionId,
    });
  }

  /** The "Keep this search" path: a kept query that a new text matches lands in that inbox. */
  private notifySavedSearches(
    text: string,
    meta: {
      author: string;
      authorName: string;
      place: string;
      orgId: string;
      link: string;
      ref: string;
      /** A group's message: only the group's own people are told. */
      group?: Group;
      /** A session's message: a private session is heard by the people on its list. */
      sessionId?: string;
    },
  ): void {
    // A kept search hears only what its keeper may read at this moment: on a server of
    // workspaces, text said in a workspace they are in now; in a group, only as its member.
    const hears = (userId: string): boolean => {
      if (this.orgs.strict && !this.orgs.isMember(userId, meta.orgId)) return false;
      if (meta.sessionId && !this.privacy.reads(userId, meta.sessionId)) return false;
      return meta.group ? isGroupMember(meta.group, userId) : true;
    };
    for (const s of this.searches.matching(text, meta, hears))
      this.notifier.notify(s.userId, {
        kind: "search",
        who: meta.authorName,
        verb: "said",
        what: `something that matches “${s.name}”.`,
        body: `${meta.place} · ${text.replace(/\s+/g, " ").trim().slice(0, 140)}`,
        link: meta.link,
        route: `#/search?q=${encodeURIComponent(s.q)}`,
        tag: `search:${s.id}:${meta.ref}`,
        ref: s.id,
      });
  }

  private onChatEvent(host: ChatHost, e: ChatEvent): void {
    if (e.kind !== "message.posted") return;
    const group = host.state().groups[e.payload.groupId];
    if (!group) return;
    const author = e.actor;
    const me = group.members.find((m) => m.kind === "human" && m.userId === author);
    const authorName = (me ? memberName(me) : null) ?? this.names.get(author) ?? author;
    this.notifySavedSearches(e.payload.text, {
      author,
      authorName,
      place: `#${group.name}`,
      orgId: host.orgId,
      link: `henosis://c/${host.orgId}/${group.id}`,
      ref: e.payload.messageId,
      group,
    });
    // The desk is in no group and answers in every one (docs/25_desk_and_followups.md).
    if (DESK_MENTION.test(e.payload.text) && me) this.askDeskInChat(host, group, e, authorName);
    for (const mention of e.payload.mentions) {
      const member = memberOfMention(group, mention);
      if (!member) continue;
      if (member.kind === "human") {
        if (member.userId === author) continue;
        this.notifier.notify(member.userId, {
          kind: "mention",
          who: authorName,
          verb: "mentioned you in",
          what: `#${group.name}`,
          body: e.payload.text.slice(0, 160),
          link: `henosis://c/${host.orgId}/${group.id}`,
          tag: `mention:${e.payload.messageId}`,
          ref: e.payload.messageId,
        });
        continue;
      }
      try {
        // A private session's agent hears only the people on its list.
        if (!this.privacy.reads(author, member.sessionId)) {
          this.opts.log?.(
            `chat: ${author} is not on ${member.sessionId}'s list; mention not relayed`,
          );
          continue;
        }
        const ph = this.project(member.projectId);
        const sh = ph.hosts.get(member.sessionId) ?? ph.session(member.sessionId);
        const st = sh.session.state();
        const ref = this.orgs.project(member.projectId);
        const joined = !st.participants[author];
        if (joined) {
          // Decision 5: the rank is the identity rules' or contributor; a group role (creator,
          // host) never lifts a mention above what the session itself would grant.
          const derived = ref ? this.orgs.sessionRole(author, ref, st.ownerId) : null;
          if (derived === "observer") {
            this.opts.log?.(`chat: ${author} observes ${member.sessionId}; mention not relayed`);
            continue;
          }
          sh.session.join(
            MAIN_BRANCH,
            { id: author, kind: "human", name: authorName },
            derived ?? "contributor",
          );
        }
        const directive = sh.session.directive(MAIN_BRANCH, author, {
          text: `${authorName} in #${group.name}: ${e.payload.text}`,
          mode: "steer",
          scope: "chat",
        });
        if (joined) sh.session.leave(MAIN_BRANCH, author);
        const list = this.pendingReplies.get(member.sessionId) ?? [];
        list.push({
          orgId: host.orgId,
          groupId: group.id,
          messageId: e.payload.messageId,
          projectId: member.projectId,
          sessionId: member.sessionId,
          afterSeq: directive.seq,
        });
        this.pendingReplies.set(member.sessionId, list);
        // The list and the open group both show the agent answering until its words land.
        host.startAnswering({
          groupId: group.id,
          projectId: member.projectId,
          sessionId: member.sessionId,
          messageId: e.payload.messageId,
          askedBy: author,
          since: e.payload.at || Date.now(),
        });
        void sh.drive().catch((err: unknown) => {
          host.stopAnswering(group.id, member.sessionId);
          this.opts.log?.(
            `chat: ${member.sessionId} stopped before answering: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      } catch (err) {
        host.stopAnswering(group.id, member.sessionId);
        this.opts.log?.(
          `chat: could not reach ${member.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** The agent's next words after a mention (its model text, or the turn's summary) answer it in the group. */
  private answerMentions(sessionId: string, e: SessionEvent): void {
    const list = this.pendingReplies.get(sessionId);
    if (!list?.length || e.branch !== MAIN_BRANCH) return;
    let text: string | null = null;
    let turn = 0;
    if (e.kind === "agent.model.completed" && e.payload.text.trim()) {
      text = e.payload.text;
      turn = e.payload.turn;
    } else if (e.kind === "agent.turn.ended") {
      text = e.payload.summary.replace(/^(DONE|continuing):?\s*/i, "").trim() || e.payload.reason;
      turn = e.payload.turn;
    }
    if (text === null) return;
    const rest: PendingReply[] = [];
    for (const p of list) {
      if (e.seq <= p.afterSeq) {
        rest.push(p);
        continue;
      }
      try {
        this.chat(p.orgId).chat.agentReply(
          p.projectId,
          p.sessionId,
          p.groupId,
          p.messageId,
          text,
          turn,
        );
      } catch (err) {
        // The agent left the group before answering, or the words did not fold: nothing waits.
        this.chats.get(p.orgId)?.stopAnswering(p.groupId, p.sessionId);
        this.opts.log?.(
          `chat: reply from ${sessionId} dropped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (rest.length) this.pendingReplies.set(sessionId, rest);
    else this.pendingReplies.delete(sessionId);
  }

  /** People and live agents a group can be made of, for the web app's pickers. */
  /**
   * `GET /api/chat/:org/directory`: who and which agents a group can be made of, by page.
   *
   * Nothing here opens a project or reads a log. People are the workspace's members; agents
   * are the sessions each project's summary lists (the live ones and the latest few at rest,
   * summaries.ts), so a session that has been at rest for long is found on its project's page
   * and not offered here. `q` filters all three lists by name; each is answered a page at a
   * time with how many matched. `ids` and `sessions` name people and agents the page must be
   * able to name whatever page they are on (the members of the groups on screen), and the
   * person who asks is always among the people.
   */
  private chatDirectoryListing(
    orgId: string,
    viewer: string | null = null,
    query?: URLSearchParams,
  ) {
    const org = this.orgs.orgs.orgs.find((o) => o.id === orgId);
    if (!org) throw new KernelError("not_found", `unknown organisation ${orgId}`);
    const dir = this.chatDirectory(orgId);
    const q = (query?.get("q") ?? "").trim().toLowerCase();
    const num = (key: string, fallback: number, max: number): number => {
      const raw = query?.get(key) ?? null;
      const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
      return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
    };
    const limit = Math.max(1, num("limit", DIRECTORY_PAGE, DIRECTORY_PAGE_MAX));
    const listOf = (key: string): string[] =>
      (query?.get(key) ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, DIRECTORY_PAGE_MAX);
    const people = new Map<string, { id: string; name: string }>();
    if (this.orgs.strict) {
      for (const m of this.orgs.members(orgId)) people.set(m.id, { id: m.id, name: m.name });
    } else {
      for (const u of this.orgs.users.values()) {
        const p = dir.person(u.id);
        if (p) people.set(p.id, p);
      }
      for (const [id] of this.names) {
        const p = dir.person(id);
        if (p && !people.has(id)) people.set(id, p);
      }
    }
    type AgentListing = {
      projectId: string;
      projectName: string;
      sessionId: string;
      title: string;
      ownerId: string;
      live: string | null;
      /** What it is on: the goal, else the last summary; for the pickers' "what it is on" line. */
      doing: string | null;
      /** Tokens spent so far, for the pickers' spend figure. */
      tokens: number;
      crew: string | null;
    };
    const agents: AgentListing[] = [];
    for (const t of org.teams)
      for (const pr of t.projects) {
        // A project that is open knows the people its ledger names; none is opened for this.
        const open = this.projects.get(pr.id);
        if (open && !this.orgs.strict)
          for (const m of Object.values(open.state().members)) {
            const p = dir.person(m.userId);
            if (p && !people.has(p.id)) people.set(p.id, { id: p.id, name: m.name });
          }
        for (const line of this.summaryOf(pr.id)?.recent ?? []) {
          if (!line.open) continue;
          // A private session's agent is offered to the people on its list only.
          if (!this.privacy.reads(viewer, line.sessionId)) continue;
          agents.push({
            projectId: pr.id,
            projectName: pr.name,
            sessionId: line.sessionId,
            title: line.title,
            ownerId: line.ownerId,
            // A session at rest is idle; one that is live says what it is doing.
            live: line.phase === "rested" ? (line.status ?? "idle") : line.status,
            doing: doingLine(line.doing ?? null),
            tokens: line.tokens ?? 0,
            crew: line.crew,
          });
        }
      }
    // The council (docs/19_council.md): the member models a group can convene, each person's
    // agent and the org's shared ones, as the convene sheet lists them. The teams a person is
    // in and the teams a model's owner manages let the sheet default the chair to the
    // convener's manager's agent. A person users.json knows is in the teams their row names
    // and the teams whose projects it names; one it does not know is in every team of the
    // org, on trust, as `chatDirectory` has them in the org.
    const teamIds = org.teams.map((t) => t.id);
    const teamsOf = (userId: string): string[] => {
      const u = this.orgs.user(userId);
      if (!u) return teamIds;
      return org.teams
        .filter(
          (t) =>
            u.teams.some((m) => m.teamId === t.id) ||
            t.projects.some((pr) => u.projects.some((m) => m.projectId === pr.id)),
        )
        .map((t) => t.id);
    };
    const managesOf = (userId: string | null): string[] =>
      (userId ? (this.orgs.user(userId)?.teams ?? []) : [])
        .filter((m) => m.role === "manager" && teamIds.includes(m.teamId))
        .map((m) => m.teamId);
    const personRow = (p: { id: string; name: string }) => ({
      ...p,
      teams: teamsOf(p.id),
      // Each person with the member model they bring to a council and the model id it runs on.
      agent: this.agentRowIn(orgId, this.orgs.personalAgent(p.id, p.name)),
    });
    const has = (...fields: (string | null | undefined)[]) =>
      !q || fields.some((f) => f?.toLowerCase().includes(q));
    const page = <T>(rows: T[], key: string) => {
      const offset = num(key, 0, Number.MAX_SAFE_INTEGER);
      return {
        rows: rows.slice(offset, offset + limit),
        total: rows.length,
        next: offset + limit < rows.length ? offset + limit : null,
      };
    };
    const everyone = [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
    const somePeople = page(
      everyone.filter((p) => has(p.name, p.id)),
      "peopleOffset",
    );
    const nameOf = (id: string) => people.get(id)?.name ?? null;
    const someAgents = page(
      agents
        .filter((a) => has(a.title, a.projectName, nameOf(a.ownerId)))
        // The ones at work first, then by name: what a person is most likely to add.
        .sort(
          (a, b) =>
            Number(b.live === "running") - Number(a.live === "running") ||
            a.title.localeCompare(b.title),
        ),
      "agentsOffset",
    );
    const profiles = this.orgs.agentProfiles(orgId);
    const someModels = page(
      profiles.filter((p) => has(p.name, p.model, nameOf(p.ownerId ?? ""))),
      "modelsOffset",
    );
    const modelRow = (p: (typeof profiles)[number]) => ({
      profileId: p.id,
      name: p.name,
      ownerId: p.ownerId,
      provider: p.provider,
      model: p.model,
      // What it runs on in this workspace right now: the provider's name and the model id.
      runs: this.models.runsOn(orgId, p),
      manages: managesOf(p.ownerId),
    });
    // The convene sheet opens with the viewer's own model picked and their manager's agent in
    // the chair. Both are named here whatever page of the models they are on, so the sheet
    // never needs the whole list to find them.
    const mine = viewer ? profiles.find((p) => p.ownerId === viewer) : undefined;
    const viewerTeams = viewer ? teamsOf(viewer) : [];
    const manager = viewer
      ? profiles.find(
          (p) =>
            p.ownerId !== null &&
            p.ownerId !== viewer &&
            managesOf(p.ownerId).some((t) => viewerTeams.includes(t)),
        )
      : undefined;
    const chair = manager ?? mine ?? profiles[0];
    // The people the page must be able to name, wherever in the list they are.
    const asked = new Set([...listOf("ids"), ...(viewer ? [viewer] : [])]);
    const shown = new Set(somePeople.rows.map((p) => p.id));
    const named = [...asked].flatMap((id) => {
      const p = people.get(id);
      return p && !shown.has(id) ? [personRow(p)] : [];
    });
    const wanted = new Set(listOf("sessions"));
    const listed = new Set(someAgents.rows.map((a) => a.sessionId));
    const live = wanted.size
      ? agents.filter((a) => wanted.has(a.sessionId) && !listed.has(a.sessionId))
      : [];
    return {
      people: somePeople.rows.map(personRow),
      peopleTotal: somePeople.total,
      peopleNext: somePeople.next,
      // In the workspace whatever the filter says: what the picker's "of N" counts.
      peopleInAll: everyone.length,
      named,
      agents: someAgents.rows,
      agentsTotal: someAgents.total,
      agentsNext: someAgents.next,
      agentsInAll: agents.length,
      live,
      models: someModels.rows.map(modelRow),
      modelsTotal: someModels.total,
      modelsNext: someModels.next,
      modelsInAll: profiles.length,
      convene: { mine: mine ? modelRow(mine) : null, chair: chair ? modelRow(chair) : null },
    };
  }

  /**
   * Hook point (e2e-expansion): a user whose users.json membership makes them a lead or admin
   * of a project is recorded in that project's ledger with the same role the first time they
   * join one of its sessions or subscribe to it, so the project directives and fleet
   * resolutions the web client offers them are accepted. Unknown users keep the member role
   * they get when they join a session. On a one-org server a ledger role is never lowered
   * here; on a server of workspaces the ledger follows the workspace role both ways, so an
   * admin made a member stops leading the moment they are.
   */
  private ensureLedgerRole(projectHost: ProjectHost, userId: string | null): void {
    const user = this.orgs.user(userId);
    const ref = this.orgs.project(projectHost.projectId);
    if (!user || !ref) return;
    const role = deriveProjectRole(user, ref);
    const current = projectHost.state().members[user.id];
    if (this.orgs.strict) {
      // A person no longer placed here keeps no rank above a member's.
      const now = role ?? "member";
      if (current ? current.role === now : now === "member") return;
      projectHost.project.join(user.id, user.name, now);
      return;
    }
    if (!role || role === "member") return;
    if (current && PROJECT_RANK[current.role] >= PROJECT_RANK[role]) return;
    projectHost.project.join(user.id, user.name, role);
  }

  /** The workspace role of a person changed: every open project of the workspace follows. */
  private syncLedgerRoles(orgId: string, userId: string): void {
    for (const p of this.projects.values())
      if (this.orgs.project(p.projectId)?.orgId === orgId) this.ensureLedgerRole(p, userId);
  }

  /**
   * A person was taken out of a workspace, or left it: every socket of theirs lets go of it,
   * they leave its groups, and what their inbox and their kept searches held of it goes. Their
   * rank in its projects falls to a member's, and their sessions keep their history.
   */
  private evict(orgId: string, userId: string): void {
    for (const c of this.connections) if (c.userId() === userId) c.dropOrg(orgId, NO_LONGER_IN);
    // Their own connectors go with them, and nothing stays shared with them.
    this.connectors.forgetPerson(orgId, userId);
    const chat = this.chats.get(orgId)?.chat;
    if (chat)
      for (const g of Object.values(chat.state().groups)) {
        if (!isGroupMember(g, userId)) continue;
        try {
          chat.removeMember(userId, g.id, { kind: "human", userId });
        } catch (err) {
          this.opts.log?.(
            `chat: ${userId} not removed from ${g.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    const projectIds = new Set(
      this.orgs.orgs.orgs
        .find((o) => o.id === orgId)
        ?.teams.flatMap((t) => t.projects.map((p) => p.id)) ?? [],
    );
    this.notifier.drop(userId, (n) => {
      const c = n.link.match(/^henosis:\/\/c\/([^/?#]+)/);
      if (c) return c[1] === orgId;
      const p = n.link.match(/^henosis:\/\/p\/([^/?#]+)/);
      return Boolean(p && projectIds.has(p[1] as string));
    });
    this.searches.forget(userId, orgId, this.orgs.orgsFor(userId).length === 0);
    for (const p of this.projects.values()) {
      if (!projectIds.has(p.projectId)) continue;
      const m = p.state().members[userId];
      if (m && m.role !== "member") p.project.join(userId, m.name, "member");
      if (m?.present) p.project.leave(userId);
    }
  }

  /**
   * The company's directory took a person out (scim.ts): everything `evict` does, and at once
   * their sockets close. On a one-organisation server their sign-in sessions end as well; on a
   * server of workspaces they are still a person of their other workspaces.
   */
  private castOut(orgId: string, userId: string): void {
    this.evict(orgId, userId);
    if (!this.orgs.strict) this.accounts?.signOutEverywhere(userId);
    for (const c of this.connections) if (c.userId() === userId) c.end();
  }

  /**
   * What a person who may no longer sign in here is told (the web client stops re-dialling on
   * it): the directory deactivated them, or the provider ended this sign-in. The second is
   * asked again here because a token is verified before the documents are read again: a
   * logout another process of a shared store took in is honoured by the request that reads it.
   */
  private refusedByDirectory(who: Principal | null): AuthError | null {
    if (!who?.verified) return null;
    if (this.directory.blocked(who.userId))
      return new AuthError("your organisation's directory deactivated this account");
    const details = this.revocations ? this.auth.detailsOf(who) : null;
    if (details && this.revocations?.refuses(details))
      return new AuthError(`your sign-in was ended by ${this.auth.providerName}; sign in again`);
    return null;
  }

  /**
   * A skill was drafted from a session: it is raised once to the project's leads (the ledger's
   * leads and admins, and the workspace's admins) in the inbox. It opens the session, where the
   * card with Keep, Edit and Dismiss is; a lead already looking at that session is not told twice.
   */
  private raiseSkill(w: WatchedSession, skill: Skill): void {
    const host = this.projects.get(w.projectId);
    const leads = new Set<string>();
    for (const m of Object.values(host?.state().members ?? {}))
      if (m.role !== "member") leads.add(m.userId);
    for (const p of this.orgs.members(w.orgId)) if (p.role === "admin") leads.add(p.id);
    const kept = skill.status === "active";
    const title = host?.state().sessions[w.sessionId]?.title || w.sessionId;
    const projectName = host?.state().name || this.orgs.project(w.projectId)?.name || w.projectId;
    for (const userId of leads) {
      if (this.orgs.strict && !this.orgs.isMember(userId, w.orgId)) continue;
      this.notifier.notify(userId, {
        kind: "skill",
        who: title,
        verb: kept ? "taught the team a skill:" : "has a skill to keep:",
        what: `${skill.name}.`,
        code: skill.name,
        body: kept
          ? `${projectName} · kept automatically; retire it if it is wrong`
          : `${projectName} · keep it, edit it or dismiss it`,
        link: `henosis://p/${w.projectId}/s/${w.sessionId}`,
        tag: `skill:${skill.id}`,
        ref: skill.id,
      });
    }
  }

  // ---- benchmarks (docs/27_benchmarks.md) ---------------------------------------------------

  /** A workspace's sessions that are open to the workspace, for the benchmark watcher: never a private one. */
  private benchmarkSessions(orgId: string) {
    const ids = new Set<string>();
    for (const t of this.orgs.orgs.orgs.find((o) => o.id === orgId)?.teams ?? [])
      for (const p of t.projects) ids.add(p.id);
    for (const id of this.projects.keys()) if (this.orgs.project(id)?.orgId === orgId) ids.add(id);
    const out = [];
    for (const projectId of ids) {
      let host: ProjectHost;
      try {
        host = this.project(projectId);
      } catch {
        continue;
      }
      const view = this.connectors.viewFor(orgId, null);
      for (const sessionId of host.sessionIds()) {
        if (this.privacy.isPrivate(sessionId)) continue;
        const sh = host.hosts.peek(sessionId);
        if (sh) {
          out.push({
            projectId,
            sessionId,
            session: sh.session,
            // The log as nobody in particular may read it: nothing of a personal connector.
            events: sh.eventsFor(MAIN_BRANCH, null),
          });
          continue;
        }
        // A session at rest is not hosted: it is read from the store only if the watcher asks
        // for it, which it does once per session (benchmarkRun.ts `candidateFor`).
        let loaded: Session | null | undefined;
        const load = (): Session => {
          if (loaded === undefined) loaded = host.reader(sessionId);
          if (!loaded) throw new KernelError("not_found", `unknown session ${sessionId}`);
          return loaded;
        };
        out.push({
          projectId,
          sessionId,
          // Its log does not change while it is not hosted: one head for as long as that lasts.
          head: `stored:${sessionId}:${host.closings(sessionId)}`,
          get session() {
            return load();
          },
          get events() {
            return view(load().events(MAIN_BRANCH));
          },
        });
      }
    }
    return out;
  }

  /**
   * The model a benchmark run is on: the workspace's default, or a provider the workspace has
   * connected (with a model id of its own, or the provider's default). A provider it has not
   * connected is refused: a run never falls back to a key that is not the workspace's.
   */
  private benchmarkModel(orgId: string, provider: string | null, model: string): Model {
    if (!provider) return this.models.sessionModel(orgId);
    const usable = this.models.usable(orgId).find((p) => p === provider);
    if (!usable)
      throw new BenchmarkError(
        "conflict",
        "This workspace has not connected that provider. Connect it in Settings, or pick another model.",
      );
    if (model && !MODEL_ID_PATTERN.test(model))
      throw new BenchmarkError("invalid", "That is not a model id.");
    return this.models.modelFor(
      { id: "benchmark", provider: agentProviderOf(usable), model },
      orgId,
    );
  }

  /**
   * A benchmark was made from recurring work: it is raised once to the leads of the projects
   * its sessions were in and to the workspace's admins. It is kept unless one of them
   * dismisses it; the notice opens it.
   */
  private raiseBenchmark(orgId: string, benchmark: Benchmark): void {
    const leads = new Set<string>();
    for (const projectId of new Set(benchmark.cases.map((c) => c.source.projectId))) {
      for (const m of Object.values(this.projects.get(projectId)?.state().members ?? {}))
        if (m.role !== "member") leads.add(m.userId);
      for (const id of this.leadsOf(orgId, projectId)) leads.add(id);
    }
    for (const p of this.orgs.members(orgId)) if (p.role === "admin") leads.add(p.id);
    // A one-org server with no users.json takes everyone on trust: the people whose sessions
    // these were are told.
    if (leads.size === 0 && !this.orgs.strict && this.orgs.users.size === 0)
      for (const c of benchmark.cases) if (c.source.ownerId) leads.add(c.source.ownerId);
    const n = benchmark.cases.length;
    for (const userId of leads) {
      if (NOT_A_PERSON.test(userId)) continue;
      if (this.orgs.strict && !this.orgs.isMember(userId, orgId)) continue;
      this.notifier.notify(userId, {
        kind: "benchmark",
        who: "A benchmark",
        verb: `from ${n} sessions:`,
        what: benchmark.name,
        body: "Made from work the team approved · kept unless you dismiss it",
        link: "henosis://inbox",
        route: `#/benchmarks/${encodeURIComponent(orgId)}/${encodeURIComponent(benchmark.id)}`,
        tag: `benchmark:${benchmark.id}`,
        ref: benchmark.id,
      });
    }
  }

  /** The usage report with the benchmark runs of the workspace it reads counted in. */
  private withBenchmarkRuns(report: UsageReport, q: UsageQuery): UsageReport {
    // On a one-org server a report that names no organisation reads the one there is.
    const orgIds = q.org ? [q.org] : this.orgs.strict ? [] : this.benchmarks.orgIds();
    let out = report;
    for (const orgId of orgIds)
      out = withBenchmarkUsage(out, this.benchmarks.runs(orgId), q, orgId, {
        benchmark: (id) => this.benchmarks.get(orgId, id)?.name ?? "a benchmark",
        person: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
      });
    return out;
  }

  /** A session of a workspace, opened, for the library's routes; null when the workspace has none of that id. */
  private sessionInOrg(orgId: string, sessionId: string) {
    const home = this.sessionHome(sessionId);
    const ref = home ? this.orgs.project(home) : null;
    if (!home || !ref || ref.orgId !== orgId) return null;
    try {
      const ph = this.project(home);
      const sh = ph.hosts.get(sessionId) ?? ph.session(sessionId);
      return { projectId: home, session: sh.session };
    } catch {
      return null;
    }
  }

  /** Pending debounced memory writes by org; cleared on `close()`. */
  private readonly memoryTimers = new Map<string, NodeJS.Timeout>();
  private closed = false;

  /** Flushes the memory logs through the store (one per org). */
  private readonly memoryWriters = new Map<string, LogWriter>();

  /** The organisation's memory store, persisted as the `memory` log of the org and curated on a timer. */
  memory(orgId: string): MemoryStore {
    let m = this.memories.get(orgId);
    if (m) return m;
    const existing = this.store.readLog("memory", orgId) as SerializedMemory | null;
    const writer = new LogWriter(this.store, "memory", orgId, existing);
    this.memoryWriters.set(orgId, writer);
    m = existing ? MemoryStore.fromSerialized(existing) : MemoryStore.create(orgId);
    const store = m;
    m.onEvent(() => {
      // Debounced persist; `close()` clears it and flushes the ledger itself, so nothing lands
      // after the store is closed.
      if (this.closed) return;
      writer.touch();
      if (this.memoryTimers.has(orgId)) return;
      this.memoryTimers.set(
        orgId,
        setTimeout(() => {
          this.memoryTimers.delete(orgId);
          writer.flush(store.ledger.serialize());
        }, 20),
      );
    });
    this.memories.set(orgId, m);
    return m;
  }

  /** Run the curator over every loaded org memory; returns the reports. */
  curate() {
    const out: Record<string, ReturnType<Curator["tick"]>> = {};
    for (const [org, m] of this.memories) out[org] = new Curator(m).tick();
    return out;
  }

  private freshAt = 0;
  private freshening: Promise<void> | null = null;

  /**
   * A database that several instances of the server share: read its documents again (who is
   * in which workspace, the sealed keys, the invitations) when they are older than a moment,
   * or at once when `force` (before a write, and where a stale answer would send a person who
   * just made or joined a workspace away). A store one process owns has nothing to refresh.
   */
  private freshen(force = false): Promise<void> {
    const refresh = this.store.refreshDocs?.bind(this.store);
    if (!refresh) return Promise.resolve();
    // A forced read happens at once a few times in a row and then a few times a second, so a
    // flood of writes is not a flood of reads of every document; past that it waits its turn
    // like any other read.
    const now = force && this.refreshes.take("documents");
    if (!now && Date.now() - this.freshAt < (this.opts.freshForMs ?? FRESH_FOR_MS))
      return Promise.resolve();
    if (this.freshening) return this.freshening;
    this.freshening = refresh()
      .then((changed) => {
        this.freshAt = Date.now();
        // Only the registry's documents that changed are read again: on a server of
        // workspaces that is the one workspace's, never everyone's.
        const registry = changed.filter(isRegistryDoc);
        if (registry.length > 0) this.orgs.reload(registry);
        if (changed.includes("keys")) this.vault.reload();
        if (changed.includes("keys") || changed.includes("secrets")) this.sealedMemo = null;
        if (changed.includes("skills")) this.skills.reload();
        if (changed.includes("benchmarks")) this.benchmarks.reload();
        if (changed.includes("privacy")) this.privacy.reload();
        if (changed.includes("desk")) this.desk.reload();
        this.reach.reload(changed);
        this.lifetime.reload(changed);
        if (changed.some((n) => n === "audit" || n.startsWith("audit-rows")))
          this.governance.reload();
        if (changed.some((n) => n === "accounts" || n === "account-sessions"))
          this.accounts?.reload();
        this.directory.reload(changed);
        if (changed.includes("oidc-revocations")) this.revocations?.reload();
        this.seen?.reload(changed);
      })
      .catch((err: unknown) => {
        this.opts.log?.(
          `store: refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        this.freshening = null;
      });
    return this.freshening;
  }

  /** The project a session lives in (open or stored), or null when no session has that id. */
  sessionHome(sessionId: string): string | null {
    for (const [id, p] of this.projects) if (p.hosts.has(sessionId)) return id;
    const log = this.store.readLog("session", sessionId) as SerializedLog | null;
    const created = log?.events.main?.[0];
    return created?.kind === "session.created" ? created.payload.projectId : null;
  }

  /** Find which project a stored session belongs to, defaulting to "default". */
  projectOfSession(sessionId: string): string {
    return this.sessionHome(sessionId) ?? "default";
  }

  /**
   * Whether a request must come from a signed-in person. Always on a server of workspaces;
   * and on a one-organisation server whenever it has a real way to sign in (oidc, Supabase,
   * built-in accounts). Only the dev mode, which has no sign-in, answers a request that names
   * nobody. `GET /api/auth`, the health route and the accounts' own sign-in routes stay open.
   */
  private get signInRequired(): boolean {
    return this.orgs.strict || this.auth.mode !== "dev";
  }

  /**
   * On a server of workspaces: refuse (as "not found") a project outside the person's
   * workspaces, and a session id that already lives in another project, since a session is
   * opened by its id and one workspace must never open another's.
   */
  private async admit(userId: string | null, projectId: string, sessionId?: string): Promise<void> {
    // Where people sign in, a socket nobody signed reads nothing: the same answer the http
    // routes give, in the words the web client stops re-dialling on.
    if (!userId && this.signInRequired) throw new AuthError("sign in first");
    if (!this.orgs.strict) return;
    const ref = this.orgs.project(projectId);
    if (!userId || !ref || !this.orgs.isMember(userId, ref.orgId))
      throw new KernelError("not_found", `unknown project ${projectId}`);
    if (sessionId) {
      // A session this process has never seen may still exist in the durable store (another
      // process made it): ask the store itself before the id is taken for a new session.
      if (!this.sessionHome(sessionId)) await this.store.adoptLog?.("session", sessionId);
      const home = this.sessionHome(sessionId);
      if (home && home !== projectId)
        throw new KernelError("invalid", "That session id is taken. Pick another.");
    }
  }

  /**
   * On a server of workspaces: which org a route reads, so a person outside it is told it
   * does not exist. Null for a route that is about the person alone; undefined when the thing
   * the route names is unknown.
   */
  private orgOfRoute(url: URL): string | null | undefined {
    const path = url.pathname;
    const part = (re: RegExp) => {
      const m = path.match(re);
      return m ? decodeURIComponent(m[1] as string) : null;
    };
    const team = part(/^\/api\/teams\/([^/]+)\/(?:theme|board)$/);
    if (team) return this.orgs.orgOfTeam(team) ?? undefined;
    const org =
      part(/^\/api\/agents\/([^/]+)$/) ??
      part(/^\/api\/memory\/([^/]+)/) ??
      part(/^\/api\/desk\/([^/]+)/) ??
      part(/^\/api\/governance\/([^/]+)/) ??
      part(/^\/api\/chat\/([^/]+)/);
    if (org) return org;
    const project = part(/^\/api\/projects\/([^/]+)/);
    if (project) return this.orgs.project(project)?.orgId ?? undefined;
    const session = part(EXPORT_PATH);
    if (session) {
      const home = this.sessionHome(session);
      return (home ? this.orgs.project(home)?.orgId : undefined) ?? undefined;
    }
    return null;
  }

  host(
    sessionId: string,
    title?: string,
    projectId?: string,
    ownerId: string | null = null,
  ): SessionHost {
    const pid = projectId ?? this.projectOfSession(sessionId);
    return this.project(pid).session(sessionId, { title: title ?? sessionId, ownerId });
  }

  sessions(): string[] {
    const ids = new Set(this.store.listLogs("session"));
    for (const p of this.projects.values()) for (const id of p.hosts.keys()) ids.add(id);
    return [...ids].sort();
  }

  /**
   * Mount the JSON routes and the websocket on an http server: `listen` makes one of its
   * own; a platform that owns the server (a Vercel Function, api/server.ts at the repo root)
   * hands its server in. The server is closed with `close()` either way.
   */
  attach(http: Server, opts: AttachOptions = {}): WebSocketServer {
    const prefix = (opts.apiPrefix ?? "").replace(/\/+$/, "");
    // Every request is answered under an id, counted and timed (metrics.ts).
    http.on("request", (req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const route = prefix && path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
      this.metrics.track(req, res, route, () => this.handleHttp(req, res, prefix));
    });
    const wsPath = opts.wsPath === undefined ? "/ws" : opts.wsPath;
    // A frame larger than any message the protocol has is refused before it is parsed.
    const wss = new WebSocketServer({
      server: http,
      maxPayload: MAX_FRAME_BYTES,
      ...(wsPath ? { path: wsPath } : {}),
    });
    wss.on("connection", (ws, req) => this.connection(ws, req));
    this.http = http;
    this.wss = wss;
    // The desk's watcher: a timer while this process lives. Where no timer survives between
    // requests (a hosted function) the sweep also runs on a request, at most once per interval.
    if (!this.deskTimer) {
      this.deskTimer = setInterval(() => this.sweepDesk(), SWEEP_INTERVAL_MS);
      this.deskTimer.unref();
    }
    // What `henosis workspace admin` and `henosis keys rotate` leave is taken in within a few
    // seconds also on a server nobody is asking anything. On a database the command's write is
    // another process's: the documents written since the last look are read first.
    if (!this.operatorTimer) {
      const shared = Boolean(this.store.refreshDocs);
      this.operatorTimer = setInterval(
        () => {
          if (this.closed) return;
          if (shared) void this.lookForOperator();
          else this.applyGrants();
        },
        shared ? (this.opts.operatorLookMs ?? OPERATOR_LOOK_DB_MS) : GRANTS_LOOK_MS,
      );
      this.operatorTimer.unref();
    }
    // A sign-in that ended since a socket opened ends the socket: each one's token is
    // verified again twice a minute. Dev mode has no token that expires.
    if (!this.authTimer && this.auth.mode !== "dev") {
      this.authTimer = setInterval(() => {
        for (const c of this.connections) void c.recheck();
      }, this.opts.socketRecheckMs ?? SOCKET_RECHECK_MS);
      this.authTimer.unref();
    }
    return wss;
  }

  /** A new http server with everything attached, not yet listening. */
  createHttpServer(opts: AttachOptions = {}): Server {
    const http = createServer();
    this.attach(http, opts);
    return http;
  }

  listen(port: number, hostname = "127.0.0.1"): Promise<number> {
    const http = this.createHttpServer();
    return new Promise((resolve) => {
      http.listen(port, hostname, () => {
        const addr = http.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      });
    });
  }

  /** One look of the desk's watcher; never lets a failure reach the request that triggered it. */
  /** When the operator's admin grants were last looked for (adminGrants.ts). */
  private grantsAt = 0;

  /**
   * The timer's look on a database: only the process that serves the store reads what was
   * written since its last look, and then takes in what an operator's command left there.
   * Nothing a failure here does reaches anybody; the next look tries again.
   */
  private async lookForOperator(): Promise<void> {
    try {
      if (!(await this.serving()) || this.closed) return;
      await this.freshen(true);
      if (!this.closed) this.applyGrants(true);
    } catch (err) {
      this.opts.log?.(
        `operator: the look failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Take in what `henosis workspace admin` left for this server, every couple of seconds at most. */
  private applyGrants(force = false): void {
    const now = Date.now();
    if (!force && now - this.grantsAt < GRANTS_LOOK_MS) return;
    this.grantsAt = now;
    applyAdminGrants({
      store: this.store,
      orgs: this.orgs,
      governance: this.governance,
      notify: (userId, input) => void this.notifier.notify(userId, input),
      onRole: (orgId, userId) => this.syncLedgerRoles(orgId, userId),
      log: this.opts.log,
    });
    // And what `henosis keys rotate` asked for (sealing.ts).
    try {
      const rotated = applyRotation({
        store: this.store,
        vault: this.vault,
        connectors: this.connectors,
        devices: this.reach,
        audit: (orgId, act, note) =>
          void this.governance.recordAdmin(orgId, null, act, note, { agent: "Operator" }),
        now: this.opts.now,
        log: this.opts.log,
      });
      if (rotated) this.sealedMemo = null;
    } catch (err) {
      this.opts.log?.(`keys: rotation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private sweepDesk(): void {
    if (this.closed) return;
    this.applyGrants();
    this.sweepHosts();
    try {
      this.desk.sweep();
    } catch (err) {
      this.opts.log?.(`desk: sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // What has waited its workspace's lifetime with no answer expires (lifetime.ts).
    try {
      this.lifetime.sweep();
    } catch (err) {
      this.opts.log?.(
        `lifetime: sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      this.sweepAbsent();
    } catch (err) {
      this.opts.log?.(`auth: sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Retention rides the same watcher: each workspace is looked at once per interval at most.
    try {
      this.governance.sweep();
    } catch (err) {
      this.opts.log?.(
        `retention: sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private absentAt = 0;

  /**
   * oidc, once an hour at most: a person whose places come from directory groups and who has
   * shown no valid token for the set number of days loses what the groups gave, until they
   * sign in again and their groups are read afresh. A token that merely expired does not say
   * whether the directory took the person out; never coming back does. What a file or an
   * admin's hand gave them stays. Returns how many people it took back from.
   */
  sweepAbsent(force = false): number {
    const days = this.auth.absentDays ?? DEFAULT_ABSENT_DAYS;
    if (!this.seen || days <= 0 || this.closed) return 0;
    const now = Date.now();
    if (!force && now - this.absentAt < 60 * 60 * 1000) return 0;
    this.absentAt = now;
    let taken = 0;
    for (const id of [...this.orgs.resolved.keys()]) {
      const absent = this.seen.daysAbsent(id);
      if (absent === null) {
        // Known from before this was counted: their days start now.
        this.seen.stamp(id);
        continue;
      }
      if (absent < days) continue;
      const before = this.orgs.orgs.orgs.filter((o) => this.orgs.isMember(id, o.id));
      const name = this.orgs.user(id)?.name ?? id;
      if (!this.orgs.dropGranted(id)) continue;
      taken += 1;
      this.seen.forget(id);
      for (const o of before) {
        if (this.orgs.isMember(id, o.id)) continue;
        this.governance.recordAdmin(
          o.id,
          null,
          "member removed",
          `${name} showed no valid sign-in for ${days} days: what their directory groups gave them was taken back until they sign in again`,
          { agent: "Directory" },
        );
      }
      this.opts.log?.(`auth: ${id} was not seen for ${absent} days; their directory places lapsed`);
    }
    return taken;
  }

  /**
   * `POST /api/auth/backchannel-logout` (OpenID Connect Back-Channel Logout 1.0): the provider
   * posts `logout_token=<a signed token>`. Verified, it ends the sockets of that person (or
   * of that one session) and their tokens are refused from then on. Answers 200 with nothing,
   * 400 with `error` and `error_description` for a token that is not a valid logout token.
   */
  private backchannelLogout(req: IncomingMessage, res: ServerResponse): void {
    const json = jsonOn(res);
    res.setHeader("cache-control", "no-store");
    if (this.auth.mode !== "oidc" || !this.revocations) {
      json(404, { error: "not found" });
      return;
    }
    if (req.method !== "POST") {
      json(405, { error: "invalid_request", error_description: "POST a logout_token" });
      return;
    }
    if (!this.logouts.take(clientAddress(req, this.opts.trustProxy ?? 0))) {
      json(429, { error: "invalid_request", error_description: "Too many requests. Try again." });
      return;
    }
    const revocations = this.revocations;
    void (async () => {
      if (!(await this.serving())) throw new StoreBusyError("", 0);
      const text = await readBody(req, 16 * 1024);
      const token = new URLSearchParams(text).get("logout_token")?.trim();
      if (!token) {
        json(400, { error: "invalid_request", error_description: "logout_token is required" });
        return;
      }
      const claims = await this.auth.verifyLogoutToken(token);
      await this.freshen(true);
      if (revocations.logout(claims)) {
        this.opts.log?.(
          `auth: the provider ended ${claims.sid ? "a session" : `every session of ${claims.sub}`}`,
        );
        // Every socket is asked again now; the ones the logout covers close.
        for (const c of this.connections) void c.recheck();
      }
      json(200, {});
    })().catch((err: unknown) => {
      if (err instanceof StoreBusyError) {
        res.setHeader("retry-after", "2");
        json(503, { error: err.message });
      } else if (err instanceof AuthError)
        json(400, {
          error: "invalid_request",
          error_description: err.message.replace(/^unauthorized: /, ""),
        });
      else if (err instanceof RequestError)
        json(err.status, { error: "invalid_request", error_description: err.message });
      else json(500, { error: err instanceof Error ? err.message : String(err) });
    });
  }

  /**
   * The look at the session hosts, once a minute at most: each open project lets go of claims
   * that outlived their session and closes the hosts that have been at rest and untouched for
   * the idle time (projectHost.ts `sweep`). The first look after a start also begins to open,
   * one at a time and with a pause between them, the projects whose summary lists a live
   * session: a turn that was cut short resumes, and a session that waits on a person is there
   * for the desk's follow-ups, without anyone having to open its project first.
   */
  sweepHosts(force = false): void {
    if (this.closed) return;
    // The wall clock, as the hosts measure their idle time on it.
    const now = Date.now();
    if (!this.woke) {
      this.woke = true;
      this.wakeLive();
    }
    if (!force && now - this.lastHostSweep < 60_000) return;
    this.lastHostSweep = now;
    for (const [id, p] of this.projects) {
      try {
        const did = p.sweep();
        if (did.closed.length || did.released || did.expired)
          this.opts.log?.(
            `project ${id}: closed ${did.closed.length} idle session hosts, released ${did.released} and expired ${did.expired} claims`,
          );
      } catch (err) {
        this.opts.log?.(
          `project ${id}: sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Open the projects that have a live session, in the background: first the ones where an
   * agent was in the middle of a turn (it resumes), then the ones where a session waits on a
   * person. Nothing is opened in the first seconds, and there is a pause after each project
   * that was opened, so the pages people ask for meanwhile are answered from the summaries.
   * A project whose summary lists no live session is passed over.
   */
  private wakeLive(): void {
    const pause = this.opts.wakePauseMs ?? 1000;
    const all = this.orgs.orgs.orgs.flatMap((o) =>
      o.teams.flatMap((t) => t.projects.map((p) => p.id)),
    );
    const queue = [
      ...all.map((id) => ({ id, working: true })),
      ...all.map((id) => ({ id, working: false })),
    ];
    const later = (ms: number) => {
      if (ms <= 0) setImmediate(next);
      else setTimeout(next, ms).unref();
    };
    const next = () => {
      const job = queue.shift();
      if (!job || this.closed) return;
      let opened = false;
      try {
        if (!this.projects.has(job.id) && this.orgs.project(job.id)) {
          const cards = Object.values(this.summaryOf(job.id)?.cards ?? {});
          const wanted = job.working ? cards.some((c) => c.phase === "working") : cards.length > 0;
          if (wanted) {
            this.project(job.id);
            opened = true;
          }
        }
      } catch (err) {
        this.opts.log?.(
          `project ${job.id}: was not opened: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      later(opened ? pause : 0);
    };
    later(this.opts.wakePauseMs === undefined ? 5000 : pause);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.deskTimer) clearInterval(this.deskTimer);
    this.deskTimer = null;
    if (this.authTimer) clearInterval(this.authTimer);
    this.authTimer = null;
    if (this.operatorTimer) clearInterval(this.operatorTimer);
    this.operatorTimer = null;
    this.metrics.close();
    for (const t of this.memoryTimers.values()) clearTimeout(t);
    this.memoryTimers.clear();
    this.skillWatcher.close();
    this.benchmarkWatcher.close();
    this.benchmarkRunner.close();
    for (const c of this.councils.values()) c.close();
    for (const p of this.projects.values()) p.close();
    this.summaries.flush();
    for (const c of this.chats.values()) c.close();
    this.usageDays.flush();
    this.notifier.flush();
    this.you.close();
    this.reach.close();
    this.governance.flush();
    for (const [org, m] of this.memories) this.memoryWriters.get(org)?.flush(m.ledger.serialize());
    // Closing the websocket server does not close the sockets it holds, and the http server
    // does not finish closing while one is open: end them, so every client sees the server go
    // (and says "Reconnecting") and the port is free when this resolves.
    const http = this.http;
    const wss = this.wss;
    this.http = null;
    this.wss = null;
    if (wss) {
      for (const c of wss.clients) c.terminate();
      wss.close();
    }
    if (http) {
      await new Promise<void>((resolve) => {
        const giveUp = setTimeout(resolve, CLOSE_GRACE_MS);
        http.close(() => {
          clearTimeout(giveUp);
          resolve();
        });
        http.closeAllConnections();
      });
    }
    await this.store.close();
  }

  // ---- HTTP: read-only API for the web app --------------------------------------------

  /**
   * Identity first: `GET /api/auth` says how to sign in; every other route is reached once the
   * bearer token (or `?token=`) has been read. In oidc mode a verified token names the person
   * and a `?user=` that disagrees with it is refused; a `?user=` without a token is refused;
   * a verified person who sent no `?user=` gets it filled in, so the routes below read one
   * field either way. Dev mode takes `?user=` at its word, as before. `prefix` is the path the
   * platform put before the route (`attach`), taken off first.
   */
  private handleHttp(req: IncomingMessage, res: ServerResponse, prefix = ""): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (prefix && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) {
      const rest = url.pathname.slice(prefix.length);
      url.pathname = rest.startsWith("/") ? rest : `/${rest}`;
    }
    const json = jsonOn(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": `authorization, content-type, ${USER_HEADER}, ${REQUEST_ID_HEADER}`,
        "access-control-expose-headers": REQUEST_ID_HEADER,
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      });
      res.end();
      return;
    }
    // The operator's scrape (metrics.ts): answered with the operator's token alone, before
    // anything is asked of the store, so it still answers while the database is away.
    if (
      url.pathname === METRICS_PATH &&
      isMetricsToken(bearerOf(req, url), this.opts.metricsToken)
    ) {
      this.answerMetrics(res);
      return;
    }
    // The database is away (store/mirror.ts): the server waits for it and says so, health
    // included, instead of answering from a memory the database may not have yet.
    if (this.store.away?.()) {
      res.setHeader("retry-after", "2");
      json(503, { ok: false, database: "away", error: AWAY_MESSAGE });
      return;
    }
    // A request that changes something is answered once the change is stored.
    if (req.method !== "GET") holdReply(res, this.store);
    if (url.pathname === "/api/auth") {
      void this.auth.describe().then((d) => json(200, d));
      return;
    }
    // The provider says a sign-in ended (revocation.ts): its own signed token is the proof.
    if (url.pathname === BACKCHANNEL_LOGOUT_PATH) {
      this.backchannelLogout(req, res);
      return;
    }
    // Directory sync (scimApi.ts): the identity provider's own token, not a person's sign-in.
    if (
      handleScimApi(req, res, url, {
        directory: this.directory,
        limits: this.scimLimits,
        trustProxy: this.opts.trustProxy ?? 0,
        serving: () => this.serving(),
        ...(this.store.refreshDocs ? { fresh: () => this.freshen(true) } : {}),
        log: this.opts.log,
      })
    )
      return;
    // A mail's stop link (pushApi.ts): followed from a mail client, so before anyone is asked who they are.
    if (handleMailStop(req, res, url, { reach: this.reach, serving: () => this.serving() })) return;
    // Built-in accounts (accountsApi.ts): signing up and in happen before anyone is signed in.
    if (
      this.accounts &&
      handleAccountsApi(
        req,
        res,
        url,
        {
          accounts: this.accounts,
          orgs: this.orgs,
          trustProxy: this.opts.trustProxy ?? 0,
          serving: () => this.serving(),
          fresh: () => this.freshen(true),
          // Sessions of this person ended: their open sockets close, and only a browser that
          // still holds a live session comes back.
          onSessionsEnded: (userId) => {
            for (const c of this.connections) if (c.userId() === userId) c.end();
          },
          // A device that signed out gets no more notices (reach.ts).
          endDevices: (userId, deviceId) => {
            if (deviceId) this.reach.removeDevice(userId, deviceId);
            else this.reach.removeDevices(userId);
          },
          log: this.opts.log,
        },
        json,
      )
    )
      return;
    // Writes, and the two reads a person makes right after making or joining a workspace,
    // answer from documents read this instant; other reads from ones a moment old at most.
    const fresh =
      req.method !== "GET" || url.pathname === "/api/me" || url.pathname === "/api/workspaces";
    // Identity first: a request nobody signed is refused before the store is asked anything.
    // The web app names the person on every request (`x-henosis-user`); `?user=` says the same.
    const named = req.headers[USER_HEADER];
    const asserted = url.searchParams.get("user") ?? (typeof named === "string" ? named : null);
    void this.serving()
      .then((mine) => {
        if (!mine) throw new StoreBusyError("", 0);
        return this.auth.authenticate({ token: bearerOf(req, url), userId: asserted });
      })
      .then(async (who) => {
        if (this.signInRequired && !who && !isHealthPath(url.pathname))
          return json(401, { error: "unauthorized: sign in first" });
        if (req.method !== "GET" && !this.writes.take(who?.userId ?? "anonymous"))
          return json(429, { error: "Too many requests. Wait a moment and try again." });
        await this.freshen(fresh);
        this.sweepDesk();
        const refused = this.refusedByDirectory(who);
        if (refused) return json(401, { error: refused.message });
        if (who?.verified) this.orgs.resolve(who);
        // A person the directory pushed is in their workspace from their first sign-in (scim.ts).
        if (who?.verified) this.directory.seen(who, this.auth.detailsOf(who)?.subjects);
        if (who?.verified) this.seen?.stamp(who.userId);
        if (who) this.reach.seen(who);
        if (who && !url.searchParams.get("user")) url.searchParams.set("user", who.userId);
        return this.route(req, res, url, who);
      })
      .catch((err: unknown) => {
        if (err instanceof StoreBusyError) {
          res.setHeader("retry-after", "2");
          return json(503, { error: err.message });
        }
        return json(err instanceof AuthError ? 401 : 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /**
   * Whether this process may answer: it holds the store's lease (a database is served by one
   * process at a time, store/lease.ts). A store without a lease is this process's own.
   */
  private serving(): Promise<boolean> {
    return this.store.holds ? this.store.holds() : Promise.resolve(true);
  }

  /**
   * Read a request's JSON body (bounded, an object) and hand it to `work`. A body that is too
   * large or not JSON is answered 413 or 400, and nothing `work` throws leaves the route: a
   * malformed request never ends the process.
   */
  private withBody(
    req: IncomingMessage,
    json: (code: number, body: unknown) => boolean,
    work: (body: Record<string, unknown>) => unknown,
  ): true {
    void readJson(req)
      .then(work)
      .catch((err: unknown) => {
        if (err instanceof RequestError) return json(err.status, { error: err.message });
        return json(err instanceof KernelError && err.code === "not_found" ? 404 : 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  private route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    who: Principal | null = null,
  ): boolean {
    const json = jsonOn(res);
    try {
      const strict = this.orgs.strict;
      if (url.pathname === READY_PATH) return json(200, { ok: true, serving: true });
      if (url.pathname === "/health" || url.pathname === "/api/health")
        return json(200, {
          ok: true,
          serving: true,
          ...this.describe(),
          // The route is open to anyone, so where people sign in it tells a stranger
          // nothing of what the server holds.
          sessions: this.signInRequired
            ? []
            : this.sessions().filter((id) => !this.privacy.isPrivate(id)),
          projects: this.signInRequired ? [] : [...this.projects.keys()],
        });
      if (strict) {
        // Every other route is for a signed-in person, and reads one workspace at most: theirs.
        const me = who?.userId ?? null;
        if (!me) return json(401, { error: "unauthorized: sign in first" });
        url.searchParams.set("user", me);
        const orgId = this.orgOfRoute(url);
        if (orgId === undefined || (orgId !== null && !this.orgs.isMember(me, orgId)))
          return json(404, { error: "not found" });
        // Usage and search read one workspace: the one asked for when it is the person's own,
        // else their first; a person in none reads an org that does not exist, so nothing.
        if (url.pathname === USAGE_PATH || url.pathname === SEARCH_PATH) {
          const asked = url.searchParams.get("org");
          const mine = this.orgs.orgsFor(me).map((o) => o.id);
          url.searchParams.set("org", asked && mine.includes(asked) ? asked : (mine[0] ?? "~"));
        }
      }
      // A private session (privacy.ts): every route under a session answers the people on its
      // list, and anyone else as a session that does not exist.
      const viewer = url.searchParams.get("user");
      const see = (sessionId: string) => this.sight(viewer, sessionId);
      const underSession =
        url.pathname.match(/^\/api\/projects\/[^/]+\/sessions\/([^/]+)\//) ??
        url.pathname.match(/^\/api\/sessions\/([^/]+)\//);
      if (
        underSession &&
        !this.privacy.reads(viewer, decodeURIComponent(underSession[1] as string))
      )
        return json(404, { error: "not found" });
      if (url.pathname === METRICS_PATH) {
        // A server of workspaces shows its numbers to its operator alone (the token, above):
        // to anyone else the route does not exist. A one-organisation server shows them to
        // its admins, and in dev mode with no users.json to whoever holds the shared token.
        const me = url.searchParams.get("user");
        const admin =
          !strict &&
          Boolean(me) &&
          this.auth.acceptsSharedToken(bearerOf(req, url)) &&
          (this.orgs.orgs.orgs.some((o) => this.orgs.isOrgAdmin(me, o.id)) ||
            (this.auth.mode === "dev" && this.orgs.users.size === 0));
        if (!admin) return json(404, { error: "not found" });
        this.answerMetrics(res);
        return true;
      }
      if (url.pathname === "/api/me") {
        const userId = url.searchParams.get("user");
        const user = this.orgs.user(userId);
        return json(200, {
          user: user ? { id: user.id, name: user.name } : null,
          projects: this.orgs.projectsFor(userId),
          // team-theme: the teams whose look this user may change (Settings, "Team look").
          styles: this.orgs.styledTeamsFor(userId),
          // Whether people make their own workspaces here (`workspaces`) or the server is one org.
          tenancy: this.orgs.tenancy,
        });
      }
      // A workspace's network policy, its refused attempts and the requests to allow a host (networkApi.ts).
      if (
        handleNetworkApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            network: this.network,
            notify: (userId, input) => void this.notifier.notify(userId, input),
            settle: (tags) => this.notifier.settle(tags),
            screenAvailable: (orgId) => this.screenModel(orgId) !== null,
            runsCode: (orgId) => this.models.sessionModel(orgId).runsCode === true,
            sessionOf: (sessionId) => {
              const projectId = this.sessionHome(sessionId);
              const ref = projectId ? this.orgs.project(projectId) : null;
              if (!projectId || !ref) return null;
              const title = this.privacy.isPrivate(sessionId)
                ? PRIVATE_TITLE
                : this.projects.get(projectId)?.state().sessions[sessionId]?.title;
              return { orgId: ref.orgId, projectId, title: title || sessionId };
            },
            nameOf: (id) => this.names.get(id) ?? null,
            fresh: () => this.freshen(true),
            audit: this.auditAct,
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // A workspace's connectors and what a session uses of them (connectorsApi.ts).
      if (
        handleConnectorsApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            registry: this.connectors,
            sessionView: (projectId, sessionId) =>
              this.projects.get(projectId)?.hosts.get(sessionId)?.connectorsView() ?? null,
            nameOf: (id) => this.names.get(id) ?? null,
            fresh: () => this.freshen(true),
            audit: this.auditAct,
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // The lifetime of an approval or a plan nobody answers (lifetime.ts).
      if (
        handleLifetimeApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            lifetime: this.lifetime,
            fresh: () => this.freshen(true),
            audit: this.auditAct,
          },
          json,
        )
      )
        return true;
      // The audit trail, spend limits, the workspace export and retention (auditApi.ts).
      if (
        handleAuditApi(
          req,
          res,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            governance: this.governance,
            server: this,
            root: this.opts.root,
            leadsProject: (userId, projectId) => this.leadsProject(userId, projectId),
            nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
            fresh: () => this.freshen(true),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // Teams and their leads, a leaver's private sessions, the directory mapping (teamsApi.ts).
      if (
        handleTeamsApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            privacy: this.privacy,
            governance: this.governance,
            notify: (userId, input) => void this.notifier.notify(userId, input),
            nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
            onRole: (orgId, userId) => this.syncLedgerRoles(orgId, userId),
            managed: (orgId, userId, what, more) =>
              this.directory.refusal(orgId, userId, what, more),
            gone: (orgId, userId) => this.directory.gone(orgId, userId),
            fresh: () => this.freshen(true),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // How the workspace's keys are sealed, for Settings (sealing.ts).
      if (
        handleSealingApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            store: this.store,
            vault: this.vault,
            connectors: this.connectors,
            source: this.keysSource,
            previous: Boolean(this.opts.keysSecretPrevious),
          },
          json,
        )
      )
        return true;
      // Directory sync as an admin sets it up in Settings (scimApi.ts).
      if (
        handleDirectoryApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            directory: this.directory,
            nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
            canListEarly: () => !this.orgs.strict && this.auth.mode === "oidc",
            fresh: () => this.freshen(true),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // Workspaces, members, invitations and the model key a workspace brings (workspaceApi.ts).
      if (
        handleWorkspaceApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            vault: this.vault,
            models: this.models,
            checkKey: this.opts.checkKey ?? checkClaudeKey,
            listModels: this.opts.listModels ?? listClaudeModels,
            offline: this.opts.offline ?? offlineFromEnv,
            nameOf: (id) => this.names.get(id) ?? null,
            onCreated: (orgId) => void this.chat(orgId),
            onRemoved: (orgId, userId) => {
              // A person the directory manages who left by themselves is not brought back by it.
              this.directory.selfLeft(orgId, userId);
              this.evict(orgId, userId);
            },
            onRole: (orgId, userId) => this.syncLedgerRoles(orgId, userId),
            managed: (orgId, userId, what, more) =>
              this.directory.refusal(orgId, userId, what, more),
            fresh: () => this.freshen(true),
            audit: this.auditAct,
            onKey: (orgId) => this.governance.keyConnected(orgId),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // The desk, its questions and follow-ups, and a session's privacy (deskApi.ts).
      if (
        handleDeskApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            desk: this.desk,
            privacy: this.privacy,
            nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? id,
            leads: (orgId, userId) => {
              const standing = skillStanding(
                {
                  orgs: this.orgs,
                  ledgerLead: (o, u) =>
                    [...this.projects.values()].some(
                      (p) =>
                        this.orgs.project(p.projectId)?.orgId === o &&
                        p.project.rankOf(u) >= PROJECT_RANK.lead,
                    ),
                },
                userId,
                orgId,
              );
              return standing === "admin" || standing === "lead";
            },
            inProject: (userId, projectId) => {
              const ref = this.orgs.project(projectId);
              return Boolean(ref) && this.orgs.canSee(userId, (ref as { orgId: string }).orgId);
            },
            ownerOf: (projectId, sessionId) => {
              const home = this.sessionHome(sessionId);
              if (!home) return undefined;
              if (home !== projectId) return null;
              const ph = this.project(projectId);
              return (
                ph.hosts.get(sessionId)?.session.state().ownerId ??
                ph.state().sessions[sessionId]?.ownerId ??
                null
              );
            },
            peopleOf: (projectId) => {
              const ref = this.orgs.project(projectId);
              return ref ? this.peopleOf(ref.orgId) : [];
            },
            onPrivacy: (projectId, sessionId) => this.onPrivacy(projectId, sessionId),
            onShared: (projectId, sessionId, change, by) =>
              this.onShared(projectId, sessionId, change, by),
            fresh: () => this.freshen(true),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // The model providers a workspace connects its own keys for (providersApi.ts).
      if (
        handleProvidersApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            vault: this.vault,
            models: this.models,
            ...providerCalls({
              customFetch: this.customFetch,
              anthropic: { check: this.opts.checkKey, list: this.opts.listModels },
            }),
            offline: this.opts.offline ?? offlineFromEnv,
            policy: this.endpointPolicy,
            assertEndpoint: (raw) =>
              assertEndpoint(raw, this.endpointPolicy, this.opts.resolveHost),
            nameOf: (id) => this.names.get(id) ?? null,
            fresh: () => this.freshen(true),
            audit: this.auditAct,
            onKey: (orgId) => this.governance.keyConnected(orgId),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // Team skills (skillsApi.ts): a workspace's library, its proposals, import and export.
      if (
        handleSkillsApi(
          req,
          res,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            registry: this.skills,
            watcher: this.skillWatcher,
            nameOf: (id) => this.names.get(id) ?? null,
            ledgerLead: (orgId, userId) =>
              [...this.projects.values()].some(
                (p) =>
                  this.orgs.project(p.projectId)?.orgId === orgId &&
                  p.project.rankOf(userId) >= PROJECT_RANK.lead,
              ),
            sessionOf: (orgId, sessionId) =>
              this.privacy.reads(viewer, sessionId) ? this.sessionInOrg(orgId, sessionId) : null,
            settled: (skill) => this.notifier.settle([`skill:${skill.id}`]),
            fresh: () => this.freshen(true),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // Benchmarks from the team's own work (benchmarksApi.ts): cases, runs and their scores.
      if (
        handleBenchmarksApi(
          req,
          url,
          who,
          {
            orgs: this.orgs,
            auth: this.auth,
            registry: this.benchmarks,
            runner: this.benchmarkRunner,
            watcher: this.benchmarkWatcher,
            nameOf: (id) => this.names.get(id) ?? null,
            ledgerLead: (orgId, userId) =>
              [...this.projects.values()].some(
                (p) =>
                  this.orgs.project(p.projectId)?.orgId === orgId &&
                  p.project.rankOf(userId) >= PROJECT_RANK.lead,
              ),
            sessionOf: (orgId, sessionId) => {
              const found = this.sessionInOrg(orgId, sessionId);
              const sh = found ? this.projects.get(found.projectId)?.hosts.get(sessionId) : null;
              return found && sh ? { ...found, events: sh.eventsFor(MAIN_BRANCH, null) } : null;
            },
            reads: (userId, sessionId) => this.privacy.reads(userId, sessionId),
            isPrivate: (sessionId) => this.privacy.isPrivate(sessionId),
            namesOf: (orgId) => this.peopleOf(orgId).map((p) => p.name),
            targetsOf: (orgId) => [
              { provider: null, model: this.models.sessionModelName(orgId), label: "" },
              ...this.models.usable(orgId).map((p) => ({
                provider: p,
                model: this.vault.describe(orgId, p).model,
                label: this.models.endpoint(orgId, p).label,
              })),
            ],
            judges: (orgId) => this.models.keyed(orgId),
            settled: (benchmark) => this.notifier.settle([`benchmark:${benchmark.id}`]),
            fresh: () => this.freshen(true),
            log: this.opts.log,
          },
          json,
        )
      )
        return true;
      // team-theme: GET reads a team's look; PUT (a lead or manager of the team) sets or clears it.
      const tt = url.pathname.match(/^\/api\/teams\/([^/]+)\/theme$/);
      if (tt) {
        const teamId = decodeURIComponent(tt[1] as string);
        const found = this.orgs.team(teamId);
        if (!found) return json(404, { error: `unknown team ${teamId}` });
        if (req.method === "PUT") {
          if (!this.auth.acceptsSharedToken(bearerOf(req, url)))
            return json(401, { error: "unauthorized" });
          const userId = url.searchParams.get("user");
          if (!this.orgs.canStyleTeam(userId, teamId))
            return json(403, { error: "only a lead or manager of the team can change its look" });
          return this.withBody(req, json, (parsed) => {
            const raw = parsed.theme;
            if (raw === null) {
              this.orgs.setTeamTheme(teamId, null);
              return json(200, { teamId, name: found.team.name, theme: null });
            }
            const theme = TeamTheme.safeParse(raw ?? parsed);
            if (!theme.success)
              return json(400, {
                error: theme.error.issues
                  .map((i) => `${i.path.join(".")}: ${i.message}`)
                  .join("; "),
              });
            this.orgs.setTeamTheme(teamId, theme.data);
            return json(200, { teamId, name: found.team.name, theme: found.team.theme ?? null });
          });
        }
        return json(200, { teamId, name: found.team.name, theme: found.team.theme ?? null });
      }
      if (url.pathname === "/api/orgs")
        return json(
          200,
          strict ? { orgs: this.orgs.orgsFor(url.searchParams.get("user")) } : this.orgs.orgs,
        );
      // Member models (agentsApi.ts): a person's own agent and the org's shared team agents.
      if (
        handleAgentsApi(
          req,
          url,
          {
            orgs: this.orgs,
            auth: this.auth,
            tools: this.tools,
            models: this.models,
            nameOf: (id) => this.names.get(id) ?? null,
          },
          json,
        )
      )
        return true;
      // token-usage: totals and breakdowns from the logs and ledgers on disk (usageApi.ts).
      if (url.pathname === USAGE_PATH)
        return json(
          200,
          // A private session's spend is the workspace's money: counted for everyone, listed
          // without its title for a lead, and not listed for anyone else off its list.
          // The two long lists go out a page at a time, cut after what is private was withheld.
          pageUsage(
            redactUsage(
              // A benchmark run's tokens are the workspace's spend too (benchmarksApi.ts).
              this.withBenchmarkRuns(
                computeUsage(
                  {
                    root: this.opts.root,
                    store: this.store,
                    projects: this.projects,
                    chats: this.chats,
                    orgs: this.orgs,
                    cache: this.usageMemo,
                    // A project that is not open cannot move: its summary says where it stands.
                    ledgerSeq: (id) => this.summaryOf(id)?.seq ?? null,
                  },
                  usageQueryOf(url.searchParams),
                ),
                usageQueryOf(url.searchParams),
              ),
              see,
            ),
            url.searchParams,
          ),
        );
      if (url.pathname === "/api/integrations") return json(200, { ...this.integrations });
      // mobile-rail / widgets: the one needs-you number, the top gate, agents running, tokens today.
      if (url.pathname === GLANCE_PATH)
        return json(200, this.glance(url.searchParams.get("user") ?? ""));
      // widgets: Approve or Deny from a widget, the App Intent's server half (glance.ts).
      if (url.pathname === GLANCE_VOTE_PATH) {
        if (req.method !== "POST") return json(405, { error: "POST" });
        if (!this.auth.acceptsSharedToken(bearerOf(req, url)))
          return json(401, { error: "unauthorized" });
        const user = url.searchParams.get("user") ?? "";
        if (!user) return json(400, { error: "user is required" });
        return this.withBody(req, json, (raw) => {
          const input = GlanceVote.safeParse(raw);
          if (!input.success)
            return json(400, {
              error: input.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
            });
          try {
            return json(200, this.glanceVote(user, input.data));
          } catch (err) {
            const status =
              err instanceof GlanceVoteError
                ? err.status
                : err instanceof KernelError && err.code === "not_found"
                  ? 404
                  : 500;
            return json(status, { error: err instanceof Error ? err.message : String(err) });
          }
        });
      }
      // search: one query over sessions, messages, memory, people and agents (search.ts).
      if (url.pathname === SEARCH_PATH) {
        const org = url.searchParams.get("org");
        return json(200, search(this.searchSource(org, viewer), searchQueryOf(url.searchParams)));
      }
      // "Keep this search": a person's saved queries; a new match becomes a notification.
      const ss = url.pathname.match(SAVED_SEARCH_PATH);
      if (ss) {
        const user = url.searchParams.get("user") ?? "";
        if (!user) return json(400, { error: "user is required" });
        if (req.method === "POST") {
          return this.withBody(req, json, (body) => {
            const input = SavedSearchInput.safeParse(body);
            if (!input.success) return json(400, { error: issuesOf(input.error) });
            // A search is kept for a workspace the person is in; on a server of workspaces a
            // search that names none is for their own workspaces, never for everyone's.
            const org = input.data.org;
            if (org && !this.orgs.canSee(user, org))
              return json(404, { error: "That workspace does not exist." });
            try {
              const saved = this.searches.save(user, {
                q: input.data.q,
                ...(input.data.name ? { name: input.data.name } : {}),
                ...(org ? { org } : {}),
              });
              return json(200, { saved, searches: this.searches.list(user) });
            } catch (err) {
              return json(400, { error: err instanceof Error ? err.message : String(err) });
            }
          });
        }
        if (req.method === "DELETE" && ss[1]) {
          const removed = this.searches.remove(user, decodeURIComponent(ss[1]));
          return json(removed ? 200 : 404, { ok: removed, searches: this.searches.list(user) });
        }
        return json(200, { searches: this.searches.list(user) });
      }
      // What waits on the person as three figures: what a tab with no socket asks, seldom,
      // in place of the three lists (you.ts).
      if (url.pathname === "/api/you" && req.method === "GET")
        return json(200, this.you.figures(url.searchParams.get("user") ?? ""));
      if (url.pathname === "/api/notifications") {
        const user = url.searchParams.get("user") ?? "";
        if (req.method === "POST") {
          return this.withBody(req, json, (body) => {
            const input = ReadInput.safeParse(body);
            if (!input.success) return json(400, { error: issuesOf(input.error) });
            this.notifier.markRead(user, input.data.read);
            return json(200, { ok: true });
          });
        }
        return json(200, {
          notifications: this.notifier.list(user, url.searchParams.get("unread") === "1"),
          needsYou: this.glance(user).needsYou,
        });
      }
      // A person's devices, quiet hours and mail switch (pushApi.ts; docs/30_notifications.md).
      if (
        handlePushApi(
          req,
          url,
          who,
          {
            reach: this.reach,
            auth: this.auth,
            strict,
            ...(this.store.refreshDocs ? { fresh: () => this.freshen(true) } : {}),
          },
          json,
        )
      )
        return true;
      // export-session hook: GET /api/sessions/:id/export.md renders the session as markdown.
      const ex = url.pathname.match(EXPORT_PATH);
      if (ex) {
        const sessionId = decodeURIComponent(ex[1] as string);
        // The export is the log as the person asking may read it (connectors.ts `viewEvents`).
        let home: string | null = null;
        try {
          home = this.sessionHome(sessionId);
        } catch {
          // A malformed id is simply not a session: the export below says so.
        }
        const exportOrg = home ? this.orgs.project(home)?.orgId : undefined;
        const markdown = exportSessionMarkdown(
          { root: this.opts.root, store: this.store, projects: this.projects },
          sessionId,
          exportOrg ? this.connectors.viewFor(exportOrg, url.searchParams.get("user")) : undefined,
        );
        res.writeHead(200, exportHeaders(sessionId, url.searchParams.get("download") === "1"));
        res.end(markdown);
        return true;
      }
      const mm = url.pathname.match(/^\/api\/memory\/([^/]+)(?:\/(curate|context|keep|retract))?$/);
      if (mm) {
        const store = this.memory(mm[1] as string);
        if (mm[2] === "curate") return json(200, new Curator(store).tick());
        // memory-browser: a person keeps one side of a conflict or retracts an entry, in their
        // name. Any contributor to the scope may (Decision 1): a member of the org, or of the
        // team or project the request names; an observer may not, and the curator never does.
        if (mm[2] === "keep" || mm[2] === "retract") {
          if (req.method !== "POST") return json(405, { error: "POST" });
          if (this.opts.token && bearerOf(req, url) !== this.opts.token)
            return json(401, { error: "unauthorized" });
          const userId = url.searchParams.get("user") ?? "";
          if (!userId) return json(403, { error: "Sign in as a person to change team memory." });
          // The same identity as everywhere else: a person users.json does not know is a
          // member on trust on a one-org server (as they are for sessions and chat), and
          // nobody is on trust on a server of workspaces.
          const known = this.orgs.user(userId);
          // A person changes what the team remembers; the curator and the agents never do.
          if (!known && (strict || NOT_A_PERSON.test(userId)))
            return json(403, { error: "Sign in as a person to change team memory." });
          const user = {
            id: userId,
            name: known?.name ?? this.names.get(userId) ?? userId,
          };
          const standing = known
            ? this.orgs.memoryRole(user.id, mm[1] as string, {
                ...(url.searchParams.get("team")
                  ? { teamId: url.searchParams.get("team") ?? "" }
                  : {}),
                ...(url.searchParams.get("project")
                  ? { projectId: url.searchParams.get("project") ?? "" }
                  : {}),
              })
            : "contributor";
          if (standing === "observer")
            return json(403, {
              error:
                "Only a contributor to this team's memory can keep or retract what it remembers.",
            });
          const act = mm[2];
          return this.withBody(req, json, (body) => {
            const input = MemoryActionInput.safeParse(body);
            if (!input.success) return json(400, { error: issuesOf(input.error) });
            const parsed = input.data;
            try {
              if (act === "keep") {
                if (!parsed.conflictId) return json(400, { error: "conflictId" });
                store.resolveConflict(
                  user.id,
                  parsed.conflictId,
                  parsed.winnerId ?? null,
                  parsed.note ?? "",
                );
                const c = store.state().conflicts[parsed.conflictId];
                // The loser is retracted in the person's name, as the foot of the card says.
                if (c?.winnerId)
                  for (const id of c.entryIds)
                    if (id !== c.winnerId && store.state().entries[id]?.status !== "retracted")
                      store.retract(
                        { userId: user.id, userName: user.name },
                        id,
                        parsed.note ||
                          `kept ${store.state().entries[c.winnerId]?.key ?? "the other side"}`,
                      );
              } else {
                if (!parsed.entryId) return json(400, { error: "entryId" });
                store.retract(
                  { userId: user.id, userName: user.name },
                  parsed.entryId,
                  parsed.reason ?? "",
                );
              }
              return json(
                200,
                memoryFeed(store.state(), memoryQueryOf(url.searchParams), Date.now(), user.id),
              );
            } catch (err) {
              return json(400, { error: err instanceof Error ? err.message : String(err) });
            }
          });
        }
        if (mm[2] === "context") {
          const scope = {
            orgId: mm[1] as string,
            ...(url.searchParams.get("team")
              ? { teamId: url.searchParams.get("team") as string }
              : {}),
            ...(url.searchParams.get("project")
              ? { projectId: url.searchParams.get("project") as string }
              : {}),
          };
          return json(200, {
            context: store.contextFor(scope, url.searchParams.get("user") ?? "api"),
          });
        }
        // memory-browser: optional ?level|team|project|status|q filters (memoryQuery.ts). A
        // person's private entries are answered to that person only.
        return json(
          200,
          memoryFeed(
            store.state(),
            memoryQueryOf(url.searchParams),
            Date.now(),
            url.searchParams.get("user"),
          ),
        );
      }
      // The council (docs/19_council.md): one council with what its session says of the vote.
      const cc = url.pathname.match(/^\/api\/chat\/([^/]+)\/councils(?:\/([^/]+))?$/);
      if (cc) {
        const orgId = decodeURIComponent(cc[1] as string);
        const council = this.council(orgId);
        // A council is read by the people of its group, each with the private instructions
        // that are theirs to see; to anyone else it does not exist.
        const viewer = url.searchParams.get("user");
        const seen = this.chat(orgId).stateFor(viewer).councils;
        if (cc[2]) {
          const id = decodeURIComponent(cc[2]);
          const mine = seen[id];
          if (!mine) return json(404, { error: `unknown council ${id}` });
          return json(200, { ...council.view(id), council: mine });
        }
        return json(200, {
          councils: Object.values(seen)
            .sort((a, b) => b.lastSeq - a.lastSeq)
            .map((c) => ({ ...council.view(c.id), council: c })),
        });
      }
      // Groups and chats: the folded state, a person's unread counts, and who can be a member.
      const cm = url.pathname.match(/^\/api\/chat\/([^/]+)(?:\/(unread|directory))?$/);
      if (cm) {
        const orgId = decodeURIComponent(cm[1] as string);
        const host = this.chat(orgId);
        if (cm[2] === "directory")
          return json(200, this.chatDirectoryListing(orgId, viewer, url.searchParams));
        if (cm[2] === "unread") {
          const user = url.searchParams.get("user") ?? "";
          const st = host.state();
          const groups = Object.values(st.groups)
            .filter((g) => g.members.some((m) => m.kind === "human" && m.userId === user))
            .sort((a, b) => b.lastSeq - a.lastSeq)
            .map((g) => ({
              groupId: g.id,
              name: g.name,
              purpose: g.purpose,
              scope: g.scope,
              members: g.members.length,
              lastSeq: g.lastSeq,
              unread: unreadIn(st, user, g.id),
              // The council (docs/19_council.md): the rail's card under the group.
              councils: councilsOf(st.councils ?? {}, g.id).map((c) => ({
                councilId: c.id,
                task: c.task,
                models: c.members.some((m) => m.profileId === c.chair.profileId)
                  ? c.members.length
                  : c.members.length + 1,
                status: c.status,
                label: councilLabel(c),
                lastSeq: c.lastSeq,
              })),
            }));
          return json(200, { total: groups.reduce((n, g) => n + g.unread, 0), groups });
        }
        // The folded state as this person may read it: their groups, nothing of the others.
        return json(200, host.stateFor(url.searchParams.get("user")));
      }
      // The rail's summary, a project's sessions by page and one session's row (railApi.ts).
      if (
        handleRailApi(
          url,
          {
            projectIds: (userId) => this.glanceProjects(userId),
            summaryOf: (id) => this.summaryOf(id),
            project: (id) => this.project(id),
            ref: (id) => this.orgs.project(id),
            sight: (userId, sessionId) => this.sight(userId, sessionId),
            isPrivate: (sessionId) => this.privacy.isPrivate(sessionId),
            nameOf: (id) => this.orgs.user(id)?.name ?? this.names.get(id) ?? null,
          },
          json,
        )
      )
        return true;
      // Branch compare and file read (branchApi.ts) sit under /api/projects/:p/sessions/:s/.
      if (handleBranchApi(url, (id) => this.project(id), json)) return true;
      // The Work panel's file contents and a project's produced work (workApi.ts), same prefix.
      if (
        handleWorkApi(
          url,
          {
            root: this.opts.root,
            project: (id) => this.project(id),
            reads: (sessionId) => this.privacy.reads(viewer, sessionId),
          },
          json,
        )
      )
        return true;
      // A document a connector returned, for a person who has that connector (connectedDocs.ts).
      if (
        handleConnectedApi(
          url,
          {
            project: (id) => this.project(id),
            has: (projectId, ref) => {
              const orgId = this.orgs.project(projectId)?.orgId;
              return orgId ? this.connectors.has(orgId, ref, viewer) : false;
            },
          },
          json,
        )
      )
        return true;
      // A team's page in one answer (the manager's view): each of its projects with the
      // sessions that are live and the latest few, the people its ledger names and what is
      // contended, instead of two or three requests for every project of the team.
      const board = url.pathname.match(TEAM_BOARD_PATH);
      if (board) {
        const teamId = decodeURIComponent(board[1] as string);
        const orgId = this.orgs.orgOfTeam(teamId);
        const team = this.orgs.orgs.orgs
          .find((o) => o.id === orgId)
          ?.teams.find((t) => t.id === teamId);
        if (!team) return json(404, { error: "not found" });
        const raw = Number(url.searchParams.get("recent"));
        const recent = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 100) : TEAM_BOARD_RECENT;
        return json(200, {
          teamId,
          projects: team.projects.map((pr) => {
            const p = this.project(pr.id);
            const isPrivate = (id: string) => this.privacy.isPrivate(id);
            const page = (phase: string | null, limit: number) =>
              sessionList(p, viewer, see, isPrivate, {
                limit: String(limit),
                phase,
              }) as SessionPage;
            const live = page("live", 100);
            const latest = page(null, recent);
            const rows = new Map<string, SessionRow>();
            for (const r of [...latest.rows, ...live.rows]) rows.set(r.sessionId, r);
            const st = p.stateFor(viewer);
            const contentions = Object.fromEntries(
              Object.entries(st.contentions).filter(([, c]) => !c.resolved),
            );
            // The state as the page reads it: the people, what is contended, and the rows of
            // the sessions listed or contended. Not every session the project ever had.
            const named = new Set(rows.keys());
            for (const c of Object.values(contentions))
              for (const id of c.sessionIds) named.add(id);
            const sessions: ProjectState["sessions"] = {};
            for (const id of named) {
              const ss = st.sessions[id];
              if (ss) sessions[id] = { ...ss, briefs: [] };
            }
            return {
              projectId: pr.id,
              name: pr.name,
              total: latest.total,
              open: latest.open,
              live: latest.live,
              sessions: [...rows.values()].sort((a, b) => a.registeredSeq - b.registeredSeq),
              state: { ...st, sessions, contentions, claims: {} },
            };
          }),
        });
      }
      const m = url.pathname.match(
        /^\/api\/projects\/([^/]+)(?:\/(sessions|brief|state|policy))?$/,
      );
      if (m) {
        const p = this.project(decodeURIComponent(m[1] as string));
        // The ledger as this person may read it: a private session is a redacted row for a
        // lead and absent for anyone else off its list.
        if (m[2] === "brief") return json(200, { markdown: p.brief(undefined, viewer) });
        if (m[2] === "policy") return json(200, p.sessionPolicy());
        if (m[2] === "sessions")
          return json(
            200,
            sessionList(p, viewer, see, (id) => this.privacy.isPrivate(id), {
              limit: url.searchParams.get("limit"),
              before: url.searchParams.get("before"),
              phase: url.searchParams.get("phase"),
            }),
          );
        // `?lean=1`: the state without the text of the briefs (one session's are read at its row).
        const st = p.stateFor(viewer);
        return json(200, url.searchParams.get("lean") ? leanState(st) : st);
      }
      res.writeHead(404);
      res.end();
      return false;
    } catch (err) {
      return json(err instanceof KernelError && err.code === "not_found" ? 404 : 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ---- websocket -----------------------------------------------------------------------

  private connection(ws: WebSocket, req?: IncomingMessage): void {
    let host: SessionHost | null = null;
    let link: ClientLink | null = null;
    /** The project the joined session lives in (the socket may subscribe to another). */
    let hostProject: ProjectHost | null = null;
    let projectHost: ProjectHost | null = null;
    let subscriber: ProjectSubscriber | null = null;
    let chatHost: ChatHost | null = null;
    let chatSub: ChatSubscriber | null = null;
    let userId: string | null = null;
    let lastToken: string | null = null;
    let badMessages = 0;
    let goodMessages = 0;
    /** A token on the upgrade request (`authorization` header or `?token=`) covers every message without one. */
    const connToken = req ? bearerOf(req, new URL(req.url ?? "/", "http://localhost")) : null;
    // On a database nothing is sent before what it tells is stored (store/outbox.ts).
    const out = durableSender(this.store, (data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });
    const send = (msg: OutgoingMessage) => out(JSON.stringify(msg));
    /** A message a host already wrote out once for everyone it goes to; held back the same way. */
    const sendRaw = (text: string) => out(text);
    const orgOf = (p: ProjectHost | null): string | null =>
      p ? (this.orgs.project(p.projectId)?.orgId ?? null) : null;
    /** On a server of workspaces every message is from a person who is in the workspace now. */
    const stillIn = (orgId: string | null): boolean =>
      !this.orgs.strict || (userId !== null && orgId !== null && this.orgs.isMember(userId, orgId));
    const conn: Connection = {
      userId: () => userId,
      dropOrg: (orgId, why) => {
        let dropped = false;
        if (chatHost && chatHost.orgId === orgId) {
          if (chatSub) chatHost.unsubscribe(chatSub);
          chatSub = null;
          chatHost = null;
          dropped = true;
        }
        if (host && orgOf(hostProject) === orgId) {
          if (link) host.leave(link);
          host = null;
          link = null;
          hostProject = null;
          dropped = true;
        }
        if (projectHost && orgOf(projectHost) === orgId) {
          if (subscriber) projectHost.unsubscribe(subscriber);
          subscriber = null;
          projectHost = null;
          dropped = true;
        }
        if (dropped) send({ type: "error", message: why });
      },
      dropSession: (sessionId, gone) => {
        if (!host || host.sessionId !== sessionId) return;
        // A session that was deleted lets go of everyone; one that went private, of those off its list.
        if (!gone && this.privacy.reads(userId, sessionId)) return;
        if (link && !gone) host.leave(link);
        host = null;
        link = null;
        hostProject = null;
        send({ type: "error", message: gone ?? NOW_PRIVATE });
      },
      end: () => ws.close(1008, "signed out"),
      recheck: async () => {
        const token = lastToken ?? connToken;
        if (!token || ws.readyState !== ws.OPEN) return;
        try {
          // The token's own word, and where the provider can be asked, the provider's too.
          const refused = this.refusedByDirectory(await this.auth.checkAgain(token));
          if (refused) throw refused;
        } catch (err) {
          // Only a token the sign-in itself no longer stands behind ends the socket; a
          // provider that cannot be reached just now ends nothing.
          if (!(err instanceof AuthError)) return;
          // An `unauthorized…` error is the one the web client stops re-dialling on.
          send({ type: "error", message: err.message });
          out.after(() => ws.close(1008, "signed out"));
        }
      },
    };
    this.connections.add(conn);
    /** Who this socket is told the figures of, and how it stops being told. */
    let youFor: string | null = null;
    let youOff: (() => void) | null = null;
    const youFollow = (): void => {
      if (youOff === null || youFor === userId) return;
      // The socket named another person since: it is told of that one from here on.
      youOff();
      youOff = null;
      youFor = userId;
      if (userId) youOff = this.you.attach(userId, send);
    };
    /**
     * Identity: who this message is from. A refusal is sent as an `unauthorized…` error (the
     * web client stops re-dialling on it); in oidc mode the verified person is remembered in
     * the org registry, with the memberships their groups grant, before roles are derived.
     */
    const identify = async (
      token: string | undefined,
      asserted: string | null | undefined,
      name?: string,
      enforceShared = false,
    ): Promise<Principal | null> => {
      const who = await this.auth.authenticate({
        token: token ?? connToken,
        userId: asserted,
        name,
        enforceShared,
      });
      const refused = this.refusedByDirectory(who);
      if (refused) throw refused;
      // The token this socket last showed: the one its sign-in is checked against later.
      if (who?.verified && token) lastToken = token;
      if (who?.verified) this.orgs.resolve(who);
      if (who?.verified) this.directory.seen(who, this.auth.detailsOf(who)?.subjects);
      if (who?.verified) this.seen?.stamp(who.userId);
      return who;
    };
    // Messages are handled one after another, in order, so a verification in flight for a
    // `join` finishes before the directive that follows it is looked at.
    let chain: Promise<void> = Promise.resolve();
    ws.on("message", (raw) => {
      // "Are you there": answered at once, ahead of whatever this socket is waiting behind,
      // and only by a server that serves. A client that hears nothing dials again.
      if (isBeat(raw)) {
        void this.serving().then((mine) => {
          if (ws.readyState !== ws.OPEN) return;
          if (mine) ws.send(BEAT);
          else ws.close(1013, "try again");
        });
        return;
      }
      // "Tell me what waits on me": answered for the person the socket already proved it is
      // (a join or a subscription before this), and for nobody when it has not.
      if (isYou(raw)) {
        chain = chain.then(async () => {
          if (this.closed || youOff || !userId || ws.readyState !== ws.OPEN) return;
          if (!(await this.serving())) return;
          youFor = userId;
          youOff = this.you.attach(userId, send);
        });
        return;
      }
      chain = chain.then(() => handle(raw)).then(youFollow);
    });
    // A frame past the size limit (or any other protocol error) closes the socket; nothing to do.
    ws.on("error", () => {});
    const handle = async (raw: RawData): Promise<void> => {
      if (this.closed) return;
      if (!(await this.serving())) {
        // Another process serves the store now: this socket reconnects and finds it.
        ws.close(1013, "try again");
        return;
      }
      let msg: AnyClientMessage;
      try {
        msg = AnyClientMessageSchema.parse(JSON.parse(raw.toString()));
      } catch (err) {
        badMessages += 1;
        send({ type: "error", message: schemaSentence(err) });
        // A socket that never said anything the protocol knows is not a client.
        if (goodMessages === 0 && badMessages >= MAX_BAD_MESSAGES)
          out.after(() => ws.close(1008, "bad messages"));
        return;
      }
      goodMessages += 1;
      try {
        // Joining and subscribing decide by membership: read it fresh where it is shared.
        if (
          msg.type === "join" ||
          msg.type === "project.subscribe" ||
          msg.type === "chat.subscribe"
        )
          await this.freshen(this.orgs.strict);
        if (msg.type === "join") {
          let who: Principal | null;
          try {
            who = await identify(msg.token, msg.userId ?? msg.actor.id, msg.actor.name, true);
          } catch (err) {
            send({
              type: "error",
              message: err instanceof AuthError ? err.message : "unauthorized",
            });
            out.after(() => ws.close());
            return;
          }
          if (host && link) host.leave(link);
          // oidc: the actor is who the token says, by the server's hand, not the client's.
          const actor = who?.verified
            ? { ...msg.actor, id: who.userId, name: who.name ?? msg.actor.name }
            : msg.actor;
          userId = msg.userId ?? actor.id;
          const pid = msg.projectId ?? this.projectOfSession(msg.sessionId);
          await this.admit(who ? userId : null, pid, msg.sessionId);
          // A private session, or an id its maker reserved for one, is no session at all to
          // a person off its list.
          const priv = this.privacy.record(msg.sessionId);
          if (priv && (priv.projectId !== pid || !this.privacy.reads(userId, msg.sessionId)))
            throw new KernelError("not_found", `unknown session ${msg.sessionId}`);
          projectHost = this.project(pid);
          hostProject = projectHost;
          this.ensureLedgerRole(projectHost, userId);
          const ref = this.orgs.project(pid);
          const existing = projectHost.hosts.get(msg.sessionId);
          // A person who reads a project (its team is not theirs) opens its sessions and
          // starts none.
          if (!existing && !projectHost.state().sessions[msg.sessionId])
            this.admitNewSession(userId, pid);
          const ownerForNew = existing ? null : userId;
          host = projectHost.session(msg.sessionId, {
            title: msg.title ?? msg.sessionId,
            ownerId: ownerForNew,
            ownerName: this.orgs.user(userId)?.name ?? actor.name,
            // Used only when this join makes the session: an existing one keeps its policy.
            policy: msg.policy,
          });
          const sessionOwner = host.session.state().ownerId;
          const derived = ref ? this.orgs.sessionRole(userId, ref, sessionOwner) : null;
          link = {
            actor,
            branch: msg.branch,
            status: "",
            send,
            sendRaw,
            deltas: msg.presence === "delta",
          };
          host.joinWithRole(link, derived, msg.sinceSeq, msg.attempt ?? 0);
          return;
        }
        if (msg.type === "project.subscribe") {
          const who = await identify(msg.token, msg.userId ?? userId);
          await this.admit(who?.userId ?? null, msg.projectId);
          if (subscriber && projectHost) projectHost.unsubscribe(subscriber);
          projectHost = this.project(msg.projectId);
          userId = msg.userId ?? userId;
          this.ensureLedgerRole(projectHost, userId);
          subscriber = { userId, send, sendRaw, tail: msg.tail };
          projectHost.subscribe(subscriber);
          return;
        }
        if (msg.type === "project.unsubscribe") {
          if (subscriber && projectHost) projectHost.unsubscribe(subscriber);
          subscriber = null;
          return;
        }
        if (msg.type === "chat.subscribe") {
          const who = await identify(msg.token, msg.userId, msg.name);
          if (this.orgs.strict && (!who || !this.orgs.isMember(msg.userId, msg.orgId)))
            throw new KernelError("not_found", `unknown organisation ${msg.orgId}`);
          if (chatSub && chatHost) chatHost.unsubscribe(chatSub);
          userId = msg.userId;
          if (msg.name && !this.orgs.user(msg.userId))
            this.names.set(msg.userId, msg.name.slice(0, 80));
          chatHost = this.chat(msg.orgId);
          chatSub = { userId, send, sendRaw };
          chatHost.subscribe(chatSub);
          return;
        }
        if (msg.type === "chat.unsubscribe") {
          if (chatSub && chatHost) chatHost.unsubscribe(chatSub);
          chatSub = null;
          return;
        }
        if (isChatMessage(msg)) {
          if (!chatHost) throw new KernelError("invalid", "subscribe to an organisation first");
          if (!stillIn(chatHost.orgId)) {
            conn.dropOrg(chatHost.orgId, NO_LONGER_IN);
            return;
          }
          const me = userId ?? "anonymous";
          const chat = chatHost.chat;
          // A private session's agent is brought into a group by a person on its list.
          const brings =
            msg.type === "chat.create" ? msg.members : msg.type === "chat.add" ? [msg.member] : [];
          for (const m of brings)
            if (m.kind === "agent" && !this.privacy.reads(me, m.sessionId))
              throw new KernelError("not_found", `unknown session ${m.sessionId}`);
          switch (msg.type) {
            case "chat.create":
              chat.createGroup(me, {
                name: msg.name,
                scope: msg.scope,
                purpose: msg.purpose,
                members: msg.members,
              });
              break;
            case "chat.add":
              chat.addMember(me, msg.groupId, msg.member);
              break;
            case "chat.remove":
              chat.removeMember(me, msg.groupId, msg.member);
              break;
            case "chat.rename":
              chat.rename(me, msg.groupId, msg.name, msg.purpose);
              break;
            case "chat.say":
              chat.post(me, msg.groupId, msg.text, msg.replyTo);
              break;
            case "chat.read":
              chat.read(me, msg.groupId);
              break;
            // The council (docs/19_council.md): the log records it here; the rounds run in
            // the council host.
            case "chat.council.convene":
              this.admitCouncil(chatHost, me, msg.members.length);
              chat.convene(me, msg.groupId, {
                task: msg.task,
                members: msg.members,
                ...(msg.chair ? { chair: msg.chair } : {}),
                rounds: msg.rounds,
                discussionRounds: msg.discussionRounds,
                // A workspace on its own key spends its own money: a council there has a
                // ceiling even when the convener named none.
                budget:
                  msg.budget ??
                  (this.models.keyed(chatHost.orgId) ? DEFAULT_KEYED_COUNCIL_BUDGET : null),
              });
              break;
            case "chat.council.instruct":
              chat.instruct(me, msg.councilId, msg.profileId, msg.text);
              break;
            case "chat.council.end":
              chat.endCouncil(me, msg.councilId, msg.summary);
              break;
            case "chat.role":
              chat.setRole(me, msg.groupId, msg.userId, msg.role);
              break;
            case "chat.check":
              send({ type: "chat.name", name: msg.name, free: chat.nameFree(msg.name) });
              break;
          }
          return;
        }
        if (isProjectMessage(msg)) {
          if (!projectHost) throw new KernelError("invalid", "subscribe to a project first");
          if (!stillIn(orgOf(projectHost))) {
            const gone = orgOf(projectHost);
            if (gone) conn.dropOrg(gone, NO_LONGER_IN);
            return;
          }
          // Authority in the project follows the person's role as it is now.
          if (this.orgs.strict) this.ensureLedgerRole(projectHost, userId);
          const me = userId ?? "anonymous";
          if ("sessionId" in msg && msg.sessionId && !this.privacy.reads(me, msg.sessionId))
            throw new KernelError("not_found", `unknown session ${msg.sessionId}`);
          switch (msg.type) {
            case "claim":
              projectHost.claimFor(me, msg.sessionId, msg.resource, msg.mode, msg.reason);
              break;
            case "release":
              projectHost.releaseFor(me, msg.sessionId, msg.claimId);
              break;
            case "project.directive":
              projectHost.project.directive(me, msg.input, msg.targets);
              break;
            case "project.withdraw":
              projectHost.project.withdrawDirective(me, msg.directiveId);
              break;
            case "fleet.resolve":
              projectHost.project.resolveContention(
                me,
                msg.contentionId,
                msg.winnerSessionId,
                msg.note,
              );
              break;
            case "fleet.brief":
              send({ type: "fleet.brief", markdown: projectHost.brief(undefined, userId) });
              break;
            case "project.note":
              projectHost.project.note(me, msg.text);
              break;
            case "project.crew":
              projectHost.project.crew(me, msg.sessionId, msg.crew);
              break;
            case "project.policy":
              projectHost.project.setPolicy(me, msg.policy);
              break;
            case "session.create":
              await this.admit(me, projectHost.projectId, msg.sessionId);
              if (!projectHost.state().sessions[msg.sessionId])
                this.admitNewSession(me, projectHost.projectId);
              projectHost.session(msg.sessionId, {
                title: msg.title,
                ownerId: me,
                ownerName: this.orgs.user(me)?.name ?? this.names.get(me),
                policy: msg.policy,
              });
              break;
          }
          return;
        }
        if (!host || !link) {
          send({ type: "error", message: "join first" });
          return;
        }
        if (!stillIn(orgOf(hostProject))) {
          const gone = orgOf(hostProject);
          if (gone) conn.dropOrg(gone, NO_LONGER_IN);
          return;
        }
        if (!this.privacy.reads(userId, host.sessionId)) {
          conn.dropSession(host.sessionId);
          return;
        }
        host.handle(link, msg);
      } catch (err) {
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      }
    };
    ws.on("close", () => {
      this.connections.delete(conn);
      youOff?.();
      youOff = null;
      if (host && link) host.leave(link);
      if (subscriber && projectHost) projectHost.unsubscribe(subscriber);
      if (chatSub && chatHost) chatHost.unsubscribe(chatSub);
    });
  }
}

/** What an agent is on, as a picker prints it: one line, no host markers (`DONE`, a council's step prefix). */
function doingLine(text: string | null): string | null {
  if (!text) return null;
  const line = plainStepText(text.replace(/^(DONE|continuing):?\s*/i, ""))
    .split("\n")[0]
    ?.trim();
  return line || null;
}

function isChatMessage(m: AnyClientMessage): m is ChatClientMessage {
  return CHAT_MESSAGE_TYPES.has(m.type);
}

function isProjectMessage(m: AnyClientMessage): m is ProjectClientMessage {
  return [
    "claim",
    "release",
    "project.directive",
    "project.withdraw",
    "fleet.resolve",
    "fleet.brief",
    "project.note",
    "project.crew",
    "project.policy",
    "session.create",
    "project.subscribe",
    "project.unsubscribe",
  ].includes(m.type);
}

/** A JSON reply with the CORS header the web app's dev server and the shells rely on. */
function jsonOn(res: ServerResponse): (code: number, body: unknown) => boolean {
  return (code, body) => {
    if (res.headersSent) return true;
    res.writeHead(code, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      // A body that was refused for its size: the connection is not kept for another request.
      ...(code === 413 ? { connection: "close" } : {}),
    });
    res.end(JSON.stringify(body));
    return true;
  };
}

/** The notification tags a session event settles: the thing behind them is no longer waiting. */
function settledTags(
  st: { approvals: Record<string, { status: string }>; plans: Record<string, { status: string }> },
  e: SessionEvent,
): string[] {
  switch (e.kind) {
    case "approval.voted":
      return st.approvals[e.payload.approvalId]?.status === "pending"
        ? []
        : [`approval:${e.payload.approvalId}`];
    case "handoff.accepted":
    case "handoff.declined":
      return [`handoff:${e.payload.handoffId}`];
    // An expiry is settled by the notifier itself, which first tells the people it waited on.
    case "plan.decided":
      return [`plan:${e.payload.planId}`];
    case "plan.rated":
      // A rating can decide the plan by policy; once it is no longer proposed, the item is settled.
      return st.plans[e.payload.planId]?.status === "proposed" ? [] : [`plan:${e.payload.planId}`];
    default:
      return [];
  }
}
