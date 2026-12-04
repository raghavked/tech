/** The read-only HTTP API of the Henosis server, plus a small fetch hook. */
import type { ChatScope, ChatState, Council, CouncilStatus } from "@henosis/chat";
import type {
  AgentProfile,
  AgentProfileInput,
  ProjectEvent,
  ProjectState,
  SessionSummary,
  SharedAgentInput,
  TeamTheme,
} from "@henosis/fleet";
import type { SessionStatus } from "@henosis/kernel";
import type { CuratorReport, EntryRecord, MemoryConflict } from "@henosis/memory";
import type {
  GlanceGate,
  GlanceReport,
  GlanceVoteInput,
  GlanceVoteResult,
  SessionPolicy,
  UsageQuery,
  UsageReport,
} from "@henosis/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { busyRefusal, fetchRead, noteAnswered, noteBusy } from "./busy.js";
import { copy } from "./copy.js";
import { authHeaders, getIdentity } from "./identity.js";
import { apiUrl } from "./shell.js";

export interface ProjectRef {
  orgId: string;
  orgName: string;
  teamId: string;
  teamName: string;
  projectId: string;
  name: string;
  /** What the person may do in the project's sessions. `observer` reads and starts none. */
  role?: string;
}

export interface Me {
  user: { id: string; name: string } | null;
  projects: ProjectRef[];
  /** team-theme: the teams whose look this user may change (a lead or manager of them). */
  styles?: string[];
  /** `workspaces`: people make their own workspace here; `shared` (or absent): one org. */
  tenancy?: "shared" | "workspaces";
}

/** What a workspace's agents run on, as Settings and the notice under the top row read it. */
export interface WorkspaceModel {
  /** The workspace's default provider; Anthropic's row while it connected none. */
  provider: ProviderId;
  connected: boolean;
  last4: string | null;
  addedBy: string | null;
  addedByName: string | null;
  addedAt: string | null;
  /** The default model the admin picked; empty for the provider's default. */
  model: string;
  status: "ok" | "refused" | "unreadable" | "none";
  checkedAt: string | null;
  /** `workspace`: its own key. `server`: the server owner's model. `demo`: the scripted stand-in. */
  source: "workspace" | "server" | "demo";
  /** The model id the agents run on right now. */
  running: string;
  defaultModel: string;
  canManage: boolean;
  /** Whether this server can keep keys at all. */
  storage: boolean;
  /** Provider calls are switched off on the server: a key is kept, but nobody checked it. */
  offline?: boolean;
}

/** A provider a workspace can connect a key for; `custom` is its own OpenAI-compatible endpoint. */
export type ProviderId = "anthropic" | "openai" | "google" | "custom";

/** What a piece of work runs on: a connected provider, the server owner's model, or the demo. */
export interface RunsOn {
  provider: ProviderId | "server" | "demo";
  label: string;
  model: string;
}

/** One provider of a workspace (packages/server/src/providersApi.ts): never the key. */
export interface ProviderView {
  provider: ProviderId;
  /** The provider's name; a custom endpoint's is the one its workspace gave it. */
  label: string;
  connected: boolean;
  /** For the workspace's admins: which key it is and who connected it. */
  last4: string | null;
  addedBy: string | null;
  addedByName: string | null;
  addedAt: string | null;
  /** The default model picked for the provider; empty for none. */
  model: string;
  /** The provider's own default where the server knows one (Anthropic); null elsewhere. */
  defaultModel: string | null;
  /** Connected, but nothing runs on it until a default model is picked. */
  needsModel: boolean;
  status: "ok" | "refused" | "unreadable" | "none";
  checkedAt: string | null;
  /** A custom endpoint's address, for the admins. */
  baseUrl: string | null;
  isDefault: boolean;
}

export interface ProvidersView {
  providers: ProviderView[];
  defaultProvider: ProviderId | null;
  source: "workspace" | "server" | "demo";
  running: RunsOn;
  canManage: boolean;
  storage: boolean;
  offline: boolean;
  /** Whether a custom endpoint may be plain http or on a private network on this server. */
  privateEndpoints: boolean;
  /** A check that did not pass: what the provider said, in a sentence. */
  error?: string;
  reason?: string;
}

export interface Workspace {
  id: string;
  name: string;
  role: "admin" | "member" | null;
  teams: { id: string; name: string; projects: { id: string; name: string }[] }[];
  members: number;
  model: WorkspaceModel;
}

export interface WorkspacesResponse {
  tenancy: "shared" | "workspaces";
  canCreate: boolean;
  workspaces: Workspace[];
}

export interface WorkspaceMember {
  id: string;
  name: string;
  email: string | null;
  role: "admin" | "member";
}

export interface WorkspaceInvite {
  id: string;
  orgId: string;
  role: "admin" | "member";
  email: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  uses: number;
  state: "open" | "used" | "expired" | "revoked";
}

/** One page of a workspace's members, as the server filtered them. */
export interface WorkspaceMembers {
  members: WorkspaceMember[];
  /** People in the workspace, people the filter kept, and admins in all (absent on older servers). */
  total?: number;
  matched?: number;
  admins?: number;
  offset?: number;
  next?: number | null;
  /** The newest few open invitations, and how many are open in all (absent on older servers). */
  invites: WorkspaceInvite[];
  invitesOpen?: number;
  canManage: boolean;
}

/** One page of a workspace's invitations, as the server filtered them. */
export interface WorkspaceInvites {
  invites: WorkspaceInvite[];
  total?: number;
  matched?: number;
  offset?: number;
  next?: number | null;
}

/** Which page of the members a request is about: the filter and the place in the list. */
export interface MembersQuery {
  q?: string;
  role?: "admin" | "member";
  offset?: number;
  limit?: number;
}

function membersQuery(q: MembersQuery = {}): string {
  const p = new URLSearchParams();
  if (q.q?.trim()) p.set("q", q.q.trim());
  if (q.role) p.set("role", q.role);
  if (q.offset) p.set("offset", String(q.offset));
  if (q.limit) p.set("limit", String(q.limit));
  const qs = p.toString();
  return qs ? `&${qs}` : "";
}

/** GET /api/invites/:token: where an invitation link leads. */
export interface InviteLookup {
  workspace: { id: string; name: string };
  role: "admin" | "member";
  state: WorkspaceInvite["state"];
  email: string | null;
  expiresAt: string;
  invitedBy: string | null;
  /** The person asking is already in the workspace. */
  member: boolean;
  /**
   * Whether the person asking can accept it: false when it is addressed to an email their
   * sign-in did not prove. Absent on an older server, which is read as true.
   */
  forYou?: boolean;
}

/** team-theme: how a team looks; the zod shape lives in @henosis/fleet (identity.ts). */
export type { TeamTheme };
export interface TeamThemeResponse {
  teamId: string;
  name: string;
  theme: TeamTheme | null;
}

export interface Person {
  id: string;
  name: string;
  role: string;
  online: boolean;
  driving: boolean;
}
export type SessionRow = SessionSummary & {
  live: SessionStatus | null;
  people: Person[];
  /** Working, waiting on a person, or at rest; absent on an older server. */
  phase?: "working" | "waiting" | "rested";
  /** On a row made from the rail's summary: the turn it is on and the approvals it waits on. */
  turn?: number;
  pending?: number;
  /** A private session (docs/07): its owner and the people it names read it. */
  private?: boolean;
  /** Private, and the reader is a lead off its list: the row is that it exists and what it spends. */
  hidden?: boolean;
};

/** The aside's "At this scope" figures (packages/server/src/memoryQuery.ts `MemoryStats`). */
export interface MemoryStats {
  entries: number;
  openConflicts: number;
  retracted: number;
  readInLastHour: number;
  oldestStillRead: { id: string; key: string | null; seq: number; at: number } | null;
  readersInLastHour: number;
  now: number;
}

/** A page of a project's sessions, oldest first (packages/server/src/railApi.ts `SessionPage`). */
export interface SessionPage {
  rows: SessionRow[];
  /** Sessions the person may see here, whatever the page: all of them, the open, the live. */
  total: number;
  open: number;
  live: number;
  /** `before` for the page of older sessions, or null when this page starts at the first. */
  prev: number | null;
}

export interface MemoryFeed {
  orgId: string;
  seq: number;
  entries: EntryRecord[];
  /** With `limit`: how many entries match in all, and `before` for the page of older ones. */
  total?: number;
  prev?: number | null;
  conflicts: MemoryConflict[];
  compactions: {
    scopeKey: string;
    level: number;
    summaryId: string;
    folded: number;
    seq: number;
  }[];
  stats: MemoryStats;
}

/** Optional filters on the memory feed; see packages/server/src/memoryQuery.ts. */
export interface MemoryQuery {
  level?: "org" | "team" | "project";
  team?: string;
  project?: string;
  /** Comma-separated entry statuses. */
  status?: string;
  q?: string;
  /** A page: at most this many entries, the newest; `before` (an entry's seq) for older ones. */
  limit?: number;
  before?: number;
}

/**
 * One sentence at three distances (toast, OS banner, inbox row): `who · verb · what` with the
 * mono part in `code`, a `body` that says where and what it means for you, a `tag` so a repeat
 * replaces, the client `route` beside the deep `link`, and the `age` when listed. The grammar
 * fields are optional for an older server, which sends `title` and `body` only.
 */
export interface Notification {
  id: string;
  userId: string;
  kind:
    | "approval"
    | "handoff"
    | "contention"
    | "done"
    | "blocked"
    | "plan"
    | "mention"
    | "joined"
    | "search"
    /** A skill drafted from a session, raised to the project's leads (docs/22_skills.md). */
    | "skill"
    /** A benchmark made from recurring work, raised to the leads (docs/27_benchmarks.md). */
    | "benchmark"
    /** The desk (docs/25_desk_and_followups.md): a question for you, an answer, a reminder. */
    | "question"
    | "answer"
    | "followup";
  title: string;
  body: string;
  who?: string;
  verb?: string;
  what?: string;
  code?: string;
  /** henosis://p/<project>/s/<session>, or henosis://c/<org>/<group> for a mention */
  link: string;
  route?: string;
  tag?: string;
  /** The approvalId, handoffId, contentionId, planId or messageId behind the item, when there is one to act on. */
  ref?: string;
  /** An approval under a release gate: Approve carries a 1..5 rating. */
  ratings?: boolean;
  at: number;
  age?: number;
  read: boolean;
}

/**
 * A council as the rail shows it (docs/19_council.md): one row per council in a group of
 * GET /api/chat/:org/unread, with the models' count and the label of where it stands.
 */
export interface CouncilRailRow {
  councilId: string;
  task: string;
  models: number;
  status: CouncilStatus;
  label: string;
  lastSeq: number;
}

/** One row of GET /api/chat/:org/unread: a group the person belongs to and what is new in it. */
export interface ChatGroupRow {
  groupId: string;
  name: string;
  purpose: string;
  scope: ChatScope;
  members: number;
  lastSeq: number;
  unread: number;
  /** The councils convened in the group, most recently active first (absent on older servers). */
  councils?: CouncilRailRow[];
}

/**
 * A member model as the convene sheet lists it: a person's agent or a shared team agent
 * (packages/fleet `AgentProfile`, trimmed to what the picker shows).
 */
export interface ModelRow {
  profileId: string;
  name: string;
  ownerId: string | null;
  provider: string;
  model: string;
  /** What it runs on in this workspace right now (absent on older servers). */
  runs?: RunsOn;
  /** The teams the owner manages: a manager's agent, which chairs by default (absent on older servers). */
  manages?: string[];
}

/**
 * A member model (docs/19_council.md) as the server answers it: the profile from users.json
 * or agents.json with its defaults filled in, plus the model id it runs on.
 */
export type AgentRow = AgentProfile & { modelName: string };

/** GET /api/agents?user=U: the person's own agent and what the server offers around it. */
export interface AgentsResponse {
  /** Null when no person was named. */
  mine: AgentRow | null;
  /** The person manages a team, so their persona defaults to the chair's. */
  manager: boolean;
  chairPersona: string;
  shared: AgentRow[];
  /** The orgs whose shared agents the person may edit (Settings, "Team agents"). */
  leads: string[];
  providers: {
    scripted: boolean;
    claude: boolean;
    openai?: boolean;
    google?: boolean;
    custom?: boolean;
  };
  /** The person's workspaces that run on their own key, with the model their agents run on. */
  keyed?: { orgId: string; model: string }[];
  /**
   * The person's workspaces that brought keys: the providers a profile may name there, each
   * with its name and default model, and which one is the workspace's default.
   */
  workspaces?: {
    orgId: string;
    name: string;
    default: RunsOn["provider"];
    providers: {
      provider: AgentProfile["provider"];
      key: ProviderId;
      label: string;
      model: string;
    }[];
  }[];
  tools: { name: string; risk: string }[];
}

/** GET /api/agents/:org: the org's shared team agents and whether this person may edit them. */
export interface OrgAgentsResponse {
  orgId: string;
  agents: AgentRow[];
  canEdit: boolean;
}

/** GET /api/chat/:org/directory: who and which agents a group can be made of. */
export interface ChatDirectoryListing {
  /**
   * Each person with the member model they bring to a council and the model it runs on, and
   * the teams they are in (absent on older servers), which say whose manager's agent chairs.
   */
  people: { id: string; name: string; teams?: string[]; agent?: AgentRow }[];
  agents: {
    projectId: string;
    projectName: string;
    sessionId: string;
    title: string;
    ownerId: string;
    live: SessionStatus | null;
    /** What it is on (its goal or last summary), for the pickers; absent on older servers. */
    doing?: string | null;
    /** Tokens spent so far, for the pickers' spend figure; absent on older servers. */
    tokens?: number;
    crew?: string | null;
  }[];
  /** The member models a council can convene (absent on a server without profiles). */
  models?: ModelRow[];
  /**
   * The lists are pages. How many people, agents and models the filter kept, and how many
   * people and agents the workspace has whatever the filter says (absent on older servers,
   * which sent everything).
   */
  peopleTotal?: number;
  agentsTotal?: number;
  modelsTotal?: number;
  peopleInAll?: number;
  agentsInAll?: number;
  modelsInAll?: number;
  /**
   * For the convene sheet: the asker's own member model and the chair the sheet proposes
   * (their manager's agent, else their own), whatever page of the models they are on
   * (absent on older servers).
   */
  convene?: { mine: ModelRow | null; chair: ModelRow | null };
}

/** What a page of the directory is asked for. */
export interface DirectoryQuery {
  /** Filters people, agents and models by name. */
  q?: string;
  limit?: number;
  /** People and agents the page must be able to name, wherever in the lists they are. */
  ids?: readonly string[];
  sessions?: readonly string[];
}

/** The wire shape: the people and agents asked for by id ride beside the pages. */
interface DirectoryWire extends ChatDirectoryListing {
  named?: ChatDirectoryListing["people"];
  live?: ChatDirectoryListing["agents"];
}

/** A page of the directory with the rows asked for by id folded in, each once. */
export function foldDirectory(wire: DirectoryWire): ChatDirectoryListing {
  const { named = [], live = [], ...page } = wire;
  const people = [...page.people];
  for (const p of named) if (!people.some((x) => x.id === p.id)) people.push(p);
  const agents = [...page.agents];
  for (const a of live) if (!agents.some((x) => x.sessionId === a.sessionId)) agents.push(a);
  return { ...page, people, agents };
}

/**
 * A team's page in one answer (GET /api/teams/:team/board): each project with its live and
 * latest sessions, and its state cut to the people, what is contended and those sessions.
 */
export interface TeamBoard {
  teamId: string;
  projects: {
    projectId: string;
    name: string;
    total: number;
    open: number;
    live: number;
    sessions: SessionRow[];
    state: ProjectState;
  }[];
}

/**
 * GET /api/chat/:org/councils/:id: the council as the log folds it, plus where the chair's
 * plan lives (the council session the host opened, under `plan` with the plan's id and
 * status), null until the plan is proposed.
 */
export interface CouncilLookup {
  council?: Council;
  plan?: { projectId: string; sessionId: string; planId: string; status: string } | null;
  session?: { projectId: string; sessionId: string } | null;
}

export type {
  AgentProfile,
  AgentProfileInput,
  CuratorReport,
  EntryRecord,
  GlanceGate,
  GlanceReport,
  GlanceVoteInput,
  GlanceVoteResult,
  MemoryConflict,
  ProjectState,
  SharedAgentInput,
  UsageQuery,
  UsageReport,
};

/** A write with the person's bearer token (dev: the shared token; oidc: the ID token). */
async function putJson<T>(url: string, body: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...authHeaders(),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(apiUrl(url), { method: "PUT", headers, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; reason?: string };
  if (res.status === 503) throw await busyWrite(res, data);
  if (!res.ok)
    // `reason` names what kind of refusal it was, where the server says (a key, an address).
    throw Object.assign(new Error(data.error ?? `${res.status} ${res.statusText}`), {
      reason: data.reason,
    });
  return data;
}

/** A write (POST, PUT, DELETE) that answers JSON; the server's `error` sentence is the thrown message. */
export async function sendJson<T>(
  method: "POST" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method,
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...authHeaders(),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).catch((err: unknown) => {
    // No answer at all (the network is down, the server is gone): say so in our own words.
    throw err instanceof TypeError ? new Error(copy.workspace.unreachable) : err;
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; reason?: string };
  if (res.status === 503) throw await busyWrite(res, data);
  if (!res.ok)
    // `reason` names what kind of refusal it was, where the server says (a key, an address).
    throw Object.assign(new Error(data.error ?? `${res.status} ${res.statusText}`), {
      reason: data.reason,
    });
  return data;
}

/**
 * A read the server answered with something other than success. `status` says which, so a
 * page can tell "this does not exist" (404) from "the server is having a bad moment" (500);
 * a read that got no answer at all throws the browser's own TypeError instead.
 */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** The HTTP status behind a failed read, or null when there was no answer (or no failure). */
export function statusOf(err: unknown): number | null {
  return err instanceof HttpError ? err.status : null;
}

/**
 * A write that met a server which is loading or has lost its database: the busy line goes up
 * (busy.ts) and the write fails with a sentence. It is not sent again, since the server may
 * still carry it out.
 */
async function busyWrite(res: Response, body: unknown): Promise<Error> {
  await noteBusy(res, body);
  return new HttpError(503, busyRefusal(body));
}

export async function getJson<T>(url: string): Promise<T> {
  // `apiUrl` is a no-op in a browser; the desktop shell's bundled client prefixes its server.
  // Identity: the token rides along (the ID token in oidc mode; the server checks `?user=` against it).
  // A server that says it is busy (503) is waited out and asked again (busy.ts `fetchRead`).
  const res = await fetchRead(apiUrl(url), {
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (res.status === 503) throw new HttpError(503, copy.scale.busy.gaveUp);
  if (!res.ok) throw new HttpError(res.status, `${res.status} ${res.statusText} for ${url}`);
  return (await res.json()) as T;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...authHeaders() },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (res.status === 503) throw await busyWrite(res, data);
  if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText} for ${url}`);
  noteAnswered();
  return data;
}

/** `/api/workspaces/<org>[/rest]?user=<id>`: the person rides along for a dev-mode server. */
const wsPath = (userId: string, org?: string, rest = "") =>
  `/api/workspaces${org ? `/${encodeURIComponent(org)}` : ""}${rest}?user=${encodeURIComponent(userId)}`;

export const api = {
  me: (userId: string) => getJson<Me>(`/api/me?user=${encodeURIComponent(userId)}`),
  /** Workspaces (packages/server/src/workspaceApi.ts): the person's own, with what each runs on. */
  workspaces: (userId: string) => getJson<WorkspacesResponse>(wsPath(userId)),
  /** `as` is the person's display name, for a server that has only their id (dev mode). */
  createWorkspace: (userId: string, name: string, as: string) =>
    sendJson<{ workspace: Workspace }>("POST", `${wsPath(userId)}&name=${encodeURIComponent(as)}`, {
      name,
    }),
  renameWorkspace: (userId: string, org: string, name: string) =>
    sendJson<{ workspace: Workspace }>("PUT", wsPath(userId, org), { name }),
  /** A page of the members; the server filters by name, address or id and by role. */
  workspaceMembers: (userId: string, org: string, page: MembersQuery = {}) =>
    getJson<WorkspaceMembers>(`${wsPath(userId, org, "/members")}${membersQuery(page)}`),
  /** A change answers the page the person is looking at, so `page` rides along. */
  setWorkspaceRole: (
    userId: string,
    org: string,
    member: string,
    role: "admin" | "member",
    page: MembersQuery = {},
  ) =>
    sendJson<WorkspaceMembers>(
      "PUT",
      `${wsPath(userId, org, `/members/${encodeURIComponent(member)}`)}${membersQuery(page)}`,
      { role },
    ),
  removeWorkspaceMember: (userId: string, org: string, member: string, page: MembersQuery = {}) =>
    sendJson<WorkspaceMembers | { left: true }>(
      "DELETE",
      `${wsPath(userId, org, `/members/${encodeURIComponent(member)}`)}${membersQuery(page)}`,
    ),
  /** An invitation link; the token is answered once, here. */
  createInvite: (
    userId: string,
    org: string,
    opts: { role?: "admin" | "member"; email?: string } = {},
  ) =>
    sendJson<{ invite: WorkspaceInvite; token: string }>(
      "POST",
      wsPath(userId, org, "/invites"),
      opts,
    ),
  /** A page of the open invitations; the server filters by address, role or id. */
  workspaceInvites: (userId: string, org: string, page: MembersQuery = {}) =>
    getJson<WorkspaceInvites>(`${wsPath(userId, org, "/invites")}&state=open${membersQuery(page)}`),
  /** Withdrawing answers the page the admin is looking at, so `page` rides along. */
  revokeInvite: (userId: string, org: string, inviteId: string, page: MembersQuery = {}) =>
    sendJson<WorkspaceInvites>(
      "DELETE",
      `${wsPath(userId, org, `/invites/${encodeURIComponent(inviteId)}`)}&state=open${membersQuery(page)}`,
    ),
  addProject: (userId: string, org: string, name: string, teamId?: string) =>
    sendJson<{ workspace: Workspace }>("POST", wsPath(userId, org, "/projects"), {
      name,
      ...(teamId ? { teamId } : {}),
    }),
  addTeam: (userId: string, org: string, name: string) =>
    sendJson<{ workspace: Workspace }>("POST", wsPath(userId, org, "/teams"), { name }),
  /** Connect or replace the workspace's own model key, and/or pick its default model. */
  putWorkspaceModel: (userId: string, org: string, body: { key?: string; model?: string }) =>
    sendJson<{ model: WorkspaceModel }>("PUT", wsPath(userId, org, "/model"), body),
  removeWorkspaceModel: (userId: string, org: string) =>
    sendJson<{ model: WorkspaceModel }>("DELETE", wsPath(userId, org, "/model")),
  checkWorkspaceModel: (userId: string, org: string) =>
    sendJson<{ model: WorkspaceModel; error?: string }>(
      "POST",
      wsPath(userId, org, "/model/check"),
    ),
  workspaceModels: (userId: string, org: string) =>
    getJson<{ models: { id: string; name: string }[]; error?: string }>(
      wsPath(userId, org, "/models"),
    ),
  /** Model providers (packages/server/src/providersApi.ts): a workspace's keys, one per provider. */
  providers: (userId: string, org: string) =>
    getJson<ProvidersView>(wsPath(userId, org, "/providers")),
  /** Connect or replace a provider's key, pick its default model, or move the custom endpoint. */
  putProvider: (
    userId: string,
    org: string,
    provider: ProviderId,
    body: { key?: string; model?: string; baseUrl?: string; name?: string },
  ) => sendJson<ProvidersView>("PUT", wsPath(userId, org, `/providers/${provider}`), body),
  removeProvider: (userId: string, org: string, provider: ProviderId) =>
    sendJson<ProvidersView>("DELETE", wsPath(userId, org, `/providers/${provider}`)),
  checkProvider: (userId: string, org: string, provider: ProviderId) =>
    sendJson<ProvidersView>("POST", wsPath(userId, org, `/providers/${provider}/check`)),
  setDefaultProvider: (userId: string, org: string, provider: ProviderId) =>
    sendJson<ProvidersView>("PUT", wsPath(userId, org, "/providers"), { default: provider }),
  providerModels: (userId: string, org: string, provider: ProviderId) =>
    getJson<{ models: { id: string; name: string }[]; error?: string }>(
      wsPath(userId, org, `/providers/${provider}/models`),
    ),
  invite: (userId: string, token: string) =>
    getJson<InviteLookup>(
      `/api/invites/${encodeURIComponent(token)}?user=${encodeURIComponent(userId)}`,
    ),
  acceptInvite: (userId: string, token: string, as: string) =>
    sendJson<{ workspace: Workspace }>(
      "POST",
      `/api/invites/${encodeURIComponent(token)}/accept?user=${encodeURIComponent(userId)}&name=${encodeURIComponent(as)}`,
    ),
  project: (id: string) => getJson<ProjectState>(`/api/projects/${encodeURIComponent(id)}`),
  /** The same state without the text of the briefs: what a view of many projects reads. */
  projectLean: (id: string) =>
    getJson<ProjectState>(`/api/projects/${encodeURIComponent(id)}?lean=1`),
  sessions: (id: string) =>
    getJson<SessionRow[]>(`/api/projects/${encodeURIComponent(id)}/sessions`),
  /**
   * One page of a project's sessions, oldest first: the newest `limit`, or the ones made
   * before `before` (a row's `registeredSeq`). `live` keeps only the sessions that are working
   * or waiting on a person. The answer counts every session, whatever the page.
   */
  sessionsPage: (
    id: string,
    q: { limit?: number; before?: number | null; live?: boolean } = {},
  ) => {
    const p = new URLSearchParams();
    p.set("limit", String(q.limit ?? 50));
    if (q.before != null) p.set("before", String(q.before));
    if (q.live) p.set("phase", "live");
    return getJson<SessionPage>(`/api/projects/${encodeURIComponent(id)}/sessions?${p}`);
  },
  /** The ledger's events before `before`, newest page first; `prev` is the next `before`. */
  projectEvents: (id: string, before?: number, limit = 200) => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (before !== undefined) p.set("before", String(before));
    return getJson<{ events: ProjectEvent[]; prev: number | null }>(
      `/api/projects/${encodeURIComponent(id)}/events?${p}`,
    );
  },
  /** One session's row with the briefs it was given: a list's rows no longer carry their text. */
  sessionRow: (projectId: string, sessionId: string, userId: string) =>
    getJson<SessionRow>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/row?user=${encodeURIComponent(userId)}`,
    ),
  brief: (id: string) =>
    getJson<{ markdown: string }>(`/api/projects/${encodeURIComponent(id)}/brief`),
  memory: (org: string, q: MemoryQuery = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) p.set(k, String(v));
    const qs = p.toString();
    return getJson<MemoryFeed>(`/api/memory/${encodeURIComponent(org)}${qs ? `?${qs}` : ""}`);
  },
  memoryContext: (org: string, q: { team?: string; project?: string; user?: string }) => {
    const p = new URLSearchParams();
    if (q.team) p.set("team", q.team);
    if (q.project) p.set("project", q.project);
    if (q.user) p.set("user", q.user);
    return getJson<{ context: string }>(`/api/memory/${encodeURIComponent(org)}/context?${p}`);
  },
  curate: (org: string) => getJson<CuratorReport>(`/api/memory/${encodeURIComponent(org)}/curate`),
  /** memory-browser: a person keeps one side of a conflict; the loser is retracted in their name. */
  memoryKeep: (org: string, user: string, conflictId: string, winnerId: string, note = "") =>
    postJson<MemoryFeed>(
      `/api/memory/${encodeURIComponent(org)}/keep?user=${encodeURIComponent(user)}`,
      {
        conflictId,
        winnerId,
        note,
      },
    ),
  /** memory-browser: a person retracts an entry with a reason; the curator never does. */
  memoryRetract: (org: string, user: string, entryId: string, reason: string) =>
    postJson<MemoryFeed>(
      `/api/memory/${encodeURIComponent(org)}/retract?user=${encodeURIComponent(user)}`,
      { entryId, reason },
    ),
  /** settings-page: the policy new sessions in a project are created with. */
  policy: (id: string) => getJson<SessionPolicy>(`/api/projects/${encodeURIComponent(id)}/policy`),
  /** settings-page: which adapters run beside the server. */
  integrations: () => getJson<Integrations>("/api/integrations"),
  /** token-usage: totals by session, user, project and turn bucket (packages/server/src/usageApi.ts). */
  usage: (
    q: UsageQuery = {},
    page: { sessions?: number; people?: number; providerPeople?: number } = {},
  ) => {
    const p = new URLSearchParams();
    // `user` on any route says who is asking; the report's per-person filter is `owner`.
    for (const [k, v] of Object.entries(q)) if (v) p.set(k === "user" ? "owner" : k, v);
    // The two long lists are pages; a view that needs more rows than the default asks.
    if (page.sessions) p.set("sessions", String(page.sessions));
    if (page.people) p.set("people", String(page.people));
    if (page.providerPeople) p.set("providerPeople", String(page.providerPeople));
    const qs = p.toString();
    return getJson<UsageReport>(`/api/usage${qs ? `?${qs}` : ""}`);
  },
  /** team-theme: how a team looks, null when it keeps the palette. */
  teamTheme: (teamId: string) =>
    getJson<TeamThemeResponse>(`/api/teams/${encodeURIComponent(teamId)}/theme`),
  /** team-theme: set (or with null clear) a team's look; the server checks the user's role. */
  putTeamTheme: async (
    teamId: string,
    userId: string,
    theme: TeamTheme | null,
    token?: string,
  ): Promise<TeamThemeResponse> => {
    const url = `/api/teams/${encodeURIComponent(teamId)}/theme?user=${encodeURIComponent(userId)}`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...authHeaders(),
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(apiUrl(url), {
      method: "PUT",
      headers,
      body: JSON.stringify({ theme }),
    });
    const body = (await res.json().catch(() => ({}))) as TeamThemeResponse & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `${res.status} ${res.statusText}`);
    return body;
  },
  /** Member models (docs/19_council.md): the person's own agent and what the server offers around it. */
  agents: (userId: string) =>
    getJson<AgentsResponse>(`/api/agents?user=${encodeURIComponent(userId)}`),
  /** Settings, "My agent": set the person's own agent; the server fills the defaults back in. */
  putMyAgent: (userId: string, agent: AgentProfileInput, token?: string) =>
    putJson<AgentsResponse>(`/api/agents?user=${encodeURIComponent(userId)}`, { agent }, token),
  /** The org's shared team agents, and whether this person may edit them. */
  orgAgents: (orgId: string, userId: string) =>
    getJson<OrgAgentsResponse>(
      `/api/agents/${encodeURIComponent(orgId)}?user=${encodeURIComponent(userId)}`,
    ),
  /** Settings, "Team agents": a lead replaces the org's shared agents; the server checks the role. */
  putOrgAgents: (orgId: string, userId: string, agents: SharedAgentInput[], token?: string) =>
    putJson<OrgAgentsResponse>(
      `/api/agents/${encodeURIComponent(orgId)}?user=${encodeURIComponent(userId)}`,
      { agents },
      token,
    ),
  /** The session rendered as markdown (export-session); opens in a tab, `download` saves a file. */
  exportUrl: (sessionId: string, download = false) => {
    const q = new URLSearchParams();
    if (download) q.set("download", "1");
    // The browser follows this link itself and sends no header: the person rides in the
    // address, so a private session's export opens for the people on its list.
    const me = getIdentity()?.userId;
    if (me) q.set("user", me);
    const qs = q.toString();
    return `/api/sessions/${encodeURIComponent(sessionId)}/export.md${qs ? `?${qs}` : ""}`;
  },
  /** What waits on the person as three figures, each with a mark that moves when it changes (you.ts). */
  you: (user: string) =>
    getJson<{
      inbox: number;
      glance: number;
      chat: number;
      marks: { inbox: string; glance: string; chat: string };
    }>(`/api/you?user=${encodeURIComponent(user)}`),
  notifications: (user: string) =>
    getJson<{ notifications: Notification[] }>(
      `/api/notifications?user=${encodeURIComponent(user)}`,
    ),
  /**
   * The glance (widgets, mobile-rail): the one needs-you number, the top gate with its quorum,
   * the agents running and the tokens today, in one call for a widget's timeline, the
   * menu-bar panel (views/Glance.tsx) and the phone's Approvals tab.
   */
  glance: (user: string) => getJson<GlanceReport>(`/api/glance?user=${encodeURIComponent(user)}`),
  /**
   * Approve or Deny from a widget: the same vote as in the session. A plain approve under a
   * release gate sends `DEFAULT_RATING`; the answer carries the glance after the vote.
   */
  glanceVote: (user: string, input: GlanceVoteInput) =>
    postJson<GlanceVoteResult>(`/api/glance/vote?user=${encodeURIComponent(user)}`, input),
  /** Groups and chats: the folded state of an org's chat, a person's unread rows, the pickers. */
  chat: (org: string) => getJson<ChatState>(`/api/chat/${encodeURIComponent(org)}`),
  chatUnread: (org: string, user: string) =>
    getJson<{ total: number; groups: ChatGroupRow[] }>(
      `/api/chat/${encodeURIComponent(org)}/unread?user=${encodeURIComponent(user)}`,
    ),
  /** A page of who and which agents a group can be made of; the server filters and counts. */
  chatDirectory: (org: string, query: DirectoryQuery = {}) => {
    const p = new URLSearchParams();
    if (query.q?.trim()) p.set("q", query.q.trim());
    if (query.limit) p.set("limit", String(query.limit));
    if (query.ids?.length) p.set("ids", query.ids.slice(0, 200).join(","));
    if (query.sessions?.length) p.set("sessions", query.sessions.slice(0, 200).join(","));
    const qs = p.toString();
    return getJson<DirectoryWire>(
      `/api/chat/${encodeURIComponent(org)}/directory${qs ? `?${qs}` : ""}`,
    ).then(foldDirectory);
  },
  /** A team's projects for its manager's page: one request, whatever the team's size. */
  teamBoard: (teamId: string, recent?: number) =>
    getJson<TeamBoard>(
      `/api/teams/${encodeURIComponent(teamId)}/board${recent ? `?recent=${recent}` : ""}`,
    ),
  /** The council (docs/19_council.md): where the chair's plan is, for the ratings. */
  council: (org: string, councilId: string) =>
    getJson<CouncilLookup>(
      `/api/chat/${encodeURIComponent(org)}/councils/${encodeURIComponent(councilId)}`,
    ),
  markRead: async (user: string, ids: string[]): Promise<void> => {
    const res = await fetch(`/api/notifications?user=${encodeURIComponent(user)}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ read: ids }),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for /api/notifications`);
  },
};

/** Mark notifications read for a user; failures are the caller's to ignore. */
export async function markNotificationsRead(userId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const res = await fetch(`/api/notifications?user=${encodeURIComponent(userId)}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify({ read: ids }),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} marking notifications read`);
}

// Deep links (henosis://p/<project>/s/<session>, henosis://inbox) are parsed in links.ts; this
// re-export keeps the name the views already import.
export { routeOfLink } from "./links.js";

/** settings-page: which adapters run beside the server (GET /api/integrations). */
export interface Integrations {
  slack: boolean;
  /** The GitHub adapter keeps one comment per attached pull request. */
  github: boolean;
  /** A mailer is configured: leads get the digest. */
  email: boolean;
}

export interface Fetched<T> {
  data: T | null;
  error: string | null;
  /** The HTTP status behind `error`; null when there was no answer at all, or no error. */
  status: number | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Fetch on mount and whenever `key` changes; `load` is null to skip, and what an earlier
 * `load` answered is dropped while it is (the answer belonged to whoever could ask for it).
 */
export function useFetch<T>(load: (() => Promise<T>) | null, key: string): Fetched<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(Boolean(load));
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const loadRef = useRef(load);
  loadRef.current = load;
  const enabled = load !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the request; `load` is read through a ref because callers write it inline
  useEffect(() => {
    const fn = loadRef.current;
    if (!fn || !enabled) {
      setData(null);
      setError(null);
      setStatus(null);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    fn()
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
        setStatus(null);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus(statusOf(e));
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [key, tick, enabled]);
  return { data, error, status, loading, reload };
}

/** Find the org and team of a project from /api/me; falls back to the "default" org. */
export function refOf(me: Me | null, projectId: string): ProjectRef {
  return (
    me?.projects.find((p) => p.projectId === projectId) ?? {
      orgId: "default",
      orgName: "Default org",
      teamId: "default",
      teamName: "Default team",
      projectId,
      name: projectId,
    }
  );
}
