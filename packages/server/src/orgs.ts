/**
 * Org registry: the `orgs`, `users` and `agents` (the shared team agents) documents of the
 * store, with sane defaults when absent.
 *
 * Two shapes of the same content:
 *
 * - One organisation (`shared`): `orgs` and `users` whole, as an operator edits them by hand
 *   (`orgs.json`, `users.json` in a folder store), and `invites` whole.
 * - A server of workspaces: a document per workspace, so one workspace's change writes and
 *   re-reads nothing of another's. `org.<workspace>` is its teams and projects,
 *   `people.<workspace>.<0-f>` its people (sixteen documents by the hash of the person's id),
 *   `invites.<workspace>` its invitations. A person in two workspaces has a row in each,
 *   with what they are in that one. `people-other.<00-ff>` keeps people who are in no
 *   workspace yet and memberships that name nothing the server knows. `orgs` then holds only
 *   the mark that the store was moved (and the group mapping, when there is one). The move
 *   happens once, the first time a server of workspaces starts on the old shape. The shared
 *   team agents move the same way: `agents.<workspace>` is a workspace's own, and `agents`
 *   keeps the mark and the rows that are no workspace's.
 *
 * What the registry holds in memory is the same in both shapes.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  AgentProfile,
  type AgentProfileInput,
  AgentsFile,
  canManageAgents,
  canStyleTeam,
  DEFAULT_ORGS,
  deriveProjectRole,
  deriveSessionRole,
  findProject,
  findTeam,
  listAgentProfiles,
  membershipsOfGroups,
  mergeSsoUser,
  OrgsFile,
  type ProjectRef,
  type ProjectRole,
  personalAgentId,
  personalAgentProfile,
  resolveAgentProfile,
  type SharedAgentInput,
  SsoMapping,
  type TeamTheme,
  User,
  UsersFile,
} from "@henosis/fleet";
import type { Role } from "@henosis/protocol";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { DEFAULT_LIMITS, type ServerLimits } from "./limits.js";
import { FileStore, type LiveStore } from "./store/index.js";

/**
 * How one server holds organisations. `shared` is the one-company server the product began
 * as: identity places people, and a person placed nowhere still sees the organisation as an
 * observer. `workspaces` is the hosted service: each company makes its own workspace (an
 * org), invites its people, and nothing of a workspace is visible to anyone outside it.
 */
export type Tenancy = "shared" | "workspaces";

/**
 * `HENOSIS_TENANCY`: `workspaces` or `shared`; `fallback` when unset (the hosted function
 * passes `workspaces` under Supabase sign-in, `henosis serve` passes `shared`).
 */
export function tenancyFromEnv(
  env: Record<string, string | undefined>,
  fallback: Tenancy = "shared",
): Tenancy {
  const asked = env.HENOSIS_TENANCY?.trim().toLowerCase();
  if (!asked) return fallback;
  if (asked === "workspaces" || asked === "shared") return asked;
  throw new Error(`HENOSIS_TENANCY=${asked} is not a mode; use workspaces or shared`);
}

/** A workspace role: an admin manages members, invites, the model key, teams and projects. */
export type WorkspaceRole = "admin" | "member";

export const INVITES_DOC = "invites";
/** How long an invitation link works. */
export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * How many workspaces one person may make, and how many teams, projects and open invitations
 * one workspace holds, when whoever runs the server set nothing else (limits.ts).
 */
export const MAX_WORKSPACES_PER_PERSON = DEFAULT_LIMITS.workspacesPerPerson;
export const MAX_TEAMS_PER_WORKSPACE = DEFAULT_LIMITS.teams;
export const MAX_PROJECTS_PER_WORKSPACE = DEFAULT_LIMITS.projects;
export const MAX_OPEN_INVITES_PER_WORKSPACE = DEFAULT_LIMITS.invites;
/** What a refusal at a limit ends with: who can change it, and by which name. */
const raise = (variable: string) => `Whoever runs the server can raise the limit (${variable}).`;

/**
 * People a verified token named (oidc): kept so a restart still knows their names and the
 * memberships their directory groups gave them. One document per first two characters of the
 * hash of the person's id, so one sign-in rewrites a small document, never everyone.
 */
export const SSO_USERS_PREFIX = "sso-users.";
const ssoUsersDoc = (userId: string): string =>
  `${SSO_USERS_PREFIX}${createHash("sha256").update(userId).digest("hex").slice(0, 2)}`;
const SsoUsersFile = z.object({ users: z.array(User).default([]) });

/** The documents of a store that keeps a document per workspace (see the module comment). */
export const ORG_DOC_PREFIX = "org.";
export const PEOPLE_DOC_PREFIX = "people.";
export const PEOPLE_OTHER_PREFIX = "people-other.";
export const INVITES_DOC_PREFIX = "invites.";
/**
 * A workspace's shared team agents: `agents.<ws>`. What is left in `agents` once a store is
 * moved is the mark and the rows that are no workspace's (a person's own agent where
 * users.json does not know the person).
 */
export const AGENTS_DOC = "agents";
export const AGENTS_DOC_PREFIX = "agents.";
const WorkspaceAgentsDoc = z.object({
  orgId: z.string(),
  agents: z.array(AgentProfile).default([]),
});
/** The mark `orgs` carries once its content lives in a document per workspace. */
const SPLIT_MARK = 1;
const OrgDoc = z.object({ org: OrgsFile.shape.orgs.element });
const PeopleDoc = z.object({
  orgId: z.string().nullable().default(null),
  people: z.array(User).default([]),
});

const hex = (text: string): string => createHash("sha256").update(text).digest("hex");
/**
 * A workspace's id as a document name carries it. The ids the server makes are slugs and are
 * used as they are; an id somebody wrote by hand that a document name could not hold is
 * named by its hash.
 */
const docKey = (orgId: string): string =>
  /^[a-z0-9][a-z0-9-]{0,39}$/.test(orgId) ? orgId : `_${hex(orgId).slice(0, 16)}`;
const orgDoc = (orgId: string): string => `${ORG_DOC_PREFIX}${docKey(orgId)}`;
const invitesDoc = (orgId: string): string => `${INVITES_DOC_PREFIX}${docKey(orgId)}`;
const agentsDoc = (orgId: string): string => `${AGENTS_DOC_PREFIX}${docKey(orgId)}`;
/** A shared team agent that belongs to one workspace: the rows a workspace's document holds. */
const ofWorkspace = (a: AgentProfile): boolean => a.ownerId === null && Boolean(a.orgId);
const peopleDoc = (orgId: string | null, userId: string): string =>
  orgId === null
    ? `${PEOPLE_OTHER_PREFIX}${hex(userId).slice(0, 2)}`
    : `${PEOPLE_DOC_PREFIX}${docKey(orgId)}.${hex(userId).slice(0, 1)}`;

/** Whether a document is one the registry reads: the server reloads it when one changed. */
export function isRegistryDoc(name: string): boolean {
  return (
    name === "orgs" ||
    name === "users" ||
    name === AGENTS_DOC ||
    name.startsWith(AGENTS_DOC_PREFIX) ||
    name === INVITES_DOC ||
    name.startsWith(SSO_USERS_PREFIX) ||
    name.startsWith(ORG_DOC_PREFIX) ||
    name.startsWith(PEOPLE_DOC_PREFIX) ||
    name.startsWith(PEOPLE_OTHER_PREFIX) ||
    name.startsWith(INVITES_DOC_PREFIX)
  );
}

/** The workspaces the server knows, and the workspace of every team and project. */
interface PlaceIndex {
  orgs: Set<string>;
  teams: Map<string, string>;
  projects: Map<string, string>;
}

const marked = (doc: unknown): boolean =>
  typeof doc === "object" && doc !== null && (doc as { split?: unknown }).split === SPLIT_MARK;

/** A team role an admin or the team's lead sets on a server of workspaces. */
export type TeamPlace = "member" | "lead";

/** A person of a workspace with where they are placed in it. */
export interface PersonPlace {
  id: string;
  name: string;
  email: string | null;
  role: WorkspaceRole;
  teams: { teamId: string; role: "member" | "lead" | "manager" }[];
}

const Invite = z.object({
  id: z.string(),
  orgId: z.string(),
  /** SHA-256 of the token; the token itself is shown once, to the person who made the link. */
  tokenHash: z.string(),
  role: z.enum(["admin", "member"]).default("member"),
  /** When set, only a person signed in with this address may accept, once. */
  email: z.string().optional(),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  uses: z.number().int().default(0),
  revoked: z.boolean().default(false),
});
export type Invite = z.infer<typeof Invite>;
/** A person taken out of a workspace: an invitation made before `at` no longer lets them in. */
const Removal = z.object({ orgId: z.string(), userId: z.string(), at: z.string() });
type Removal = z.infer<typeof Removal>;
const InvitesFile = z.object({
  invites: z.array(Invite).default([]),
  removed: z.array(Removal).default([]),
});
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** An invitation as the API shows it: never the token or its hash. */
export interface InviteView {
  id: string;
  orgId: string;
  role: WorkspaceRole;
  email: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  uses: number;
  state: "open" | "used" | "expired" | "revoked";
}

/** A refusal the API turns into a status: 400 `invalid`, 403 `forbidden`, 404 `not_found`, 409 `conflict`. */
export class WorkspaceError extends Error {
  constructor(
    readonly code: "invalid" | "forbidden" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

/** A person as the registry needs them to write their row: who a verified token named. */
export interface PersonSeed {
  userId: string;
  name?: string | null | undefined;
  email?: string | null | undefined;
}

/** An id made from a name: lowercase letters, digits and hyphens, at most 32 characters. */
export function slugOf(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return slug;
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * Where a verified person nobody has placed yet lands (supabase mode, docs/20_hosting.md):
 * a project membership with this role, the org, team and project created in the `orgs`
 * document when they do not exist. `HENOSIS_AUTO_JOIN` is `org:team:project:role`, several
 * rules separated by commas; the role is a project role (`member`, `lead`, `admin`) or its
 * session word (`contributor` is `member`, `owner` is `lead`).
 */
export interface AutoJoinRule {
  orgId: string;
  teamId: string;
  projectId: string;
  role: ProjectRole;
}

export const DEFAULT_AUTO_JOIN: readonly AutoJoinRule[] = [
  { orgId: "default", teamId: "default", projectId: "default", role: "member" },
];

const ROLE_WORDS: Record<string, ProjectRole> = {
  member: "member",
  contributor: "member",
  lead: "lead",
  owner: "lead",
  admin: "admin",
};

/** Parse `HENOSIS_AUTO_JOIN`; empty or absent is the default rule, a bad rule throws. */
export function parseAutoJoin(spec: string | undefined): AutoJoinRule[] {
  const text = spec?.trim();
  if (!text) return DEFAULT_AUTO_JOIN.map((r) => ({ ...r }));
  return text.split(",").map((part) => {
    const [orgId, teamId, projectId, roleWord = "member"] = part.trim().split(":");
    const role = ROLE_WORDS[roleWord.trim().toLowerCase()];
    if (!orgId || !teamId || !projectId || !role)
      throw new Error(
        `HENOSIS_AUTO_JOIN rule "${part.trim()}" is not org:team:project:role (role: member, contributor, lead, owner or admin)`,
      );
    return { orgId, teamId, projectId, role };
  });
}

/** A display name for an org, team or project made from its id: "Default org", "Growth". */
function titleOf(id: string, kind: "org" | "team" | "project"): string {
  if (id === "default") return `Default ${kind}`;
  const words = id.replace(/[-_.]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class OrgRegistry {
  readonly orgs: OrgsFile;
  readonly users: Map<string, User>;
  /**
   * Identity (oidc): people a verified token has named, as users.json entries merged with
   * what their directory groups grant (`sso` in orgs.json). Refreshed on every verified
   * request, so a group change reaches the next join. Never written to the store.
   */
  readonly resolved = new Map<string, User>();
  /** The org's shared team agents (docs/19_council.md), empty when the `agents` doc is absent. */
  readonly agents: AgentsFile;
  /** Where a verified stranger is placed (see `AutoJoinRule`); empty outside supabase mode. */
  autoJoin: readonly AutoJoinRule[] = [];
  /** How this server holds organisations (see `Tenancy`); the server sets it. */
  private held: Tenancy = "shared";
  /** Whether the store keeps a document per workspace (see the module comment). */
  private split = false;
  /** Whether the shared team agents are kept a document per workspace (`agents.<ws>`). */
  private agentsSplit = false;
  /** What each people document holds: its rows by person. Only where the store is split. */
  private readonly peopleRows = new Map<string, Map<string, User>>();
  /** The workspace each people document is of; null for the people in none. */
  private readonly peopleOrg = new Map<string, string | null>();
  /** The people documents each person has a row in. */
  private readonly rowDocs = new Map<string, Set<string>>();
  /** The workspace of every team and project, worked out once per change of the teams. */
  private places: PlaceIndex | null = null;
  /** How much a workspace and a person may hold (limits.ts); the server sets it. */
  limits: ServerLimits = { ...DEFAULT_LIMITS };
  /**
   * Whether the people a verified token names are kept in the store (`sso-users.*`): the
   * server turns it on in oidc mode, where nothing else holds them across a restart.
   */
  keepResolved = false;
  /** The teams that have members, worked out once per change of anyone's row. */
  private placing: Set<string> | null = null;
  /** What the directory alone said of each person a token named: their name and what their groups grant. */
  private readonly directory = new Map<string, User>();
  /** Invitation links to workspaces: the `invites` document. */
  private readonly invites: Invite[];
  /** Who was taken out of which workspace, and when: kept in the `invites` document too. */
  private readonly removals: Removal[];
  private readonly store: LiveStore;
  /** Whether the `orgs` document exists in the store (the defaults are not written until needed). */
  private orgsPersisted: boolean;

  /** A store root (orgs.json, users.json and agents.json in it) or the store itself. */
  constructor(rootOrStore: string | LiveStore) {
    this.store = typeof rootOrStore === "string" ? new FileStore(rootOrStore) : rootOrStore;
    const orgsDoc = this.store.readDoc("orgs");
    const agentsRoot = this.store.readDoc(AGENTS_DOC);
    this.agents = agentsRoot ? AgentsFile.parse(agentsRoot) : { agents: [] };
    if (marked(agentsRoot)) {
      this.agentsSplit = true;
      this.loadAgents();
    }
    this.orgsPersisted = Boolean(orgsDoc);
    this.users = new Map();
    this.invites = [];
    this.removals = [];
    if (marked(orgsDoc)) {
      this.split = true;
      this.orgs = { orgs: [] };
      this.loadSplit();
    } else {
      this.orgs = orgsDoc ? OrgsFile.parse(orgsDoc) : structuredClone(DEFAULT_ORGS);
      const usersDoc = this.store.readDoc("users");
      const users = usersDoc ? UsersFile.parse(usersDoc) : { users: [] };
      for (const u of users.users) this.users.set(u.id, u);
      const held = this.store.readDoc(INVITES_DOC);
      const invites = held ? InvitesFile.parse(held) : { invites: [], removed: [] };
      this.invites.push(...invites.invites);
      this.removals.push(...invites.removed);
    }
    this.loadResolved();
  }

  get tenancy(): Tenancy {
    return this.held;
  }

  /**
   * A server of workspaces keeps a document per workspace. The first time one starts on a
   * store in the one-organisation shape, the store is moved (`splitStore`); a store already
   * moved stays moved whatever is set later.
   */
  set tenancy(next: Tenancy) {
    this.held = next;
    if (next === "workspaces" && !this.split) this.splitStore();
    if (next === "workspaces" && !this.agentsSplit) this.splitAgents();
  }

  // ---- the shared team agents, a document per workspace ------------------------------------

  /** Read `agents` and every `agents.<ws>` of a store that keeps the agents per workspace. */
  private loadAgents(): void {
    const root = AgentsFile.safeParse(this.store.readDoc(AGENTS_DOC));
    const rows: AgentProfile[] = root.success
      ? root.data.agents.filter((a) => !ofWorkspace(a))
      : [];
    for (const name of this.store.listDocs()) {
      if (!name.startsWith(AGENTS_DOC_PREFIX)) continue;
      const doc = WorkspaceAgentsDoc.safeParse(this.store.readDoc(name));
      if (!doc.success) continue;
      for (const a of doc.data.agents) rows.push({ ...a, ownerId: null, orgId: doc.data.orgId });
    }
    this.agents.agents = rows;
  }

  /** Take one workspace's shared agents as the store holds them now. */
  private takeAgentsDoc(name: string): void {
    const doc = WorkspaceAgentsDoc.safeParse(this.store.readDoc(name));
    if (!doc.success) return;
    const orgId = doc.data.orgId;
    this.agents.agents = [
      ...this.agents.agents.filter((a) => !(ofWorkspace(a) && a.orgId === orgId)),
      ...doc.data.agents.map((a) => ({ ...a, ownerId: null, orgId })),
    ];
  }

  private writeAgentsDoc(orgId: string): void {
    this.store.writeDoc(agentsDoc(orgId), {
      orgId,
      agents: this.agents.agents.filter((a) => ofWorkspace(a) && a.orgId === orgId),
    });
  }

  /** What is left of `agents` once the workspaces have their own: the mark and the rows that are no workspace's. */
  private writeAgentsRoot(): void {
    this.store.writeDoc(AGENTS_DOC, {
      split: SPLIT_MARK,
      agents: this.agents.agents.filter((a) => !ofWorkspace(a)),
    });
  }

  /**
   * Move the one `agents` document to a document per workspace, the way `splitStore` moves
   * the registry: each workspace's document first, the mark on `agents` last. A server
   * stopped half way finds `agents` whole and unmarked and moves it again from the start.
   * A store with no shared agents is marked only once it has some to write.
   */
  private splitAgents(): void {
    this.agentsSplit = true;
    const orgs = new Set<string>();
    for (const a of this.agents.agents) if (ofWorkspace(a)) orgs.add(a.orgId as string);
    for (const orgId of orgs) this.writeAgentsDoc(orgId);
    if (this.store.readDoc(AGENTS_DOC)) this.writeAgentsRoot();
  }

  /**
   * Write the agents after a change. One organisation: `agents`, whole. A document per
   * workspace: that workspace's document, or with no workspace the rows that are nobody's.
   */
  private persistAgents(orgId: string | null): void {
    if (!this.agentsSplit) {
      this.store.writeDoc(AGENTS_DOC, this.agents);
      return;
    }
    // The mark is in the store before a workspace's document is the only copy of its agents.
    if (orgId === null || !marked(this.store.readDoc(AGENTS_DOC))) this.writeAgentsRoot();
    if (orgId !== null) this.writeAgentsDoc(orgId);
  }

  // ---- a document per workspace --------------------------------------------------------

  /** The workspace of every team and project. */
  private placeIndex(): PlaceIndex {
    if (this.places) return this.places;
    const orgs = new Set(this.orgs.orgs.map((o) => o.id));
    const teams = new Map<string, string>();
    const projects = new Map<string, string>();
    for (const o of this.orgs.orgs)
      for (const t of o.teams) {
        if (!teams.has(t.id)) teams.set(t.id, o.id);
        for (const p of t.projects) if (!projects.has(p.id)) projects.set(p.id, o.id);
      }
    this.places = { orgs, teams, projects };
    return this.places;
  }

  /**
   * A person's row as each people document keeps it: who they are, and what they are in that
   * one workspace. A person in no workspace, and any membership that names nothing the server
   * knows, is kept in the documents for the people in none, so nothing a row held is dropped.
   */
  private rowsOf(u: User): Map<string, User> {
    const index = this.placeIndex();
    const rows = new Map<string, User>();
    const row = (orgId: string | null): User => {
      const doc = peopleDoc(orgId, u.id);
      let held = rows.get(doc);
      if (!held) {
        held = {
          id: u.id,
          name: u.name,
          ...(u.email !== undefined ? { email: u.email } : {}),
          ...(u.slackId !== undefined ? { slackId: u.slackId } : {}),
          orgs: [],
          teams: [],
          projects: [],
          ...(u.agent !== undefined ? { agent: structuredClone(u.agent) } : {}),
        };
        rows.set(doc, held);
        this.peopleOrg.set(doc, orgId);
      }
      return held;
    };
    for (const m of u.orgs) row(index.orgs.has(m.orgId) ? m.orgId : null).orgs.push({ ...m });
    for (const m of u.teams) row(index.teams.get(m.teamId) ?? null).teams.push({ ...m });
    for (const m of u.projects)
      row(index.projects.get(m.projectId) ?? null).projects.push({ ...m });
    if (rows.size === 0) row(null);
    return rows;
  }

  /** A person as their rows say together: who the first says they are, in everything any names. */
  private personOf(userId: string): User | null {
    const docs = [...(this.rowDocs.get(userId) ?? [])].sort();
    let out: User | null = null;
    for (const doc of docs) {
      const row = this.peopleRows.get(doc)?.get(userId);
      if (!row) continue;
      if (!out) {
        out = structuredClone(row);
        continue;
      }
      for (const m of row.orgs)
        if (!out.orgs.some((x) => x.orgId === m.orgId)) out.orgs.push({ ...m });
      for (const m of row.teams)
        if (!out.teams.some((x) => x.teamId === m.teamId)) out.teams.push({ ...m });
      for (const m of row.projects)
        if (!out.projects.some((x) => x.projectId === m.projectId)) out.projects.push({ ...m });
      if (out.agent === undefined && row.agent !== undefined)
        out.agent = structuredClone(row.agent);
    }
    return out;
  }

  /** Take a people document as the store holds it now; answers the people whose rows changed. */
  private takePeopleDoc(name: string): Set<string> {
    const parsed = PeopleDoc.safeParse(this.store.readDoc(name));
    const next = new Map<string, User>();
    if (parsed.success) {
      for (const row of parsed.data.people) next.set(row.id, row);
      this.peopleOrg.set(name, parsed.data.orgId);
    }
    const before = this.peopleRows.get(name) ?? new Map<string, User>();
    const touched = new Set<string>([...before.keys(), ...next.keys()]);
    this.peopleRows.set(name, next);
    for (const id of touched) {
      const docs = this.rowDocs.get(id) ?? new Set<string>();
      if (next.has(id)) docs.add(name);
      else docs.delete(name);
      if (docs.size > 0) this.rowDocs.set(id, docs);
      else this.rowDocs.delete(id);
    }
    return touched;
  }

  /** A person's row in memory follows what their documents say now. */
  private retake(userIds: Iterable<string>): void {
    for (const id of userIds) {
      const u = this.personOf(id);
      if (u) this.users.set(id, u);
      else this.users.delete(id);
    }
  }

  /** Take a workspace's teams and projects as the store holds them now. */
  private takeOrgDoc(name: string): void {
    const parsed = OrgDoc.safeParse(this.store.readDoc(name));
    if (!parsed.success) return;
    const org = parsed.data.org;
    const at = this.orgs.orgs.findIndex((o) => o.id === org.id);
    if (at >= 0) this.orgs.orgs[at] = org;
    else this.orgs.orgs.push(org);
    this.places = null;
  }

  /** Take a workspace's invitations as the store holds them now. */
  private takeInvitesDoc(name: string): void {
    const raw = this.store.readDoc(name);
    const parsed = InvitesFile.safeParse(raw);
    const orgId = (raw as { orgId?: unknown } | null)?.orgId;
    if (!parsed.success || typeof orgId !== "string") return;
    const invites = this.invites.filter((i) => i.orgId !== orgId);
    const removals = this.removals.filter((r) => r.orgId !== orgId);
    this.invites.splice(0, this.invites.length, ...invites, ...parsed.data.invites);
    this.removals.splice(0, this.removals.length, ...removals, ...parsed.data.removed);
  }

  /** Workspaces in the order they were made (by id where nothing says when). */
  private orderOrgs(): void {
    this.orgs.orgs.sort(
      (a, b) =>
        (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  /** Read every document of a store that keeps one per workspace. */
  private loadSplit(): void {
    const root = OrgsFile.safeParse(this.store.readDoc("orgs"));
    if (root.success && root.data.sso) this.orgs.sso = root.data.sso;
    else delete this.orgs.sso;
    this.orgs.orgs = [];
    this.users.clear();
    this.peopleRows.clear();
    this.peopleOrg.clear();
    this.rowDocs.clear();
    this.invites.splice(0, this.invites.length);
    this.removals.splice(0, this.removals.length);
    const touched = new Set<string>();
    for (const name of this.store.listDocs()) {
      if (name.startsWith(ORG_DOC_PREFIX)) this.takeOrgDoc(name);
      else if (name.startsWith(PEOPLE_DOC_PREFIX) || name.startsWith(PEOPLE_OTHER_PREFIX))
        for (const id of this.takePeopleDoc(name)) touched.add(id);
      else if (name.startsWith(INVITES_DOC_PREFIX)) this.takeInvitesDoc(name);
    }
    this.orderOrgs();
    this.places = null;
    this.retake(touched);
  }

  private writeOrgDoc(orgId: string): void {
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    if (org) this.store.writeDoc(orgDoc(orgId), { org });
  }

  private writePeopleDoc(name: string): void {
    this.store.writeDoc(name, {
      orgId: this.peopleOrg.get(name) ?? null,
      people: [...(this.peopleRows.get(name)?.values() ?? [])],
    });
  }

  private writeInvitesDoc(orgId: string): void {
    this.store.writeDoc(invitesDoc(orgId), {
      orgId,
      invites: this.invites.filter((i) => i.orgId === orgId),
      removed: this.removals.filter((r) => r.orgId === orgId),
    });
  }

  /** What is left of `orgs` once the workspaces have their own documents: the mark and the mapping. */
  private writeRoot(): void {
    this.store.writeDoc("orgs", {
      split: SPLIT_MARK,
      ...(this.orgs.sso ? { sso: this.orgs.sso } : {}),
      orgs: [],
    });
    this.orgsPersisted = true;
  }

  /**
   * Move a store in the one-organisation shape to a document per workspace. The documents
   * per workspace are written first and the mark on `orgs` after them: a server stopped half
   * way finds the old documents whole and unmarked, and moves them again from the start.
   * The old `users` and `invites` are emptied last, so nobody reads a second copy that ages.
   */
  private splitStore(): void {
    this.split = true;
    this.places = null;
    for (const o of this.orgs.orgs) this.writeOrgDoc(o.id);
    this.peopleRows.clear();
    this.peopleOrg.clear();
    this.rowDocs.clear();
    for (const u of this.users.values()) {
      const rows = this.rowsOf(u);
      this.rowDocs.set(u.id, new Set(rows.keys()));
      for (const [doc, row] of rows) {
        let held = this.peopleRows.get(doc);
        if (!held) {
          held = new Map();
          this.peopleRows.set(doc, held);
        }
        held.set(u.id, row);
      }
    }
    for (const doc of this.peopleRows.keys()) this.writePeopleDoc(doc);
    const withInvites = new Set<string>();
    for (const i of this.invites) withInvites.add(i.orgId);
    for (const r of this.removals) withInvites.add(r.orgId);
    for (const orgId of withInvites) this.writeInvitesDoc(orgId);
    this.writeRoot();
    if (this.store.readDoc("users")) this.store.writeDoc("users", { split: SPLIT_MARK, users: [] });
    if (this.store.readDoc(INVITES_DOC))
      this.store.writeDoc(INVITES_DOC, { split: SPLIT_MARK, invites: [], removed: [] });
  }

  /**
   * Write what changed of one person. One organisation: `users`, whole. A document per
   * workspace: the documents whose row of the person is not what they hold, and no other.
   */
  private persistPerson(userId: string): void {
    if (!this.split) {
      this.store.writeDoc("users", { users: [...this.users.values()] });
      return;
    }
    const u = this.users.get(userId);
    const next = u ? this.rowsOf(u) : new Map<string, User>();
    const touched = new Set<string>();
    for (const [doc, row] of next) {
      let held = this.peopleRows.get(doc);
      if (!held) {
        held = new Map();
        this.peopleRows.set(doc, held);
      }
      if (sameJson(held.get(userId), row)) continue;
      held.set(userId, row);
      touched.add(doc);
    }
    for (const doc of this.rowDocs.get(userId) ?? [])
      if (!next.has(doc) && this.peopleRows.get(doc)?.delete(userId)) touched.add(doc);
    if (next.size > 0) this.rowDocs.set(userId, new Set(next.keys()));
    else this.rowDocs.delete(userId);
    for (const doc of touched) this.writePeopleDoc(doc);
  }

  /**
   * The people earlier verified requests named, as the store kept them: each is who the
   * directory said they were, merged with their users.json row as it is now, so a role an
   * admin changed since is never undone by what was kept.
   */
  private loadResolved(): void {
    this.directory.clear();
    for (const name of this.store.listDocs()) {
      if (!name.startsWith(SSO_USERS_PREFIX)) continue;
      const parsed = SsoUsersFile.safeParse(this.store.readDoc(name));
      if (!parsed.success) continue;
      for (const seen of parsed.data.users) {
        this.directory.set(seen.id, seen);
        this.resolved.set(
          seen.id,
          mergeSsoUser(
            this.users.get(seen.id) ?? null,
            { userId: seen.id, name: seen.name, email: seen.email ?? null },
            { orgs: seen.orgs, teams: seen.teams, projects: seen.projects },
          ),
        );
      }
    }
  }

  /** Write the document one person the directory named is kept in. */
  private persistDirectory(userId: string): void {
    const doc = ssoUsersDoc(userId);
    const users = [...this.directory.values()].filter((u) => ssoUsersDoc(u.id) === doc);
    this.store.writeDoc(doc, { users });
  }

  /**
   * Read the registry's documents again from the store, in place (another instance of the
   * server may have made a workspace, placed a person or written an invitation). With the
   * names of the documents that changed, only those are read again: a workspace's change is
   * one or two small documents, never everyone's. What a verified request remembered of a
   * person is dropped; the next request resolves them again (where they are kept in the
   * store, they are read from it again instead).
   */
  reload(changed?: readonly string[]): void {
    const has = (name: string): boolean => changed === undefined || changed.includes(name);
    if (has("orgs")) {
      const orgsDoc = this.store.readDoc("orgs");
      if (orgsDoc && marked(orgsDoc) && !this.split) {
        // Another process moved the store to a document per workspace.
        this.split = true;
        this.orgsPersisted = true;
        this.loadSplit();
      } else if (orgsDoc && this.split) {
        const root = OrgsFile.safeParse(orgsDoc);
        if (root.success && root.data.sso) this.orgs.sso = root.data.sso;
        else delete this.orgs.sso;
        this.orgsPersisted = true;
      } else if (orgsDoc) {
        const next = OrgsFile.parse(orgsDoc);
        this.orgs.orgs = next.orgs;
        if (next.sso) this.orgs.sso = next.sso;
        else delete this.orgs.sso;
        this.orgsPersisted = true;
        this.places = null;
      }
    }
    if (this.split) {
      if (changed === undefined) this.loadSplit();
      else {
        const touched = new Set<string>();
        let orgsChanged = false;
        for (const name of changed) {
          if (name.startsWith(ORG_DOC_PREFIX)) {
            this.takeOrgDoc(name);
            orgsChanged = true;
          } else if (name.startsWith(PEOPLE_DOC_PREFIX) || name.startsWith(PEOPLE_OTHER_PREFIX))
            for (const id of this.takePeopleDoc(name)) touched.add(id);
          else if (name.startsWith(INVITES_DOC_PREFIX)) this.takeInvitesDoc(name);
        }
        if (orgsChanged) this.orderOrgs();
        this.retake(touched);
      }
    } else {
      if (has("users")) {
        const usersDoc = this.store.readDoc("users");
        if (usersDoc) {
          this.users.clear();
          for (const u of UsersFile.parse(usersDoc).users) this.users.set(u.id, u);
        }
      }
      if (has(INVITES_DOC)) {
        const held = this.store.readDoc(INVITES_DOC);
        if (held) {
          const next = InvitesFile.parse(held);
          this.invites.splice(0, this.invites.length, ...next.invites);
          this.removals.splice(0, this.removals.length, ...next.removed);
        }
      }
    }
    if (has(AGENTS_DOC)) {
      const root = this.store.readDoc(AGENTS_DOC);
      // Another process moved the agents to a document per workspace.
      if (marked(root)) this.agentsSplit = true;
      if (this.agentsSplit) this.loadAgents();
      else if (root) this.agents.agents = AgentsFile.parse(root).agents;
    } else if (this.agentsSplit && changed)
      for (const name of changed) if (name.startsWith(AGENTS_DOC_PREFIX)) this.takeAgentsDoc(name);
    this.resolved.clear();
    this.placing = null;
    this.loadResolved();
  }

  /** True on a server of separate workspaces: membership decides everything a person can see. */
  get strict(): boolean {
    return this.tenancy === "workspaces";
  }

  project(projectId: string) {
    return findProject(this.orgs, projectId);
  }

  /**
   * A member model by profile id: a person's agent or a shared one; null when unknown. On a
   * server of workspaces a shared agent's id is its own workspace's (two workspaces may each
   * have a "reviewer"), so the lookup names the workspace it is made for.
   */
  agentProfile(profileId: string, orgId?: string): AgentProfile | null {
    if (!this.strict || !orgId)
      return resolveAgentProfile(this.users.values(), this.agents, profileId);
    const own = {
      agents: this.agents.agents.filter((a) => a.ownerId !== null || a.orgId === orgId),
    };
    return resolveAgentProfile(this.users.values(), own, profileId);
  }

  /**
   * Every member model an org can convene. On a server of workspaces that is the agents of the
   * workspace's own people and its own shared agents; on a one-org server, everyone's.
   */
  agentProfiles(orgId?: string): AgentProfile[] {
    if (!this.strict || !orgId) return listAgentProfiles(this.users.values(), this.agents);
    const people = [...this.users.values()].filter((u) => this.isMember(u.id, orgId));
    const personal = people.map((u) => personalAgentProfile(u));
    return [...personal, ...this.sharedAgents(orgId)];
  }

  /** Whether a member model belongs to a workspace: one of its people's, or one of its shared agents. */
  agentInOrg(profile: AgentProfile, orgId: string): boolean {
    if (!this.strict) return true;
    if (profile.ownerId) return this.isMember(profile.ownerId, orgId);
    return profile.orgId === orgId;
  }

  // ---- member models (docs/19_council.md): Settings → My agent, Settings → Team agents ----

  /**
   * A person's own member model, with the defaults filled in. A person users.json knows has
   * it in their row's `agent` field. A person it does not know (phase-0 identity) keeps it as
   * a row of the agents doc that names them as owner, so nothing is written to users.json on
   * their behalf and the trust model of the store does not change under them; until they
   * save one, it is the default agent named after them.
   */
  personalAgent(userId: string, nameHint?: string | null): AgentProfile {
    const u = this.user(userId);
    if (u) return personalAgentProfile(u);
    const own = this.agents.agents.find((a) => a.ownerId === userId);
    if (own) return AgentProfile.parse(own);
    return AgentProfile.parse({
      id: personalAgentId(userId),
      ownerId: userId,
      name: `${nameHint ?? userId}'s agent`,
    });
  }

  /**
   * Set a person's own agent: what they gave (the fields of `AgentProfileInput`; what is absent
   * keeps its default) replaces their `agent` field and users.json is written; the profile id
   * their row already names is kept. A person users.json does not know gets a row of the
   * agents doc in their name instead. Returns the profile as it now resolves.
   */
  setPersonalAgent(
    userId: string,
    input: AgentProfileInput,
    nameHint?: string | null,
  ): AgentProfile {
    const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
    const known = this.users.get(userId);
    const resolved = this.resolved.get(userId);
    if (known || resolved) {
      const row: User = known ?? {
        id: userId,
        name: resolved?.name ?? nameHint ?? userId,
        ...(resolved?.email ? { email: resolved.email } : {}),
        orgs: [],
        teams: [],
        projects: [],
      };
      const id = row.agent?.id;
      row.agent = { ...(id ? { id } : {}), ...given };
      this.users.set(userId, row);
      if (resolved) resolved.agent = row.agent;
      this.persistPerson(userId);
      return this.personalAgent(userId, nameHint);
    }
    const current = this.personalAgent(userId, nameHint);
    const next = AgentProfile.parse({
      ...given,
      id: current.id,
      ownerId: userId,
      name: given.name ?? current.name,
    });
    const at = this.agents.agents.findIndex((a) => a.ownerId === userId);
    if (at >= 0) this.agents.agents[at] = next;
    else this.agents.agents.push(next);
    this.persistAgents(null);
    return next;
  }

  /**
   * The shared team agents: the agents doc rows that no person owns. On a server of workspaces
   * each belongs to one workspace and only that workspace's are answered.
   */
  sharedAgents(orgId?: string): AgentProfile[] {
    return this.agents.agents
      .filter((a) => a.ownerId === null && (!this.strict || (orgId ? a.orgId === orgId : false)))
      .map((a) => AgentProfile.parse(a));
  }

  /**
   * Replace the shared team agents and write the agents doc; the rows people own (phase-0
   * personal agents) are kept. Throws when two rows share an id or an id is a person's agent.
   */
  setSharedAgents(list: SharedAgentInput[], orgId?: string): AgentProfile[] {
    const scoped = this.strict && orgId ? orgId : null;
    const seen = new Set<string>();
    const shared: AgentProfile[] = [];
    for (const raw of list) {
      const p = AgentProfile.parse({ ...raw, ownerId: null, ...(scoped ? { orgId: scoped } : {}) });
      if (seen.has(p.id)) throw new Error(`Two shared agents are called ${p.id}.`);
      seen.add(p.id);
      if (scoped) {
        // A workspace's shared ids are its own: nothing another workspace holds can collide
        // with them, so the answer never says what exists elsewhere. The ids people's own
        // agents take are kept apart for everyone alike.
        if (p.id.startsWith(personalAgentId("")))
          throw new Error(
            `${p.id} is not available: ids that start with ${personalAgentId("")} are for people's own agents.`,
          );
        for (const u of this.users.values())
          if (this.isMember(u.id, scoped) && personalAgentProfile(u).id === p.id)
            throw new Error(`${p.id} is ${u.name}'s own agent.`);
      } else {
        for (const u of this.users.values()) {
          const own = personalAgentProfile(u);
          if (own.id === p.id || personalAgentId(u.id) === p.id)
            throw new Error(`${p.id} is ${u.name}'s own agent.`);
        }
        if (this.agents.agents.some((a) => a.ownerId !== null && a.id === p.id))
          throw new Error(`${p.id} is a person's own agent.`);
      }
      shared.push(p);
    }
    // Kept: the rows people own, and on a server of workspaces every other workspace's agents.
    const kept = this.agents.agents.filter(
      (a) => a.ownerId !== null || (scoped !== null && a.orgId !== scoped),
    );
    this.agents.agents = [...shared, ...kept];
    this.persistAgents(scoped);
    return shared;
  }

  /** Whether this user may edit the org's shared team agents (a lead, manager or admin in it). */
  canManageAgents(userId: string | null | undefined, orgId: string): boolean {
    return canManageAgents(this.user(userId), this.orgs, orgId);
  }

  /** The ids of every org whose shared agents this user may edit; Settings shows "Team agents" for them. */
  agentLeadsFor(userId: string | null | undefined): string[] {
    const u = this.user(userId);
    if (!u) return [];
    return this.orgs.orgs.filter((o) => canManageAgents(u, this.orgs, o.id)).map((o) => o.id);
  }

  team(teamId: string) {
    return findTeam(this.orgs, teamId);
  }

  /** Team look (team-theme): whether this user may change how the team looks. */
  canStyleTeam(userId: string | null | undefined, teamId: string): boolean {
    return canStyleTeam(this.user(userId), this.orgs, teamId);
  }

  /** The ids of every team this user may style; the Settings page shows "Team look" for them. */
  styledTeamsFor(userId: string | null | undefined): string[] {
    const u = this.user(userId);
    if (!u) return [];
    const out: string[] = [];
    for (const o of this.orgs.orgs)
      for (const t of o.teams) if (canStyleTeam(u, this.orgs, t.id)) out.push(t.id);
    return out;
  }

  /** Set or clear (null) a team's theme and persist orgs.json. Throws for an unknown team. */
  setTeamTheme(teamId: string, theme: TeamTheme | null): void {
    const found = findTeam(this.orgs, teamId);
    if (!found) throw new Error(`unknown team ${teamId}`);
    if (theme && Object.keys(theme).length > 0) found.team.theme = theme;
    else delete found.team.theme;
    this.persistOrgs(found.orgId);
  }

  /**
   * Write what changed of the teams and projects. One organisation: `orgs`, whole. A document
   * per workspace: the one workspace named (the mapping alone when none is).
   */
  private persistOrgs(orgId?: string): void {
    this.places = null;
    if (!this.split) {
      this.store.writeDoc("orgs", this.orgs);
      this.orgsPersisted = true;
      return;
    }
    if (orgId) this.writeOrgDoc(orgId);
    if (!orgId || !this.orgsPersisted) this.writeRoot();
  }

  /**
   * Make sure the org, team and project a rule names exist, creating what is missing in the
   * `orgs` document (and writing the document the first time it is needed). Returns true when
   * something was created.
   */
  ensurePlace(rule: Pick<AutoJoinRule, "orgId" | "teamId" | "projectId">): boolean {
    let changed = false;
    let org = this.orgs.orgs.find((o) => o.id === rule.orgId);
    if (!org) {
      org = { id: rule.orgId, name: titleOf(rule.orgId, "org"), teams: [] };
      this.orgs.orgs.push(org);
      changed = true;
    }
    let team = org.teams.find((t) => t.id === rule.teamId);
    if (!team) {
      team = { id: rule.teamId, name: titleOf(rule.teamId, "team"), projects: [] };
      org.teams.push(team);
      changed = true;
    }
    if (!team.projects.some((p) => p.id === rule.projectId)) {
      team.projects.push({ id: rule.projectId, name: titleOf(rule.projectId, "project") });
      changed = true;
    }
    if (changed || !this.orgsPersisted) this.persistOrgs(rule.orgId);
    return changed;
  }

  user(id: string | null | undefined): User | null {
    return id ? (this.resolved.get(id) ?? this.users.get(id) ?? null) : null;
  }

  /** The SSO group mapping from orgs.json, or null when there is none. */
  get sso(): SsoMapping | null {
    return this.orgs.sso ?? null;
  }

  /**
   * Identity (oidc, supabase): remember the person a verified token names. The user is their
   * users.json entry (if any) plus the memberships their groups grant; someone placed nowhere
   * is a User with no memberships, an observer everywhere until a lead adds them, unless the
   * auto-join rules place them (supabase mode: a new sign-up lands in the default project as
   * a member, the org, team and project created on first use). Dev-mode assertions are not
   * remembered: `user()` keeps answering from users.json for those.
   */
  resolve(principal: Principal): User {
    const known = this.users.get(principal.userId) ?? null;
    if (!principal.verified)
      return known ?? mergeSsoUser(null, principal, membershipsOfGroups(null, []));
    const granted = membershipsOfGroups(this.sso, principal.groups);
    if (!known && !this.strict)
      for (const rule of this.autoJoin) {
        this.ensurePlace(rule);
        if (!granted.projects.some((p) => p.projectId === rule.projectId))
          granted.projects.push({ projectId: rule.projectId, role: rule.role });
      }
    const u = mergeSsoUser(known, principal, granted);
    const earlier = this.resolved.get(u.id);
    this.resolved.set(u.id, u);
    if (JSON.stringify(earlier?.teams ?? []) !== JSON.stringify(u.teams)) this.placing = null;
    if (this.keepResolved) {
      // Kept across a restart, and written only when something changed: a name, a group.
      const seen: User = {
        id: u.id,
        name: principal.name ?? principal.email ?? u.id,
        ...(principal.email ? { email: principal.email } : {}),
        ...granted,
      };
      const before = this.directory.get(u.id);
      if (!before || JSON.stringify(before) !== JSON.stringify(seen)) {
        this.directory.set(u.id, seen);
        this.persistDirectory(u.id);
      }
    }
    return u;
  }

  /**
   * Set the SSO group mapping (a one-organisation server's admin does, in place of editing
   * orgs.json by hand); null removes it. Every id the mapping names must exist, so a typing
   * mistake is refused with the group and the id named, never kept as a mapping to nowhere.
   */
  setSso(raw: unknown): SsoMapping | null {
    if (raw === null) {
      delete this.orgs.sso;
      this.persistOrgs();
      this.forgetGranted();
      return null;
    }
    const parsed = SsoMapping.strict().safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const at = issue?.path.join(".") ?? "";
      const unknown =
        issue?.code === "unrecognized_keys"
          ? `"${issue.keys.join('", "')}" is not a field of it`
          : "";
      throw new WorkspaceError(
        "invalid",
        `The mapping is not valid${at ? ` at ${at}` : ""}${unknown ? `: ${unknown}` : ""}. It has name, userIdClaim, groupsClaim, and orgs, teams and projects by group.`,
      );
    }
    const sso = parsed.data;
    const refuse = (group: string, id: string, what: string): never => {
      throw new WorkspaceError(
        "invalid",
        `Group ${group} maps to ${id}, which is not ${what} here.`,
      );
    };
    for (const [group, to] of Object.entries(sso.orgs)) {
      const id = typeof to === "string" ? to : to.orgId;
      if (!this.orgs.orgs.some((o) => o.id === id)) refuse(group, id, "an organisation");
    }
    for (const [group, to] of Object.entries(sso.teams)) {
      const id = typeof to === "string" ? to : to.teamId;
      if (!findTeam(this.orgs, id)) refuse(group, id, "a team");
    }
    for (const [group, to] of Object.entries(sso.projects)) {
      const id = typeof to === "string" ? to : to.projectId;
      if (!findProject(this.orgs, id)) refuse(group, id, "a project");
    }
    this.orgs.sso = sso;
    this.persistOrgs();
    this.forgetGranted();
    return sso;
  }

  /**
   * The mapping changed: what it gave the people it placed is theirs no longer. Each is
   * resolved again by their next request; until then they are who users.json says they are.
   */
  private forgetGranted(): void {
    const nothing = { orgs: [], teams: [], projects: [] };
    for (const [id, kept] of [...this.resolved]) {
      const who = { userId: id, name: kept.name, email: kept.email ?? null };
      this.resolved.set(id, mergeSsoUser(this.users.get(id) ?? null, who, nothing));
    }
    this.placing = null;
    const docs = new Set<string>();
    for (const [id, seen] of [...this.directory]) {
      if (seen.orgs.length + seen.teams.length + seen.projects.length === 0) continue;
      this.directory.set(id, { ...seen, ...nothing });
      docs.add(ssoUsersDoc(id));
    }
    for (const doc of docs)
      this.store.writeDoc(doc, {
        users: [...this.directory.values()].filter((u) => ssoUsersDoc(u.id) === doc),
      });
  }

  /**
   * Whether a team places people. On a server of workspaces, once a team has a member, the
   * people in it contribute in its projects (a lead owns there) and everyone else in the
   * workspace reads them. A team nobody was placed in is open to the whole workspace, as every
   * team of a small company is; so a company moves to teams one team at a time, and nobody
   * loses their work the moment the first lead is named. A one-organisation server places
   * people as its files say.
   */
  teamPlaces(teamId: string): boolean {
    if (!this.strict) return false;
    if (!this.placing) {
      const placing = new Set<string>();
      for (const u of [...this.users.values(), ...this.resolved.values()])
        for (const m of u.teams) placing.add(m.teamId);
      this.placing = placing;
    }
    return this.placing.has(teamId);
  }

  /** Whether any team of a workspace places people yet. */
  teamsPlace(orgId: string): boolean {
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    return Boolean(org?.teams.some((t) => this.teamPlaces(t.id)));
  }

  /**
   * A person's role in a project as identity says now: `lead` or `admin` own its sessions,
   * `member` contributes, null reads (a member of the workspace who is not in the project's
   * team, once that team has members) or is not in the organisation at all.
   */
  projectRole(user: User, ref: ProjectRef): ProjectRole | null {
    const role = deriveProjectRole(user, ref);
    if (role !== "member" || !this.teamPlaces(ref.teamId)) return role;
    const placed =
      user.projects.some((p) => p.projectId === ref.projectId) ||
      user.teams.some((t) => t.teamId === ref.teamId);
    return placed ? role : null;
  }

  /** Whether a person may start a session in a project: an owner or a contributor there. */
  contributes(userId: string | null | undefined, ref: ProjectRef): boolean {
    const u = this.user(userId);
    if (!u) return !this.strict;
    if (!this.strict) return true;
    return this.projectRole(u, ref) !== null;
  }

  /** Session role for a user in a project, or null when identity is unknown (fall back to first-in-owns). */
  sessionRole(
    userId: string | null | undefined,
    ref: ProjectRef,
    sessionOwnerId: string | null,
  ): Role | null {
    const u = this.user(userId);
    if (!u) return null;
    if (!this.teamPlaces(ref.teamId)) return deriveSessionRole(u, ref, sessionOwnerId);
    // A team that has members: a person of the workspace outside it reads its projects.
    if (sessionOwnerId && sessionOwnerId === u.id) return "owner";
    const role = this.projectRole(u, ref);
    return role === "lead" || role === "admin" ? "owner" : role ? "contributor" : "observer";
  }

  /**
   * memory-browser: a person's standing in an org's memory, for Keep-this and Retract. A lead
   * or admin of the org, of the team or project asked for, or (at org level) of any of its
   * teams or projects is an owner; any other member is a contributor; a person placed nowhere
   * in the org observes and may not change what the team remembers. Null for an unknown user.
   * A team or project the registry does not know falls back to the person's standing in the org.
   */
  memoryRole(
    userId: string | null | undefined,
    orgId: string,
    scope: { teamId?: string; projectId?: string } = {},
  ): Role | null {
    const u = this.user(userId);
    if (!u) return null;
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    const best = (roles: (Role | null)[]): Role =>
      roles.includes("owner")
        ? "owner"
        : roles.includes("contributor")
          ? "contributor"
          : "observer";
    const ofProject = (projectId: string): Role | null => {
      const ref = findProject(this.orgs, projectId);
      return ref && ref.orgId === orgId ? this.sessionRole(u.id, ref, null) : null;
    };
    const ofTeam = (teamId: string): Role | null => {
      const found = findTeam(this.orgs, teamId);
      if (!found || found.orgId !== orgId) return null;
      const t = u.teams.find((m) => m.teamId === teamId);
      if (t) return t.role === "member" ? "contributor" : "owner";
      const o = u.orgs.find((m) => m.orgId === orgId);
      if (o?.role === "admin") return "owner";
      // A team that has members: its memory is read, not written, by the rest of the workspace.
      if (o) return this.teamPlaces(teamId) ? "observer" : "contributor";
      return "observer";
    };
    // A project or team the registry knows decides; one it does not falls back to the org.
    const scoped = scope.projectId
      ? ofProject(scope.projectId)
      : scope.teamId
        ? ofTeam(scope.teamId)
        : null;
    if (scoped) return scoped;
    const o = u.orgs.find((m) => m.orgId === orgId);
    if (o) return o.role === "admin" ? "owner" : "contributor";
    if (!org) return "observer";
    return best([
      ...org.teams.map((t) => ofTeam(t.id)),
      ...org.teams.flatMap((t) => t.projects.map((p) => ofProject(p.id))),
    ]);
  }

  projectsFor(userId: string | null | undefined) {
    const u = this.user(userId);
    const out: {
      orgId: string;
      orgName: string;
      teamId: string;
      teamName: string;
      projectId: string;
      name: string;
      /** What the person may do in the project's sessions: `observer` reads. */
      role: Role;
    }[] = [];
    for (const o of this.orgs.orgs)
      for (const t of o.teams)
        for (const p of t.projects) {
          const ref = { orgId: o.id, teamId: t.id, projectId: p.id };
          // On a server of workspaces a member sees every project of the workspace: the ones
          // of their own teams to work in, the rest to read.
          const placed = u
            ? this.strict
              ? this.isMember(u.id, o.id)
              : deriveSessionRole(u, ref, null) !== "observer"
            : false;
          if (this.strict ? placed : !u || placed || this.users.size === 0) {
            out.push({
              orgId: o.id,
              orgName: o.name,
              teamId: t.id,
              teamName: t.name,
              projectId: p.id,
              name: p.name,
              role: u ? (this.sessionRole(u.id, ref, null) ?? "observer") : "contributor",
            });
          }
        }
    return out;
  }

  // ---- workspaces: a company's own org, its people, its invitations ----------------------

  /** A person's role in an org: an org admin, a member (placed anywhere in it), or null. */
  orgRole(userId: string | null | undefined, orgId: string): WorkspaceRole | null {
    const u = this.user(userId);
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    if (!u || !org) return null;
    const direct = u.orgs.find((m) => m.orgId === orgId);
    if (direct?.role === "admin") return "admin";
    if (direct) return "member";
    const inTeam = u.teams.some((m) => org.teams.some((t) => t.id === m.teamId));
    const inProject = u.projects.some((m) =>
      org.teams.some((t) => t.projects.some((p) => p.id === m.projectId)),
    );
    return inTeam || inProject ? "member" : null;
  }

  isMember(userId: string | null | undefined, orgId: string): boolean {
    return this.orgRole(userId, orgId) !== null;
  }

  isOrgAdmin(userId: string | null | undefined, orgId: string): boolean {
    return this.orgRole(userId, orgId) === "admin";
  }

  /**
   * Whether a person may look inside an org at all. On a one-org server everyone may (a person
   * placed nowhere observes); on a server of workspaces only its members.
   */
  canSee(userId: string | null | undefined, orgId: string): boolean {
    return !this.strict || this.isMember(userId, orgId);
  }

  /** The orgs a person may look inside, as `canSee` decides. */
  orgsFor(userId: string | null | undefined): OrgsFile["orgs"] {
    return this.orgs.orgs.filter((o) => this.canSee(userId, o.id));
  }

  /** The org a team or a project belongs to, or null. */
  orgOfTeam(teamId: string): string | null {
    return findTeam(this.orgs, teamId)?.orgId ?? null;
  }

  private freeId(base: string, taken: (id: string) => boolean): string {
    const root = base || "workspace";
    if (!taken(root)) return root;
    for (let n = 2; n < 10_000; n++) {
      const id = `${root.slice(0, 27)}-${n}`;
      if (!taken(id)) return id;
    }
    throw new WorkspaceError("conflict", "No id is free for that name. Pick another name.");
  }

  private orgOr404(orgId: string): OrgsFile["orgs"][number] {
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    if (!org) throw new WorkspaceError("not_found", "That workspace does not exist.");
    return org;
  }

  private orgTaken = (id: string): boolean =>
    id === "default" || this.orgs.orgs.some((o) => o.id === id);
  private teamTaken = (id: string): boolean => findTeam(this.orgs, id) !== null;
  private projectTaken = (id: string): boolean => findProject(this.orgs, id) !== null;

  /**
   * Make a workspace for a company: an org with a first team and a first project, and the
   * person who made it as its admin. Ids are made from the name and are unique on the server.
   */
  createWorkspace(
    by: PersonSeed,
    rawName: string,
    now: Date = new Date(),
  ): OrgsFile["orgs"][number] {
    const name = rawName.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 60)
      throw new WorkspaceError("invalid", "A workspace name is 2 to 60 characters.");
    const made = this.orgs.orgs.filter((o) => o.createdBy === by.userId).length;
    if (made >= this.limits.workspacesPerPerson)
      throw new WorkspaceError(
        "conflict",
        `One person can make ${this.limits.workspacesPerPerson} workspaces. Ask for an invitation to another, or ask whoever runs the server to raise the limit (HENOSIS_MAX_WORKSPACES_PER_PERSON).`,
      );
    const id = this.freeId(slugOf(name), this.orgTaken);
    const teamId = this.freeId(`${id}-team`.slice(0, 32), this.teamTaken);
    const projectId = this.freeId(`${id}-main`.slice(0, 32), this.projectTaken);
    const org = {
      id,
      name,
      createdBy: by.userId,
      createdAt: now.toISOString(),
      teams: [{ id: teamId, name: "General", projects: [{ id: projectId, name: "Main" }] }],
    };
    this.orgs.orgs.push(org);
    this.persistOrgs(id);
    this.place(by, (u) => {
      u.orgs = [...u.orgs.filter((m) => m.orgId !== id), { orgId: id, role: "admin" }];
    });
    return org;
  }

  /** Rename a workspace. */
  renameWorkspace(orgId: string, rawName: string): void {
    const org = this.orgOr404(orgId);
    const name = rawName.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 60)
      throw new WorkspaceError("invalid", "A workspace name is 2 to 60 characters.");
    org.name = name;
    this.persistOrgs(orgId);
  }

  /** Add a team to a workspace. */
  createTeam(orgId: string, rawName: string): { id: string; name: string } {
    const org = this.orgOr404(orgId);
    const name = rawName.trim().replace(/\s+/g, " ");
    if (!name || name.length > 60)
      throw new WorkspaceError("invalid", "A team name is 1 to 60 characters.");
    if (org.teams.some((t) => t.name.toLowerCase() === name.toLowerCase()))
      throw new WorkspaceError("conflict", `There is already a team called ${name}.`);
    if (org.teams.length >= this.limits.teams)
      throw new WorkspaceError(
        "conflict",
        `A workspace holds ${this.limits.teams} teams and this one is full. ${raise("HENOSIS_MAX_TEAMS")}`,
      );
    const id = this.freeId(
      `${orgId}-${slugOf(name)}`.slice(0, 32).replace(/-+$/, ""),
      this.teamTaken,
    );
    org.teams.push({ id, name, projects: [] });
    this.persistOrgs(orgId);
    return { id, name };
  }

  /** Add a project to a team of a workspace (its first team when none is named). */
  createProject(
    orgId: string,
    rawName: string,
    teamId?: string | null,
  ): { id: string; name: string; teamId: string } {
    const org = this.orgOr404(orgId);
    const team = teamId ? org.teams.find((t) => t.id === teamId) : org.teams[0];
    if (!team)
      throw new WorkspaceError(
        "not_found",
        teamId ? "That team is not in this workspace." : "The workspace has no team yet.",
      );
    const name = rawName.trim().replace(/\s+/g, " ");
    if (!name || name.length > 60)
      throw new WorkspaceError("invalid", "A project name is 1 to 60 characters.");
    if (team.projects.some((p) => p.name.toLowerCase() === name.toLowerCase()))
      throw new WorkspaceError("conflict", `${team.name} already has a project called ${name}.`);
    if (org.teams.reduce((n, t) => n + t.projects.length, 0) >= this.limits.projects)
      throw new WorkspaceError(
        "conflict",
        `A workspace holds ${this.limits.projects} projects and this one is full. ${raise("HENOSIS_MAX_PROJECTS")}`,
      );
    const id = this.freeId(
      `${orgId}-${slugOf(name)}`.slice(0, 32).replace(/-+$/, ""),
      this.projectTaken,
    );
    team.projects.push({ id, name });
    this.persistOrgs(orgId);
    return { id, name, teamId: team.id };
  }

  /**
   * Write a person's row (creating it from what their token said when users.json does not know
   * them) and apply the same change to what a verified request remembered of them, so the next
   * lookup in this request sees it.
   */
  private place(who: PersonSeed, change: (u: User) => void): User {
    const resolved = this.resolved.get(who.userId);
    const row: User = this.users.get(who.userId) ?? {
      id: who.userId,
      name: resolved?.name ?? who.name ?? who.email ?? who.userId,
      ...((resolved?.email ?? who.email)
        ? { email: (resolved?.email ?? who.email) as string }
        : {}),
      orgs: [],
      teams: [],
      projects: [],
    };
    change(row);
    this.users.set(row.id, row);
    if (resolved) change(resolved);
    this.placing = null;
    this.persistPerson(row.id);
    return row;
  }

  // ---- teams and leads on a server of workspaces --------------------------------------------

  /** Whether a person leads a team: its lead or manager in their row. */
  leadsTeam(userId: string | null | undefined, teamId: string): boolean {
    const u = this.user(userId);
    return Boolean(u?.teams.some((m) => m.teamId === teamId && m.role !== "member"));
  }

  /** The teams of a workspace a person leads. */
  teamsLedBy(userId: string | null | undefined, orgId: string): string[] {
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    return (org?.teams ?? []).filter((t) => this.leadsTeam(userId, t.id)).map((t) => t.id);
  }

  /**
   * Place a person of a workspace in one of its teams as a member or its lead, or (null) take
   * them out of it. The person must already be in the workspace: a team is not a way in.
   */
  setTeamPlace(orgId: string, teamId: string, userId: string, role: TeamPlace | null): void {
    const org = this.orgOr404(orgId);
    if (!org.teams.some((t) => t.id === teamId))
      throw new WorkspaceError("not_found", "That team is not in this workspace.");
    if (!this.orgRole(userId, orgId))
      throw new WorkspaceError("not_found", "That person is not in this workspace.");
    this.place({ userId }, (u) => {
      // Where the person stands in the workspace is kept whatever happens to the team: someone
      // a team alone had placed stays a member of the workspace when they leave it.
      if (!u.orgs.some((m) => m.orgId === orgId)) u.orgs = [...u.orgs, { orgId, role: "member" }];
      u.teams = u.teams.filter((m) => m.teamId !== teamId);
      if (role) u.teams = [...u.teams, { teamId, role }];
    });
  }

  /** The people of a workspace with their teams in it, admins first, then by name. */
  people(orgId: string): PersonPlace[] {
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    const teamIds = new Set(org?.teams.map((t) => t.id) ?? []);
    return this.members(orgId).map((m) => ({
      ...m,
      teams: (this.user(m.id)?.teams ?? [])
        .filter((t) => teamIds.has(t.teamId))
        .map((t) => ({ teamId: t.teamId, role: t.role })),
    }));
  }

  /**
   * Make a person an admin of a workspace by the hand of whoever runs the server (`henosis
   * workspace admin`): the way back for a workspace whose only admin is gone. The person is
   * named by their id or by the address their row holds, and is added to the workspace when
   * they were not in it.
   */
  grantAdmin(orgId: string, who: string): { id: string; name: string; was: WorkspaceRole | null } {
    this.orgOr404(orgId);
    const asked = who.trim();
    const all = new Map<string, User>();
    for (const u of [...this.resolved.values(), ...this.users.values()]) all.set(u.id, u);
    const byId = all.get(asked);
    const byEmail = [...all.values()].filter(
      (u) => u.email !== undefined && u.email.toLowerCase() === asked.toLowerCase(),
    );
    if (!byId && byEmail.length > 1)
      throw new WorkspaceError(
        "conflict",
        `${byEmail.length} people have the address ${asked}. Name the person by their user id.`,
      );
    const person = byId ?? byEmail[0];
    if (!person)
      throw new WorkspaceError(
        "not_found",
        `Nobody here has the id or the address ${asked}. The person signs in once first.`,
      );
    const was = this.orgRole(person.id, orgId);
    this.place({ userId: person.id, name: person.name, email: person.email ?? null }, (u) => {
      u.orgs = [...u.orgs.filter((m) => m.orgId !== orgId), { orgId, role: "admin" }];
    });
    // A removal no longer stands in the way of the invitations made before it.
    const kept = this.removals.filter((r) => !(r.orgId === orgId && r.userId === person.id));
    if (kept.length !== this.removals.length) {
      this.removals.splice(0, this.removals.length, ...kept);
      this.persistInvites(orgId);
    }
    return { id: person.id, name: person.name, was };
  }

  /** A person changed the name they go by (built-in accounts): their row follows. */
  renamePerson(userId: string, name: string): void {
    const resolved = this.resolved.get(userId);
    if (resolved) resolved.name = name;
    const row = this.users.get(userId);
    if (!row || row.name === name) return;
    row.name = name;
    this.persistPerson(userId);
  }

  /** The people of an org with their role in it, admins first, then by name. */
  members(
    orgId: string,
  ): { id: string; name: string; email: string | null; role: WorkspaceRole }[] {
    const seen = new Map<
      string,
      { id: string; name: string; email: string | null; role: WorkspaceRole }
    >();
    for (const u of [...this.users.values(), ...this.resolved.values()]) {
      const role = this.orgRole(u.id, orgId);
      if (role) seen.set(u.id, { id: u.id, name: u.name, email: u.email ?? null, role });
    }
    return [...seen.values()].sort((a, b) =>
      a.role === b.role ? a.name.localeCompare(b.name) : a.role === "admin" ? -1 : 1,
    );
  }

  private adminCount(orgId: string): number {
    return this.members(orgId).filter((m) => m.role === "admin").length;
  }

  /** Make a member an admin or an admin a member; the last admin stays one. */
  setOrgRole(orgId: string, userId: string, role: WorkspaceRole): void {
    const current = this.orgRole(userId, orgId);
    if (!current) throw new WorkspaceError("not_found", "That person is not in this workspace.");
    if (current === role) return;
    if (current === "admin" && this.adminCount(orgId) <= 1)
      throw new WorkspaceError("conflict", "A workspace keeps at least one admin.");
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    const teamIds = new Set(org?.teams.map((t) => t.id) ?? []);
    const projectIds = new Set(org?.teams.flatMap((t) => t.projects.map((p) => p.id)) ?? []);
    this.place({ userId }, (u) => {
      u.orgs = [...u.orgs.filter((m) => m.orgId !== orgId), { orgId, role }];
      // On a server of workspaces a member is a member everywhere in the workspace: a rank a
      // team or a project of it gave them before does not outlive the change.
      if (role === "member" && this.strict) {
        u.teams = u.teams.map((m) =>
          teamIds.has(m.teamId) ? { ...m, role: "member" as const } : m,
        );
        u.projects = u.projects.map((m) =>
          projectIds.has(m.projectId) ? { ...m, role: "member" as const } : m,
        );
      }
    });
  }

  /**
   * Take a person out of an org: its org, team and project memberships go; the last admin
   * stays. The removal is remembered, so an invitation made before it does not let them back
   * in, and the open links they made themselves are withdrawn with them.
   */
  removeMember(orgId: string, userId: string, now: Date = new Date()): void {
    const org = this.orgs.orgs.find((o) => o.id === orgId);
    const current = this.orgRole(userId, orgId);
    if (!org || !current)
      throw new WorkspaceError("not_found", "That person is not in this workspace.");
    if (current === "admin" && this.adminCount(orgId) <= 1)
      throw new WorkspaceError("conflict", "A workspace keeps at least one admin.");
    const teamIds = new Set(org.teams.map((t) => t.id));
    const projectIds = new Set(org.teams.flatMap((t) => t.projects.map((p) => p.id)));
    this.place({ userId }, (u) => {
      u.orgs = u.orgs.filter((m) => m.orgId !== orgId);
      u.teams = u.teams.filter((m) => !teamIds.has(m.teamId));
      u.projects = u.projects.filter((m) => !projectIds.has(m.projectId));
    });
    const kept = this.removals.filter((r) => !(r.orgId === orgId && r.userId === userId));
    this.removals.splice(0, this.removals.length, ...kept, {
      orgId,
      userId,
      at: now.toISOString(),
    });
    for (const i of this.invites)
      if (i.orgId === orgId && i.createdBy === userId && this.inviteView(i, now).state === "open")
        i.revoked = true;
    this.persistInvites(orgId);
  }

  private inviteView(i: Invite, now: Date): InviteView {
    const state = i.revoked
      ? "revoked"
      : i.email && i.uses > 0
        ? "used"
        : Date.parse(i.expiresAt) <= now.getTime()
          ? "expired"
          : "open";
    return {
      id: i.id,
      orgId: i.orgId,
      role: i.role,
      email: i.email ?? null,
      createdBy: i.createdBy,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
      uses: i.uses,
      state,
    };
  }

  /** Write the invitations: all of them (one organisation), or the one workspace's. */
  private persistInvites(orgId: string): void {
    if (this.split) this.writeInvitesDoc(orgId);
    else this.store.writeDoc(INVITES_DOC, { invites: this.invites, removed: this.removals });
  }

  /**
   * Make an invitation link to a workspace. The token is answered once, here; only its hash is
   * kept. With an email the link is for that address alone and works once; without, anyone who
   * has the link may join until it expires or is revoked.
   */
  createInvite(
    orgId: string,
    by: string,
    opts: { role?: WorkspaceRole | undefined; email?: string | undefined } = {},
    now: Date = new Date(),
  ): { invite: InviteView; token: string } {
    this.orgOr404(orgId);
    const email = opts.email?.trim().toLowerCase();
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))
      throw new WorkspaceError("invalid", "That does not look like an email address.");
    const open = this.invites.filter(
      (i) => i.orgId === orgId && this.inviteView(i, now).state === "open",
    ).length;
    if (open >= this.limits.invites)
      throw new WorkspaceError(
        "conflict",
        `A workspace keeps ${this.limits.invites} invitations open. Withdraw one you no longer need. ${raise("HENOSIS_MAX_INVITES")}`,
      );
    const token = randomBytes(24).toString("base64url");
    const invite: Invite = {
      id: randomBytes(6).toString("hex"),
      orgId,
      tokenHash: hashToken(token),
      role: opts.role ?? "member",
      ...(email ? { email } : {}),
      createdBy: by,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
      uses: 0,
      revoked: false,
    };
    this.invites.push(invite);
    this.persistInvites(orgId);
    return { invite: this.inviteView(invite, now), token };
  }

  /** A workspace's invitations, newest first. */
  invitesOf(orgId: string, now: Date = new Date()): InviteView[] {
    return this.invites
      .filter((i) => i.orgId === orgId)
      .map((i) => this.inviteView(i, now))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Revoke an invitation; false when the workspace has none with that id. */
  revokeInvite(orgId: string, inviteId: string): boolean {
    const i = this.invites.find((x) => x.orgId === orgId && x.id === inviteId);
    if (!i) return false;
    i.revoked = true;
    this.persistInvites(orgId);
    return true;
  }

  /** What an invitation link leads to, for the page that asks "Join Acme?"; null for a link that does not exist. */
  inviteByToken(
    token: string,
    now: Date = new Date(),
  ): { invite: InviteView; workspace: { id: string; name: string } } | null {
    const i = this.invites.find((x) => x.tokenHash === hashToken(token));
    const org = i ? this.orgs.orgs.find((o) => o.id === i.orgId) : undefined;
    if (!i || !org) return null;
    return { invite: this.inviteView(i, now), workspace: { id: org.id, name: org.name } };
  }

  /**
   * Accept an invitation: the person joins the workspace with the invitation's role (a person
   * already in it keeps the higher of the two). Refused for a link that is revoked, expired,
   * used up, or addressed to someone else.
   */
  acceptInvite(
    token: string,
    who: PersonSeed,
    now: Date = new Date(),
  ): { id: string; name: string } {
    const found = this.inviteByToken(token, now);
    const i = found ? this.invites.find((x) => x.id === found.invite.id) : undefined;
    if (!found || !i) throw new WorkspaceError("not_found", "This invitation does not exist.");
    if (found.invite.state !== "open")
      throw new WorkspaceError(
        "forbidden",
        found.invite.state === "expired"
          ? "This invitation has expired. Ask for a new one."
          : found.invite.state === "used"
            ? "This invitation was already used."
            : "This invitation was withdrawn.",
      );
    // `who.email` is an address the sign-in proved (auth.ts); an invitation for an address is
    // for the person who can show they hold it.
    if (i.email && i.email !== who.email?.trim().toLowerCase())
      throw new WorkspaceError(
        "forbidden",
        `This invitation is for ${i.email}. Sign in with that address.`,
      );
    // Removal sticks: a link made before a person was taken out does not bring them back.
    const removed = this.removals.find((r) => r.orgId === i.orgId && r.userId === who.userId);
    if (removed && Date.parse(removed.at) >= Date.parse(i.createdAt))
      throw new WorkspaceError(
        "forbidden",
        "You are no longer in this workspace. Ask an admin for a new invitation.",
      );
    const current = this.orgRole(who.userId, i.orgId);
    const role: WorkspaceRole = current === "admin" || i.role === "admin" ? "admin" : "member";
    this.place(who, (u) => {
      u.orgs = [...u.orgs.filter((m) => m.orgId !== i.orgId), { orgId: i.orgId, role }];
    });
    i.uses += 1;
    this.persistInvites(i.orgId);
    return found.workspace;
  }

  // ---- what directory sync and the token checks need (scim.ts, server.ts) ------------------

  /**
   * Put a person in a workspace with a role and no invitation: the company's directory said
   * they are one of its people (scim.ts). A removal that stood in the way of older
   * invitations is lifted, as it is when an operator grants an admin.
   */
  admitMember(orgId: string, who: PersonSeed, role: WorkspaceRole): void {
    this.orgOr404(orgId);
    this.place(who, (u) => {
      u.orgs = [...u.orgs.filter((m) => m.orgId !== orgId), { orgId, role }];
    });
    const kept = this.removals.filter((r) => !(r.orgId === orgId && r.userId === who.userId));
    if (kept.length !== this.removals.length) {
      this.removals.splice(0, this.removals.length, ...kept);
      this.persistInvites(orgId);
    }
  }

  /**
   * Forget what the directory's groups gave one person (oidc): their sign-in ended, or the
   * directory took them out. They are who users.json says until a verified token names them
   * again, when their groups are read afresh. True when something was forgotten.
   */
  dropGranted(userId: string): boolean {
    const nothing = { orgs: [], teams: [], projects: [] };
    let changed = false;
    const kept = this.resolved.get(userId);
    if (kept) {
      const who = { userId, name: kept.name, email: kept.email ?? null };
      const next = mergeSsoUser(this.users.get(userId) ?? null, who, nothing);
      if (JSON.stringify(next) !== JSON.stringify(kept)) changed = true;
      this.resolved.set(userId, next);
    }
    const seen = this.directory.get(userId);
    if (seen && seen.orgs.length + seen.teams.length + seen.projects.length > 0) {
      this.directory.set(userId, { ...seen, ...nothing });
      this.persistDirectory(userId);
      changed = true;
    }
    if (changed) this.placing = null;
    return changed;
  }
}
