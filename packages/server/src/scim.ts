/**
 * Directory sync: what a company's identity provider pushes over SCIM 2.0 (scimApi.ts), kept
 * per workspace, and what it means for who is in the workspace (docs/07_security_and_compliance.md,
 * "Directory sync").
 *
 * A workspace's directory is three kinds of document of its own, never the `orgs` or `users`
 * documents: `scim-head.<workspace>` (the provisioning tokens, hashed, and the settings),
 * `scim-users.<workspace>.<xx>` and `scim-groups.<workspace>.<xx>` (the pushed users and
 * groups, spread over 256 small documents by the first characters of their id, so one change
 * rewrites a few records and never everyone).
 *
 * What the directory says becomes who is in the workspace through the registry (orgs.ts):
 *
 * - A pushed user is linked to a person: at their first sign-in, when the token they show
 *   proves the directory's `externalId` (its subject) or an address the directory lists
 *   (a verified email, never an unproven one); or at once, on a one-organisation server under
 *   company sign-in whose admin said the `externalId` is the sign-in subject. A linked, active
 *   user is a member of the workspace with no invitation.
 * - `active: false` or a delete takes the person out at once (the server closes their sockets
 *   and ends their sessions). On a one-organisation server they are also refused at sign-in
 *   from then on, because that server shows itself to anyone who can sign in.
 * - A pushed group is a team: made on the first push, its members placed as members of it. An
 *   admin can map a group to "leads of a team" or to "admins of the workspace" instead.
 * - The last admin of a workspace is never taken out or lowered by the directory: the change
 *   is refused with a sentence the identity provider shows.
 * - A person the directory manages is not changed by hand: `refusal` is the sentence the
 *   routes that change a role, a team place or a membership answer with.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { type OrgRegistry, WorkspaceError } from "./orgs.js";
import type { LiveStore } from "./store/index.js";

export const SCIM_HEAD_PREFIX = "scim-head.";
export const SCIM_USERS_PREFIX = "scim-users.";
export const SCIM_GROUPS_PREFIX = "scim-groups.";

/** What a provisioning token starts with, so a scanner and a person can tell what it is. */
export const SCIM_TOKEN_PREFIX = "hscim_";
/** How many provisioning tokens a workspace may have live at once (two lets one be rotated). */
export const MAX_SCIM_TOKENS = 5;
/** How many users and groups one workspace's directory holds, and members one group. */
export const MAX_SCIM_USERS = 50_000;
export const MAX_SCIM_GROUPS = 2_000;
export const MAX_SCIM_GROUP_MEMBERS = 50_000;
/** How often a token's "last used" is written down at most. */
const TOKEN_USED_EVERY_MS = 5 * 60 * 1000;
/** How many people a directory remembers having removed (a one-organisation server refuses them). */
const MAX_GONE = 20_000;

/** A refusal in SCIM's own shape (RFC 7644, 3.12): the status, a sentence, and its `scimType`. */
export class ScimError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 429 | 500 | 501 | 503,
    message: string,
    readonly scimType?:
      | "invalidFilter"
      | "invalidSyntax"
      | "invalidPath"
      | "invalidValue"
      | "noTarget"
      | "uniqueness"
      | "mutability"
      | "tooMany",
  ) {
    super(message);
    this.name = "ScimError";
  }
}

const Email = z.object({
  value: z.string().min(1).max(254),
  type: z.string().max(40).optional(),
  primary: z.boolean().optional(),
});

const ScimUser = z.object({
  id: z.string().min(1),
  userName: z.string().min(1).max(256),
  externalId: z.string().max(256).optional(),
  name: z
    .object({
      givenName: z.string().max(120).optional(),
      familyName: z.string().max(120).optional(),
      formatted: z.string().max(240).optional(),
    })
    .optional(),
  displayName: z.string().max(240).optional(),
  emails: z.array(Email).max(10).default([]),
  active: z.boolean().default(true),
  /** The person here this user is: null until their sign-in is matched. */
  userId: z.string().nullable().default(null),
  /** How the link was made: by the token's subject, a verified address, or ahead of sign-in. */
  linkedBy: z.enum(["subject", "email", "early"]).optional(),
  /** On a server of workspaces: the person left by themselves and is not brought back. */
  declined: z.boolean().optional(),
  created: z.string(),
  modified: z.string(),
});
export type ScimUser = z.infer<typeof ScimUser>;

const GroupMap = z.union([
  z.object({ kind: z.literal("team"), teamId: z.string().min(1) }),
  z.object({ kind: z.literal("leads"), teamId: z.string().min(1) }),
  z.object({ kind: z.literal("admins") }),
]);
/** What being in a group means here: a member of a team, a lead of one, or an admin of the workspace. */
export type GroupMap = z.infer<typeof GroupMap>;

const ScimGroup = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).max(240),
  externalId: z.string().max(256).optional(),
  /** The ids of the pushed users in it. */
  members: z.array(z.string()).default([]),
  map: GroupMap,
  created: z.string(),
  modified: z.string(),
});
export type ScimGroup = z.infer<typeof ScimGroup>;

const TokenRow = z.object({
  id: z.string(),
  /** SHA-256 of the token; the token itself is shown once, to the admin who made it. */
  hash: z.string(),
  label: z.string().default(""),
  createdBy: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable().default(null),
  revokedAt: z.string().nullable().default(null),
  revokedBy: z.string().optional(),
});
type TokenRow = z.infer<typeof TokenRow>;

/** How a pushed user becomes a person here: at their sign-in, or ahead of it by `externalId`. */
export type DirectoryIds = "signin" | "externalId";

const Head = z.object({
  orgId: z.string(),
  tokens: z.array(TokenRow).default([]),
  ids: z.enum(["signin", "externalId"]).default("signin"),
  /** People the directory deleted, by person id, with when. */
  gone: z.record(z.string(), z.string()).default({}),
});
type Head = z.infer<typeof Head>;

const UsersDoc = z.object({ orgId: z.string(), users: z.array(ScimUser).default([]) });
const GroupsDoc = z.object({ orgId: z.string(), groups: z.array(ScimGroup).default([]) });

/** A token as Settings shows it: never the token or its hash. */
export interface DirectoryTokenView {
  id: string;
  label: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** A pushed group as Settings shows it. */
export interface DirectoryGroupView {
  id: string;
  displayName: string;
  members: number;
  map: GroupMap;
}

/** A pushed user as Settings shows them. */
export interface DirectoryPersonView {
  id: string;
  name: string;
  userName: string;
  /** `member`: in the workspace. `waiting`: not signed in yet. `inactive`: deactivated. `left`: left by themselves. */
  state: "member" | "waiting" | "inactive" | "left";
}

export interface DirectoryCounts {
  users: number;
  members: number;
  waiting: number;
  inactive: number;
  groups: number;
}

/** What a user or a group is written from: what the identity provider sent, already read. */
export interface ScimUserInput {
  userName: string;
  externalId?: string | undefined;
  name?: ScimUser["name"];
  displayName?: string | undefined;
  emails: ScimUser["emails"];
  active: boolean;
}
export interface ScimGroupInput {
  displayName: string;
  externalId?: string | undefined;
  members: string[];
}

export interface DirectoryDeps {
  store: LiveStore;
  orgs: OrgRegistry;
  /**
   * The directory took a person out of a workspace: the server closes their sockets, ends
   * their sessions and lets go of what it held of them there.
   */
  onRemoved: (orgId: string, userId: string) => void;
  /** A person's role or team place changed: what they may do follows at once. */
  onRole: (orgId: string, userId: string) => void;
  /** A row of the workspace's audit trail: an act and one sentence; `by` is null for the directory itself. */
  audit: (orgId: string, by: string | null, act: string, note: string) => void;
  /**
   * Whether a pushed user can be made a person before they sign in: a one-organisation server
   * under company sign-in, where the directory and the sign-in are the same company's.
   */
  canListEarly: () => boolean;
  /** Whether a person losing the workspace is refused at sign-in too (a one-organisation server). */
  blocks: () => boolean;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

interface OrgDir {
  head: Head;
  users: Map<string, ScimUser>;
  groups: Map<string, ScimGroup>;
  /** A group's members as a set, for the lookups a projection makes. */
  memberSets: Map<string, Set<string>>;
  byName: Map<string, string>;
  byExternal: Map<string, string>;
  byPerson: Map<string, string>;
}

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");
const lower = (s: string): string => s.trim().toLowerCase();
const looksLikeEmail = (s: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

/** The part of a document's name that stands for a workspace: its id where that is safe, else a hash. */
export function scimOrgKey(orgId: string): string {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(orgId)
    ? orgId
    : `h-${createHash("sha256").update(orgId).digest("hex").slice(0, 24)}`;
}

/** The name a pushed user goes by: what the directory calls them, else their user name. */
export function scimDisplayName(u: Pick<ScimUser, "displayName" | "name" | "userName">): string {
  const parts = [u.name?.givenName, u.name?.familyName].filter(Boolean).join(" ");
  return (u.displayName?.trim() || u.name?.formatted?.trim() || parts.trim() || u.userName).slice(
    0,
    80,
  );
}

/** The addresses a pushed user may prove at sign-in: their listed emails, and a user name that is one. */
function addressesOf(u: ScimUser): string[] {
  const out = new Set<string>();
  for (const e of u.emails) if (looksLikeEmail(e.value.trim())) out.add(lower(e.value));
  if (looksLikeEmail(u.userName.trim())) out.add(lower(u.userName));
  return [...out];
}

function primaryEmail(u: ScimUser): string | null {
  const e = u.emails.find((x) => x.primary) ?? u.emails[0];
  if (e && looksLikeEmail(e.value.trim())) return lower(e.value);
  return looksLikeEmail(u.userName.trim()) ? lower(u.userName) : null;
}

export class Directory {
  private readonly dirs = new Map<string, OrgDir>();
  /** Token hash to workspace, for the one lookup every SCIM request makes. */
  private readonly tokens = new Map<string, { orgId: string; id: string }>();
  /**
   * Pushed users nobody has signed in as yet, by what a sign-in may prove: `x:<externalId>`,
   * `n:<user name>`, `e:<address>`. Each value is `<workspace>\n<user id>`.
   */
  private readonly waiting = new Map<string, Set<string>>();
  private readonly deps: DirectoryDeps;

  constructor(deps: DirectoryDeps) {
    this.deps = deps;
    this.load();
  }

  private now(): string {
    return new Date(this.deps.now?.() ?? Date.now()).toISOString();
  }

  // ---- documents ---------------------------------------------------------------------------

  private load(): void {
    this.dirs.clear();
    this.tokens.clear();
    this.waiting.clear();
    const names = this.deps.store.listDocs();
    for (const name of names) {
      if (!name.startsWith(SCIM_HEAD_PREFIX)) continue;
      const head = Head.safeParse(this.deps.store.readDoc(name));
      if (!head.success) continue;
      this.dirs.set(head.data.orgId, this.emptyDir(head.data));
    }
    for (const name of names) {
      if (name.startsWith(SCIM_USERS_PREFIX)) {
        const doc = UsersDoc.safeParse(this.deps.store.readDoc(name));
        if (!doc.success) continue;
        const dir = this.dirs.get(doc.data.orgId);
        if (dir) for (const u of doc.data.users) dir.users.set(u.id, u);
      } else if (name.startsWith(SCIM_GROUPS_PREFIX)) {
        const doc = GroupsDoc.safeParse(this.deps.store.readDoc(name));
        if (!doc.success) continue;
        const dir = this.dirs.get(doc.data.orgId);
        if (dir) for (const g of doc.data.groups) dir.groups.set(g.id, g);
      }
    }
    for (const [orgId, dir] of this.dirs) {
      for (const t of dir.head.tokens)
        if (!t.revokedAt) this.tokens.set(t.hash, { orgId, id: t.id });
      for (const u of dir.users.values()) this.index(orgId, dir, u);
      for (const g of dir.groups.values()) dir.memberSets.set(g.id, new Set(g.members));
    }
  }

  /** Read the directories again when another process of a shared store wrote one of their documents. */
  reload(changed: readonly string[]): void {
    if (changed.some((n) => n.startsWith("scim-"))) this.load();
  }

  private emptyDir(head: Head): OrgDir {
    return {
      head,
      users: new Map(),
      groups: new Map(),
      memberSets: new Map(),
      byName: new Map(),
      byExternal: new Map(),
      byPerson: new Map(),
    };
  }

  private dir(orgId: string): OrgDir | null {
    return this.dirs.get(orgId) ?? null;
  }

  private ensureDir(orgId: string): OrgDir {
    let dir = this.dirs.get(orgId);
    if (!dir) {
      dir = this.emptyDir({ orgId, tokens: [], ids: "signin", gone: {} });
      this.dirs.set(orgId, dir);
    }
    return dir;
  }

  private persistHead(orgId: string, dir: OrgDir): void {
    this.deps.store.writeDoc(`${SCIM_HEAD_PREFIX}${scimOrgKey(orgId)}`, dir.head);
  }

  private persistUsers(orgId: string, dir: OrgDir, ids: Iterable<string>): void {
    const shards = new Set<string>();
    for (const id of ids) shards.add(id.slice(0, 2));
    for (const shard of shards)
      this.deps.store.writeDoc(`${SCIM_USERS_PREFIX}${scimOrgKey(orgId)}.${shard}`, {
        orgId,
        users: [...dir.users.values()].filter((u) => u.id.startsWith(shard)),
      });
  }

  private persistGroups(orgId: string, dir: OrgDir, ids: Iterable<string>): void {
    const shards = new Set<string>();
    for (const id of ids) shards.add(id.slice(0, 2));
    for (const shard of shards)
      this.deps.store.writeDoc(`${SCIM_GROUPS_PREFIX}${scimOrgKey(orgId)}.${shard}`, {
        orgId,
        groups: [...dir.groups.values()].filter((g) => g.id.startsWith(shard)),
      });
  }

  private waitKeys(u: ScimUser): string[] {
    // A deactivated user waits too: the person they are is taken out when they are known.
    if (u.userId || u.declined) return [];
    const keys = [`n:${lower(u.userName)}`, ...addressesOf(u).map((a) => `e:${a}`)];
    if (u.externalId) keys.push(`x:${u.externalId}`);
    return keys;
  }

  private index(orgId: string, dir: OrgDir, u: ScimUser): void {
    dir.byName.set(lower(u.userName), u.id);
    if (u.externalId) dir.byExternal.set(u.externalId, u.id);
    if (u.userId) dir.byPerson.set(u.userId, u.id);
    const ref = `${orgId}\n${u.id}`;
    for (const key of this.waitKeys(u)) {
      let set = this.waiting.get(key);
      if (!set) {
        set = new Set();
        this.waiting.set(key, set);
      }
      set.add(ref);
    }
  }

  private unindex(orgId: string, dir: OrgDir, u: ScimUser): void {
    if (dir.byName.get(lower(u.userName)) === u.id) dir.byName.delete(lower(u.userName));
    if (u.externalId && dir.byExternal.get(u.externalId) === u.id)
      dir.byExternal.delete(u.externalId);
    if (u.userId && dir.byPerson.get(u.userId) === u.id) dir.byPerson.delete(u.userId);
    const ref = `${orgId}\n${u.id}`;
    for (const key of this.waitKeys(u)) {
      const set = this.waiting.get(key);
      set?.delete(ref);
      if (set && set.size === 0) this.waiting.delete(key);
    }
  }

  // ---- provisioning tokens -----------------------------------------------------------------

  /** Whether the workspace has a directory at all (a token was ever made for it). */
  has(orgId: string): boolean {
    return this.dirs.has(orgId);
  }

  /**
   * Make a provisioning token. It is answered once, here; only its hash is kept. Refused when
   * the workspace already has `MAX_SCIM_TOKENS` live ones.
   */
  createToken(
    orgId: string,
    by: string,
    rawLabel: unknown,
  ): { token: string; view: DirectoryTokenView } {
    const dir = this.ensureDir(orgId);
    const live = dir.head.tokens.filter((t) => !t.revokedAt).length;
    if (live >= MAX_SCIM_TOKENS)
      throw new WorkspaceError(
        "conflict",
        `A workspace keeps ${MAX_SCIM_TOKENS} provisioning tokens at once. Revoke one you no longer use.`,
      );
    const label = typeof rawLabel === "string" ? rawLabel.trim().replace(/\s+/g, " ") : "";
    if (label.length > 60)
      throw new WorkspaceError("invalid", "A token's label is at most 60 characters.");
    const token = `${SCIM_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const row: TokenRow = {
      id: randomBytes(6).toString("hex"),
      hash: hashOf(token),
      label,
      createdBy: by,
      createdAt: this.now(),
      lastUsedAt: null,
      revokedAt: null,
    };
    // The newest first; revoked ones are kept a while as a record, never more than twenty.
    dir.head.tokens = [row, ...dir.head.tokens].slice(0, 20);
    this.tokens.set(row.hash, { orgId, id: row.id });
    this.persistHead(orgId, dir);
    this.deps.audit(
      orgId,
      by,
      "directory token made",
      label
        ? `A provisioning token for directory sync was made (${label})`
        : "A provisioning token for directory sync was made",
    );
    return { token, view: this.tokenView(row) };
  }

  /** Revoke a token: the identity provider is refused from its next request. False when there is none. */
  revokeToken(orgId: string, tokenId: string, by: string): boolean {
    const dir = this.dir(orgId);
    const row = dir?.head.tokens.find((t) => t.id === tokenId);
    if (!dir || !row) return false;
    if (row.revokedAt) return true;
    row.revokedAt = this.now();
    row.revokedBy = by;
    this.tokens.delete(row.hash);
    this.persistHead(orgId, dir);
    this.deps.audit(
      orgId,
      by,
      "directory token revoked",
      row.label
        ? `A provisioning token for directory sync was revoked (${row.label})`
        : "A provisioning token for directory sync was revoked",
    );
    return true;
  }

  private tokenView(t: TokenRow): DirectoryTokenView {
    return {
      id: t.id,
      label: t.label,
      createdBy: t.createdBy,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      revokedAt: t.revokedAt,
    };
  }

  tokensOf(orgId: string): DirectoryTokenView[] {
    return (this.dir(orgId)?.head.tokens ?? []).map((t) => this.tokenView(t));
  }

  /** The workspace a provisioning token is for; null for a token that is unknown or revoked. */
  orgOfToken(token: string | null | undefined): string | null {
    if (!token?.startsWith(SCIM_TOKEN_PREFIX) || token.length > 200) return null;
    const found = this.tokens.get(hashOf(token));
    if (!found) return null;
    const dir = this.dir(found.orgId);
    const row = dir?.head.tokens.find((t) => t.id === found.id);
    if (!dir || !row || row.revokedAt) return null;
    // A workspace that no longer exists has no directory either.
    if (!this.deps.orgs.orgs.orgs.some((o) => o.id === found.orgId)) return null;
    const at = this.deps.now?.() ?? Date.now();
    if (!row.lastUsedAt || at - Date.parse(row.lastUsedAt) > TOKEN_USED_EVERY_MS) {
      row.lastUsedAt = new Date(at).toISOString();
      this.persistHead(found.orgId, dir);
    }
    return found.orgId;
  }

  // ---- reading -----------------------------------------------------------------------------

  user(orgId: string, id: string): ScimUser | null {
    return this.dir(orgId)?.users.get(id) ?? null;
  }

  /** Every pushed user of a workspace, oldest first (a stable order for `startIndex`). */
  users(orgId: string): ScimUser[] {
    return [...(this.dir(orgId)?.users.values() ?? [])].sort(
      (a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id),
    );
  }

  userByName(orgId: string, userName: string): ScimUser | null {
    const dir = this.dir(orgId);
    const id = dir?.byName.get(lower(userName));
    return (id && dir?.users.get(id)) || null;
  }

  userByExternal(orgId: string, externalId: string): ScimUser | null {
    const dir = this.dir(orgId);
    const id = dir?.byExternal.get(externalId);
    return (id && dir?.users.get(id)) || null;
  }

  group(orgId: string, id: string): ScimGroup | null {
    return this.dir(orgId)?.groups.get(id) ?? null;
  }

  groups(orgId: string): ScimGroup[] {
    return [...(this.dir(orgId)?.groups.values() ?? [])].sort(
      (a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id),
    );
  }

  /** The groups a pushed user is in. */
  groupsOfUser(orgId: string, id: string): ScimGroup[] {
    const dir = this.dir(orgId);
    if (!dir) return [];
    return [...dir.groups.values()].filter((g) => dir.memberSets.get(g.id)?.has(id));
  }

  /** The pushed user a person of the workspace is, while the directory manages them; null otherwise. */
  managed(orgId: string, userId: string | null | undefined): ScimUser | null {
    const dir = this.dir(orgId);
    const id = userId ? dir?.byPerson.get(userId) : undefined;
    const u = id ? dir?.users.get(id) : undefined;
    return u?.active && !u.declined ? u : null;
  }

  /** Whether any group of the workspace maps to its admins: then the directory decides who is one. */
  adminsMapped(orgId: string): boolean {
    for (const g of this.dir(orgId)?.groups.values() ?? [])
      if (g.map.kind === "admins") return true;
    return false;
  }

  private teamsMapped(dir: OrgDir): Set<string> {
    const out = new Set<string>();
    for (const g of dir.groups.values()) if (g.map.kind !== "admins") out.add(g.map.teamId);
    return out;
  }

  /**
   * Why a person is not changed by hand, as a sentence; null when they may be. `what` is the
   * change asked for: their role in the workspace, taking them out of it, or their place in a
   * team. A person on a server of workspaces may always leave by themselves.
   */
  refusal(
    orgId: string,
    userId: string,
    what: "role" | "remove" | "team",
    more: { teamId?: string | undefined; self?: boolean | undefined } = {},
  ): string | null {
    const dir = this.dir(orgId);
    const u = this.managed(orgId, userId);
    if (!dir || !u) return null;
    const name = scimDisplayName(u);
    const tail = "Change it in your identity provider.";
    if (what === "remove") {
      if (more.self && this.deps.orgs.strict) return null;
      return `${name} is managed by directory sync and cannot be removed here. Deactivate them in your identity provider.`;
    }
    if (what === "role")
      return this.adminsMapped(orgId)
        ? `${name} is managed by directory sync, and a directory group decides who is an admin. ${tail}`
        : null;
    if (more.teamId && this.teamsMapped(dir).has(more.teamId))
      return `${name} is managed by directory sync, and this team comes from a directory group. ${tail}`;
    return null;
  }

  /** A managed person left a workspace of a server of workspaces by themselves: they are not brought back. */
  selfLeft(orgId: string, userId: string): void {
    const dir = this.dir(orgId);
    const u = this.managed(orgId, userId);
    if (!dir || !u) return;
    this.unindex(orgId, dir, u);
    u.declined = true;
    u.modified = this.now();
    this.index(orgId, dir, u);
    this.persistUsers(orgId, dir, [u.id]);
  }

  /**
   * Whether a person is refused at sign-in: on a one-organisation server, someone every
   * directory that knows them has deactivated or deleted.
   */
  blocked(userId: string | null | undefined): boolean {
    if (!userId || this.dirs.size === 0 || !this.deps.blocks()) return false;
    let known = false;
    for (const dir of this.dirs.values()) {
      const id = dir.byPerson.get(userId);
      const u = id ? dir.users.get(id) : undefined;
      if (u?.active) return false;
      if (u || dir.head.gone[userId]) known = true;
    }
    return known;
  }

  /** Whether the directory took this person out of the workspace (their private sessions may be taken over). */
  gone(orgId: string, userId: string): boolean {
    const dir = this.dir(orgId);
    if (!dir) return false;
    const id = dir.byPerson.get(userId);
    const u = id ? dir.users.get(id) : undefined;
    if (u) return !u.active;
    return Boolean(dir.head.gone[userId]);
  }

  // ---- Settings ----------------------------------------------------------------------------

  ids(orgId: string): DirectoryIds {
    return this.dir(orgId)?.head.ids ?? "signin";
  }

  private stateOf(orgId: string, u: ScimUser): DirectoryPersonView["state"] {
    if (!u.active) return "inactive";
    if (u.declined) return "left";
    return u.userId && this.deps.orgs.isMember(u.userId, orgId) ? "member" : "waiting";
  }

  counts(orgId: string): DirectoryCounts {
    const out: DirectoryCounts = { users: 0, members: 0, waiting: 0, inactive: 0, groups: 0 };
    const dir = this.dir(orgId);
    if (!dir) return out;
    out.groups = dir.groups.size;
    for (const u of dir.users.values()) {
      out.users += 1;
      const state = this.stateOf(orgId, u);
      if (state === "member") out.members += 1;
      else if (state === "waiting") out.waiting += 1;
      else out.inactive += 1;
    }
    return out;
  }

  /** The pushed users in one state, by name, filtered: a page is cut from this by the route. */
  people(
    orgId: string,
    state: DirectoryPersonView["state"] | null,
    q: string,
  ): DirectoryPersonView[] {
    const needle = q.trim().toLowerCase();
    const out: DirectoryPersonView[] = [];
    for (const u of this.dir(orgId)?.users.values() ?? []) {
      const s = this.stateOf(orgId, u);
      if (state && s !== state) continue;
      const name = scimDisplayName(u);
      if (needle && !name.toLowerCase().includes(needle) && !lower(u.userName).includes(needle))
        continue;
      out.push({ id: u.id, name, userName: u.userName, state: s });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  groupViews(orgId: string): DirectoryGroupView[] {
    return this.groups(orgId)
      .map((g) => ({ id: g.id, displayName: g.displayName, members: g.members.length, map: g.map }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
  }

  /**
   * How pushed users become people: at their sign-in (`signin`), or ahead of it with the
   * directory's `externalId` as the person's id (`externalId`), which only a one-organisation
   * server under company sign-in can promise. Changing it re-links the users nobody has
   * signed in as yet.
   */
  setIds(orgId: string, ids: unknown, by: string): DirectoryIds {
    if (ids !== "signin" && ids !== "externalId")
      throw new WorkspaceError("invalid", 'The setting is "signin" or "externalId".');
    if (ids === "externalId" && !this.deps.canListEarly())
      throw new WorkspaceError(
        "invalid",
        "People can be listed before they sign in only on a one-organisation server under company sign-in (OpenID Connect), where the directory's externalId is the subject of the sign-in token.",
      );
    const dir = this.ensureDir(orgId);
    if (dir.head.ids === ids) return ids;
    dir.head.ids = ids;
    this.persistHead(orgId, dir);
    const touched: string[] = [];
    for (const u of [...dir.users.values()]) {
      if (ids === "externalId") {
        if (this.linkEarly(orgId, dir, u)) touched.push(u.id);
      } else if (u.linkedBy === "early" && u.userId && !this.deps.orgs.resolved.has(u.userId)) {
        // Nobody ever signed in as this id: the guess is taken back, and the next sign-in decides.
        const was = u.userId;
        const unlink = () => this.setLink(orgId, dir, u, null);
        const relink = () => this.setLink(orgId, dir, u, was, "early");
        if (this.wouldEndAdmins(orgId, dir, unlink, relink)) continue;
        if (this.deps.orgs.isMember(was, orgId)) {
          this.deps.orgs.removeMember(orgId, was);
          this.deps.onRemoved(orgId, was);
        }
        this.setLink(orgId, dir, u, null);
        touched.push(u.id);
      }
    }
    this.persistUsers(orgId, dir, touched);
    for (const id of touched) {
      const u = dir.users.get(id);
      if (u) this.project(orgId, dir, u);
    }
    this.deps.audit(
      orgId,
      by,
      "directory setting changed",
      ids === "externalId"
        ? "Directory sync now lists people before they sign in, by the directory's externalId"
        : "Directory sync now matches people to the directory at their first sign-in",
    );
    return ids;
  }

  /** Map a group to a team's members, a team's leads or the workspace's admins. */
  setGroupMap(orgId: string, groupId: string, raw: unknown, by: string): DirectoryGroupView {
    const dir = this.dir(orgId);
    const g = dir?.groups.get(groupId);
    if (!dir || !g) throw new WorkspaceError("not_found", "That directory group does not exist.");
    const parsed = GroupMap.safeParse(raw);
    if (!parsed.success)
      throw new WorkspaceError(
        "invalid",
        'A group maps to { "kind": "team", "teamId" }, { "kind": "leads", "teamId" } or { "kind": "admins" }.',
      );
    const map = parsed.data;
    const org = this.deps.orgs.orgs.orgs.find((o) => o.id === orgId);
    if (map.kind !== "admins" && !org?.teams.some((t) => t.id === map.teamId))
      throw new WorkspaceError("not_found", "That team is not in this workspace.");
    const before = g.map;
    if (JSON.stringify(before) === JSON.stringify(map))
      return { id: g.id, displayName: g.displayName, members: g.members.length, map };
    const apply = () => {
      g.map = map;
    };
    const undo = () => {
      g.map = before;
    };
    // A group that stops naming the admins takes that from the people it alone gave it to.
    const losing = map.kind === "admins" ? [] : this.adminsBy(dir, g);
    if (this.endsAdmins(orgId, losing))
      throw new WorkspaceError(
        "conflict",
        `${g.displayName} names the only admins of the workspace. Make another person an admin first (Settings, Workspace, Members), then change what the group means.`,
      );
    if (this.wouldEndAdmins(orgId, dir, apply, undo))
      throw new WorkspaceError(
        "conflict",
        "That mapping would leave the workspace with no admin: once a group decides who is an admin, the people the directory manages outside it are members. Put an admin in the group first, or keep one admin the directory does not manage.",
      );
    apply();
    g.modified = this.now();
    this.persistGroups(orgId, dir, [g.id]);
    this.lower(orgId, losing);
    const also = before.kind === "admins" ? [] : [before.teamId];
    // Everyone the directory manages follows: with a group for admins, it decides for all of them.
    const affected =
      map.kind === "admins" || before.kind === "admins" ? [...dir.users.keys()] : g.members;
    for (const id of affected) {
      const u = dir.users.get(id);
      if (u) this.project(orgId, dir, u, also);
    }
    const teamName = (id: string) => org?.teams.find((t) => t.id === id)?.name ?? id;
    this.deps.audit(
      orgId,
      by,
      "directory group mapped",
      map.kind === "admins"
        ? `Directory group ${g.displayName} now names the admins of the workspace`
        : map.kind === "leads"
          ? `Directory group ${g.displayName} now names the leads of ${teamName(map.teamId)}`
          : `Directory group ${g.displayName} now names the members of ${teamName(map.teamId)}`,
    );
    return { id: g.id, displayName: g.displayName, members: g.members.length, map };
  }

  // ---- what the directory means for the workspace ------------------------------------------

  private setLink(
    orgId: string,
    dir: OrgDir,
    u: ScimUser,
    userId: string | null,
    by?: ScimUser["linkedBy"],
  ): void {
    this.unindex(orgId, dir, u);
    u.userId = userId;
    if (userId && by) u.linkedBy = by;
    else delete u.linkedBy;
    if (!userId) delete u.declined;
    this.index(orgId, dir, u);
  }

  /** Link a user ahead of sign-in where the workspace asked for it; true when it was linked. */
  private linkEarly(orgId: string, dir: OrgDir, u: ScimUser): boolean {
    if (dir.head.ids !== "externalId" || !this.deps.canListEarly()) return false;
    if (u.userId || !u.externalId || !u.active) return false;
    // One person is one pushed user: a second record with the same id stays unlinked.
    if (dir.byPerson.has(u.externalId)) return false;
    this.setLink(orgId, dir, u, u.externalId, "early");
    return true;
  }

  /** A workspace's people by the address their row holds, for a few seconds: a first sync pushes thousands. */
  private readonly byEmail = new Map<
    string,
    { at: number; people: string; ids: Map<string, string | null> }
  >();

  private memberByEmail(orgId: string, addresses: readonly string[]): string | null {
    if (addresses.length === 0) return null;
    const now = Date.now();
    let known = this.byEmail.get(orgId);
    // Read again when somebody joined or was first seen since, and every few seconds anyway.
    const people = `${this.deps.orgs.users.size}:${this.deps.orgs.resolved.size}`;
    if (!known || known.people !== people || now - known.at > 5000) {
      const ids = new Map<string, string | null>();
      for (const m of this.deps.orgs.members(orgId)) {
        if (!m.email) continue;
        const key = lower(m.email);
        // Two people with one address: neither is matched by it.
        ids.set(key, ids.has(key) ? null : m.id);
      }
      known = { at: now, people, ids };
      this.byEmail.set(orgId, known);
    }
    const found = new Set<string>();
    for (const a of addresses) {
      const id = known.ids.get(a);
      if (id) found.add(id);
    }
    return found.size === 1 ? ([...found][0] as string) : null;
  }

  /**
   * Link a pushed user to a person who is already in the workspace: their id is the
   * directory's `externalId` or user name, or the address their row holds (one a sign-in
   * proved, or one whoever runs the server wrote) is one the directory lists. So a member
   * the directory deactivates the minute after it first pushed them is taken out, without
   * waiting for a request of theirs. True when it linked.
   */
  private linkKnown(orgId: string, dir: OrgDir, u: ScimUser): boolean {
    if (u.userId || u.declined) return false;
    const orgs = this.deps.orgs;
    const candidates = [u.externalId, u.userName.trim()].filter((v): v is string => Boolean(v));
    const byId = candidates.find((id) => orgs.isMember(id, orgId));
    const person = byId ?? this.memberByEmail(orgId, addressesOf(u));
    if (!person || dir.byPerson.has(person)) return false;
    this.setLink(orgId, dir, u, person, byId ? "subject" : "email");
    return true;
  }

  private inGroupOf(dir: OrgDir, id: string, pick: (g: ScimGroup) => boolean): boolean {
    for (const g of dir.groups.values())
      if (pick(g) && dir.memberSets.get(g.id)?.has(id)) return true;
    return false;
  }

  /**
   * How many admins the workspace would have with the directory as it stands in memory. An
   * unmanaged person keeps the role they have; a managed one is an admin when a group says so
   * (or, while no group names the admins, when they are one already).
   */
  private adminsNow(orgId: string, dir: OrgDir): number {
    const mapped = this.adminsMapped(orgId);
    let count = 0;
    const counted = new Set<string>();
    for (const m of this.deps.orgs.members(orgId)) {
      counted.add(m.id);
      const id = dir.byPerson.get(m.id);
      const u = id ? dir.users.get(id) : undefined;
      if (!u) {
        if (m.role === "admin") count += 1;
        continue;
      }
      if (!u.active || u.declined) continue;
      if (mapped ? this.inGroupOf(dir, u.id, (g) => g.map.kind === "admins") : m.role === "admin")
        count += 1;
    }
    if (mapped)
      for (const u of dir.users.values())
        if (
          u.userId &&
          u.active &&
          !u.declined &&
          !counted.has(u.userId) &&
          this.inGroupOf(dir, u.id, (g) => g.map.kind === "admins")
        )
          count += 1;
    return count;
  }

  /**
   * Whether a change to the directory would leave the workspace with no admin. `change` is
   * applied to the directory in memory, counted, and taken back by `undo` either way; a
   * workspace that has no admin already is not held to the rule.
   */
  private wouldEndAdmins(
    orgId: string,
    dir: OrgDir,
    change: () => void,
    undo: () => void,
  ): boolean {
    const before = this.deps.orgs.members(orgId).filter((m) => m.role === "admin").length;
    if (before === 0) return false;
    change();
    const after = this.adminsNow(orgId, dir);
    undo();
    return after === 0;
  }

  /** The people who are admins because this group names them, and no other group does. */
  private adminsBy(dir: OrgDir, g: ScimGroup): ScimUser[] {
    if (g.map.kind !== "admins") return [];
    const out: ScimUser[] = [];
    for (const id of g.members) {
      const u = dir.users.get(id);
      if (!u?.userId || !u.active || u.declined) continue;
      if (this.inGroupOf(dir, id, (x) => x.id !== g.id && x.map.kind === "admins")) continue;
      out.push(u);
    }
    return out;
  }

  /** Whether lowering these people to members would leave the workspace with no admin. */
  private endsAdmins(orgId: string, losing: readonly ScimUser[]): boolean {
    const admins = this.deps.orgs.members(orgId).filter((m) => m.role === "admin");
    if (admins.length === 0) return false;
    const ids = new Set(losing.map((u) => u.userId));
    return admins.every((m) => ids.has(m.id));
  }

  /** A group stopped naming the admins: the people it alone made admins are members again. */
  private lower(orgId: string, losing: readonly ScimUser[]): void {
    for (const u of losing) {
      if (!u.userId || this.deps.orgs.orgRole(u.userId, orgId) !== "admin") continue;
      this.deps.orgs.setOrgRole(orgId, u.userId, "member");
      this.deps.audit(
        orgId,
        null,
        "role changed",
        `${scimDisplayName(u)} made a member of the workspace: the directory group that named the admins no longer does`,
      );
      this.deps.onRole(orgId, u.userId);
    }
  }

  /** The sentence an identity provider shows when a change would end the workspace's last admin. */
  private lastAdmin(name: string): ScimError {
    return new ScimError(
      409,
      `${name} is the last admin of the workspace, and a workspace keeps at least one. Make another person an admin in Henosis (Settings, Workspace, Members), or add one to the directory group that names the admins, then try again.`,
    );
  }

  /**
   * Make the workspace agree with what the directory says of one user: in or out of it, an
   * admin or a member where a group decides that, and their place in each team a group maps
   * to (`also` names teams a group mapped to until just now).
   */
  private project(orgId: string, dir: OrgDir, u: ScimUser, also: readonly string[] = []): void {
    const userId = u.userId;
    if (!userId) return;
    const orgs = this.deps.orgs;
    const name = scimDisplayName(u);
    try {
      const member = orgs.isMember(userId, orgId);
      if (!u.active || u.declined) {
        if (member) orgs.removeMember(orgId, userId);
        // What their sign-in's groups granted goes too, and every socket and session of theirs.
        orgs.dropGranted(userId);
        if (member || !u.active) this.deps.onRemoved(orgId, userId);
        return;
      }
      const mapped = this.adminsMapped(orgId);
      const admin = mapped && this.inGroupOf(dir, u.id, (g) => g.map.kind === "admins");
      let changed = false;
      if (!member) {
        orgs.admitMember(
          orgId,
          { userId, name, email: primaryEmail(u) },
          admin ? "admin" : "member",
        );
        this.deps.audit(
          orgId,
          null,
          "member joined",
          `${name} joined through directory sync${admin ? ", as an admin" : ""}`,
        );
        changed = true;
      } else if (mapped) {
        const want = admin ? "admin" : "member";
        if (orgs.orgRole(userId, orgId) !== want) {
          orgs.setOrgRole(orgId, userId, want);
          this.deps.audit(
            orgId,
            null,
            "role changed",
            `${name} made ${admin ? "an admin" : "a member"} of the workspace by a directory group`,
          );
          changed = true;
        }
      }
      const teams = this.teamsMapped(dir);
      for (const t of also) teams.add(t);
      const places = orgs.user(userId)?.teams ?? [];
      for (const teamId of teams) {
        const lead = this.inGroupOf(
          dir,
          u.id,
          (g) => g.map.kind === "leads" && g.map.teamId === teamId,
        );
        const inTeam =
          lead ||
          this.inGroupOf(dir, u.id, (g) => g.map.kind === "team" && g.map.teamId === teamId);
        const want = lead ? "lead" : inTeam ? "member" : null;
        const has = places.find((p) => p.teamId === teamId)?.role ?? null;
        // A manager a file named is a lead and more: the directory does not lower them to one.
        const same = want === has || (want === "lead" && has === "manager");
        if (same) continue;
        orgs.setTeamPlace(orgId, teamId, userId, want);
        changed = true;
      }
      if (changed) this.deps.onRole(orgId, userId);
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === "conflict") throw this.lastAdmin(name);
      throw err;
    }
  }

  /**
   * A verified sign-in: any pushed user this person proves to be (the token's subject is the
   * directory's `externalId` or user name, or the address the sign-in proved is one the
   * directory lists) is linked to them, and they are in the workspace from this moment. True
   * when something was linked.
   */
  seen(who: Principal, subjects: readonly string[] = []): boolean {
    if (!who.verified || this.waiting.size === 0) return false;
    const found = new Map<string, "subject" | "email">();
    for (const s of new Set([who.userId, ...subjects])) {
      for (const ref of this.waiting.get(`x:${s}`) ?? []) found.set(ref, "subject");
      for (const ref of this.waiting.get(`n:${lower(s)}`) ?? [])
        if (!found.has(ref)) found.set(ref, "subject");
    }
    // `who.email` is an address the sign-in proved (auth.ts); nothing else counts as one.
    if (who.email)
      for (const ref of this.waiting.get(`e:${lower(who.email)}`) ?? [])
        if (!found.has(ref)) found.set(ref, "email");
    let linked = false;
    for (const [ref, by] of found) {
      const [orgId, id] = ref.split("\n") as [string, string];
      const dir = this.dir(orgId);
      const u = dir?.users.get(id);
      if (!dir || !u || u.userId) continue;
      // One person is one pushed user of a workspace.
      if (dir.byPerson.has(who.userId)) continue;
      // A user the directory deactivated is matched only to take a member out; a stranger
      // who shows their address is not made anything.
      if (!u.active && !this.deps.orgs.isMember(who.userId, orgId)) continue;
      this.setLink(orgId, dir, u, who.userId, by);
      try {
        this.project(orgId, dir, u);
        u.modified = this.now();
        this.persistUsers(orgId, dir, [u.id]);
        linked = true;
      } catch (err) {
        // The workspace refused (its last admin): the match is not kept, so nobody is locked out.
        this.setLink(orgId, dir, u, null);
        this.deps.log?.(
          `scim: ${u.id} of ${orgId} was not placed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return linked;
  }

  // ---- writes the identity provider makes --------------------------------------------------

  private cleanUser(orgId: string, dir: OrgDir, input: ScimUserInput, selfId?: string): void {
    const userName = input.userName.trim();
    if (!userName || userName.length > 256)
      throw new ScimError(400, "userName is required, at most 256 characters.", "invalidValue");
    const sameName = dir.byName.get(lower(userName));
    if (sameName && sameName !== selfId)
      throw new ScimError(
        409,
        `A user with the userName ${userName} already exists.`,
        "uniqueness",
      );
    if (input.externalId !== undefined && input.externalId.length > 256)
      throw new ScimError(400, "externalId is at most 256 characters.", "invalidValue");
    const sameExternal = input.externalId ? dir.byExternal.get(input.externalId) : undefined;
    if (sameExternal && sameExternal !== selfId)
      throw new ScimError(
        409,
        `A user with the externalId ${input.externalId} already exists.`,
        "uniqueness",
      );
    if (!selfId && dir.users.size >= MAX_SCIM_USERS)
      throw new ScimError(
        409,
        `A workspace's directory holds ${MAX_SCIM_USERS} users and this one is full.`,
        "tooMany",
      );
    if (!this.deps.orgs.orgs.orgs.some((o) => o.id === orgId))
      throw new ScimError(404, "That workspace does not exist.");
  }

  /** Create a user (`id` absent) or write an existing one whole. */
  saveUser(orgId: string, input: ScimUserInput, id?: string): ScimUser {
    const dir = this.ensureDir(orgId);
    const was = id ? dir.users.get(id) : undefined;
    if (id && !was) throw new ScimError(404, `User ${id} not found.`);
    this.cleanUser(orgId, dir, input, id);
    const at = this.now();
    const parsed = ScimUser.safeParse({
      id: was?.id ?? randomBytes(12).toString("hex"),
      userName: input.userName.trim(),
      ...(input.externalId ? { externalId: input.externalId } : {}),
      ...(input.name && Object.keys(input.name).length > 0 ? { name: input.name } : {}),
      ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
      emails: input.emails,
      active: input.active,
      userId: was?.userId ?? null,
      ...(was?.linkedBy ? { linkedBy: was.linkedBy } : {}),
      // Activating someone again brings back a person who had left by themselves.
      ...(was?.declined && !(input.active && !was.active) ? { declined: true } : {}),
      created: was?.created ?? at,
      modified: at,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ScimError(
        400,
        `${issue?.path.join(".") || "The user"} is not valid: ${issue?.message ?? "bad value"}.`,
        "invalidValue",
      );
    }
    const next = parsed.data;
    const put = () => {
      if (was) this.unindex(orgId, dir, was);
      dir.users.set(next.id, next);
      this.index(orgId, dir, next);
    };
    const takeBack = () => {
      this.unindex(orgId, dir, next);
      if (was) {
        dir.users.set(was.id, was);
        this.index(orgId, dir, was);
      } else dir.users.delete(next.id);
    };
    // A deactivation takes a person out: the last admin stays, and the provider is told why.
    if (was?.active && !next.active && this.wouldEndAdmins(orgId, dir, put, takeBack))
      throw this.lastAdmin(scimDisplayName(next));
    put();
    this.linkEarly(orgId, dir, next);
    this.linkKnown(orgId, dir, next);
    if (next.userId) delete dir.head.gone[next.userId];
    this.persistUsers(orgId, dir, [next.id]);
    try {
      this.project(orgId, dir, next);
    } catch (err) {
      // The workspace refused (its last admin): the directory is put back as it was.
      takeBack();
      this.persistUsers(orgId, dir, [next.id]);
      throw err;
    }
    if (was?.active && !next.active && next.userId)
      this.deps.audit(
        orgId,
        null,
        "member removed",
        `${scimDisplayName(next)} was deactivated in the directory and taken out of the workspace`,
      );
    // A name the directory changed is the name the person goes by here.
    if (next.userId && was && scimDisplayName(was) !== scimDisplayName(next))
      this.deps.orgs.renamePerson(next.userId, scimDisplayName(next));
    return next;
  }

  /** Delete a user: a linked person is taken out of the workspace at once. */
  deleteUser(orgId: string, id: string): void {
    const dir = this.dir(orgId);
    const u = dir?.users.get(id);
    if (!dir || !u) throw new ScimError(404, `User ${id} not found.`);
    const off: ScimUser = { ...u, active: false };
    const put = () => {
      this.unindex(orgId, dir, u);
      dir.users.set(id, off);
      this.index(orgId, dir, off);
    };
    const takeBack = () => {
      this.unindex(orgId, dir, off);
      dir.users.set(id, u);
      this.index(orgId, dir, u);
    };
    if (u.active && this.wouldEndAdmins(orgId, dir, put, takeBack))
      throw this.lastAdmin(scimDisplayName(u));
    put();
    try {
      this.project(orgId, dir, off);
    } catch (err) {
      takeBack();
      throw err;
    }
    if (u.active && off.userId)
      this.deps.audit(
        orgId,
        null,
        "member removed",
        `${scimDisplayName(u)} was deleted from the directory and taken out of the workspace`,
      );
    this.unindex(orgId, dir, off);
    dir.users.delete(id);
    const groups: string[] = [];
    for (const g of dir.groups.values()) {
      const set = dir.memberSets.get(g.id);
      if (!set?.delete(id)) continue;
      g.members = g.members.filter((m) => m !== id);
      groups.push(g.id);
    }
    if (off.userId) {
      dir.head.gone[off.userId] = this.now();
      const all = Object.entries(dir.head.gone);
      if (all.length > MAX_GONE)
        dir.head.gone = Object.fromEntries(
          all.sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_GONE),
        );
      this.persistHead(orgId, dir);
    }
    this.persistUsers(orgId, dir, [id]);
    this.persistGroups(orgId, dir, groups);
  }

  /** The team a new group is: one of that name the workspace already has, else a new one. */
  private teamFor(orgId: string, displayName: string): string {
    const org = this.deps.orgs.orgs.orgs.find((o) => o.id === orgId);
    if (!org) throw new ScimError(404, "That workspace does not exist.");
    const name = displayName.trim().replace(/\s+/g, " ").slice(0, 60);
    const same = org.teams.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (same) return same.id;
    try {
      const made = this.deps.orgs.createTeam(orgId, name);
      this.deps.audit(orgId, null, "team added", `Team ${made.name} added by directory sync`);
      return made.id;
    } catch (err) {
      if (err instanceof WorkspaceError)
        throw new ScimError(err.code === "conflict" ? 409 : 400, err.message);
      throw err;
    }
  }

  /** Create a group (`id` absent) or write an existing one whole: its name and its members. */
  saveGroup(orgId: string, input: ScimGroupInput, id?: string): ScimGroup {
    const dir = this.ensureDir(orgId);
    const was = id ? dir.groups.get(id) : undefined;
    if (id && !was) throw new ScimError(404, `Group ${id} not found.`);
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > 240)
      throw new ScimError(400, "displayName is required, at most 240 characters.", "invalidValue");
    for (const g of dir.groups.values())
      if (g.id !== id && lower(g.displayName) === lower(displayName))
        throw new ScimError(
          409,
          `A group with the displayName ${displayName} already exists.`,
          "uniqueness",
        );
    if (!was && dir.groups.size >= MAX_SCIM_GROUPS)
      throw new ScimError(
        409,
        `A workspace's directory holds ${MAX_SCIM_GROUPS} groups and this one is full.`,
        "tooMany",
      );
    const members = [...new Set(input.members)];
    if (members.length > MAX_SCIM_GROUP_MEMBERS)
      throw new ScimError(
        400,
        `A group holds at most ${MAX_SCIM_GROUP_MEMBERS} members.`,
        "tooMany",
      );
    for (const m of members)
      if (!dir.users.has(m))
        throw new ScimError(
          400,
          `Member ${m} is not a user of this directory. Groups hold users; a group inside a group is not supported.`,
          "invalidValue",
        );
    const at = this.now();
    const next: ScimGroup = {
      id: was?.id ?? randomBytes(12).toString("hex"),
      displayName,
      ...(input.externalId ? { externalId: input.externalId.slice(0, 256) } : {}),
      members,
      map: was?.map ?? { kind: "team", teamId: this.teamFor(orgId, displayName) },
      created: was?.created ?? at,
      modified: at,
    };
    const before = new Set(was?.members ?? []);
    const after = new Set(members);
    const affected = [
      ...members.filter((m) => !before.has(m)),
      ...[...before].filter((m) => !after.has(m)),
    ];
    const put = () => {
      dir.groups.set(next.id, next);
      dir.memberSets.set(next.id, after);
    };
    const takeBack = () => {
      if (was) {
        dir.groups.set(was.id, was);
        dir.memberSets.set(was.id, before);
      } else {
        dir.groups.delete(next.id);
        dir.memberSets.delete(next.id);
      }
    };
    if (
      next.map.kind === "admins" &&
      [...before].some((m) => !after.has(m)) &&
      this.wouldEndAdmins(orgId, dir, put, takeBack)
    )
      throw new ScimError(
        409,
        `Taking these members out of ${displayName} would leave the workspace with no admin, and a workspace keeps at least one. Add another admin to the group first.`,
      );
    put();
    this.persistGroups(orgId, dir, [next.id]);
    let placed = 0;
    let out = 0;
    for (const m of affected) {
      const u = dir.users.get(m);
      if (!u) continue;
      this.project(orgId, dir, u);
      if (!u.userId) continue;
      if (after.has(m)) placed += 1;
      else out += 1;
    }
    if (placed + out > 0)
      this.deps.audit(
        orgId,
        null,
        "team changed",
        `Directory group ${displayName}: ${placed} ${placed === 1 ? "person" : "people"} placed, ${out} taken out`,
      );
    return next;
  }

  /** Delete a group: its members lose what it gave them. The team it made stays, empty of them. */
  deleteGroup(orgId: string, id: string): void {
    const dir = this.dir(orgId);
    const g = dir?.groups.get(id);
    if (!dir || !g) throw new ScimError(404, `Group ${id} not found.`);
    const put = () => {
      dir.groups.delete(id);
      dir.memberSets.delete(id);
    };
    // The group that named the admins takes that with it from the people it alone gave it to.
    const losing = this.adminsBy(dir, g);
    if (this.endsAdmins(orgId, losing))
      throw new ScimError(
        409,
        `Deleting ${g.displayName} would leave the workspace with no admin, and a workspace keeps at least one. Make another person an admin in Henosis first.`,
      );
    put();
    this.persistGroups(orgId, dir, [id]);
    this.lower(orgId, losing);
    const also = g.map.kind === "admins" ? [] : [g.map.teamId];
    for (const m of g.members) {
      const u = dir.users.get(m);
      if (u) this.project(orgId, dir, u, also);
    }
    this.deps.audit(
      orgId,
      null,
      "directory group removed",
      `Directory group ${g.displayName} was deleted by the directory`,
    );
  }
}
