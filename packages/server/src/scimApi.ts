/**
 * Directory sync over HTTP (scim.ts holds the state and what it means).
 *
 * What a company's identity provider calls, with a provisioning token as its bearer. The
 * token names one workspace and reaches nothing of any other. SCIM 2.0, RFC 7643 and 7644:
 *
 *   GET    /scim/v2/ServiceProviderConfig
 *   GET    /scim/v2/ResourceTypes[/User|/Group]
 *   GET    /scim/v2/Schemas[/<urn>]
 *   GET    /scim/v2/Users?filter=&startIndex=&count=     `userName eq`, `externalId eq`,
 *                                                        `id eq`, `emails.value eq`
 *   POST   /scim/v2/Users
 *   GET    /scim/v2/Users/:id
 *   PUT    /scim/v2/Users/:id
 *   PATCH  /scim/v2/Users/:id       the operation shapes Okta and Microsoft Entra ID send
 *   DELETE /scim/v2/Users/:id
 *   GET, POST /scim/v2/Groups       `displayName eq`, `externalId eq`, `id eq`
 *   GET, PUT, PATCH, DELETE /scim/v2/Groups/:id     members added and removed by PATCH
 *
 * The same routes answer under `/api/scim/v2` for a platform that sends only `/api` to the
 * server. Every answer is `application/scim+json`; a refusal is SCIM's error object with the
 * right status. A workspace's requests are rate limited, a body is read to a fixed size, and
 * wrong tokens from one address are counted.
 *
 * What an admin does in Settings, Workspace, "Directory sync", signed in as themselves:
 *
 *   GET    /api/workspaces/:org/scim                the tokens (never their value), the counts
 *   PUT    /api/workspaces/:org/scim { ids }        how users become people here
 *   POST   /api/workspaces/:org/scim/tokens { label? }   a token, answered once
 *   DELETE /api/workspaces/:org/scim/tokens/:id     revoke it
 *   GET    /api/workspaces/:org/scim/groups?q=&limit=&offset=
 *   PUT    /api/workspaces/:org/scim/groups/:id { map }  team members, team leads or admins
 *   GET    /api/workspaces/:org/scim/people?state=&q=&limit=&offset=
 *   GET    /api/workspaces/:org/scim/managed?ids=a,b     which of these people the directory
 *                                                   manages (any member may ask)
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { clientAddress } from "./accountsApi.js";
import type { Auth, Principal } from "./auth.js";
import { bearerOf, RateLimit, RequestError, readJson } from "./http.js";
import { type OrgRegistry, WorkspaceError } from "./orgs.js";
import {
  type Directory,
  type DirectoryPersonView,
  ScimError,
  type ScimGroup,
  type ScimGroupInput,
  type ScimUser,
  type ScimUserInput,
} from "./scim.js";

export const SCIM_PATH = /^(?:\/api)?\/scim\/v2(\/.*)?$/;
export const DIRECTORY_PATH =
  /^\/api\/workspaces\/([^/]+)\/scim(?:\/(tokens|groups|people|managed)(?:\/([^/]+))?)?$/;

/** The largest body a SCIM request may carry: a group written whole with thousands of members. */
export const SCIM_MAX_BODY_BYTES = 1024 * 1024;
/** Resources on one page of a list, and the most one request may ask for. */
export const SCIM_PAGE = 100;
export const SCIM_PAGE_MAX = 200;
/** Requests one workspace's identity provider may make: a burst, then a steady rate a second. */
export const SCIM_BURST = 300;
export const SCIM_PER_SECOND = 40;
/** Wrong tokens one address may show before it is told to wait. */
export const SCIM_BAD_TOKENS = 20;

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const ENTERPRISE_SCHEMA = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const CONFIG_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";
const RESOURCE_TYPE_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:ResourceType";
const SCHEMA_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Schema";

/** The limits the SCIM routes count against; the server keeps one for its lifetime. */
export class ScimLimits {
  readonly requests: RateLimit;
  readonly badTokens = new RateLimit(SCIM_BAD_TOKENS, 0.2);

  constructor(rate: { burst?: number | undefined; perSecond?: number | undefined } = {}) {
    this.requests = new RateLimit(rate.burst ?? SCIM_BURST, rate.perSecond ?? SCIM_PER_SECOND);
  }
}

export interface ScimApiContext {
  directory: Directory;
  limits: ScimLimits;
  /** How many proxies in front of the server write `x-forwarded-for` (accountsApi.ts). */
  trustProxy: number;
  /** Whether this process may answer (it holds the store). */
  serving: () => Promise<boolean>;
  /** Read the shared documents again before a change is written; absent on a store one process owns. */
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;

/** `true`, `false`, and the strings Microsoft Entra ID sends for them. */
function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true") return true;
    if (s === "false") return false;
  }
  return undefined;
}

// ---- resources as the provider reads them -------------------------------------------------

function userResource(dir: Directory, orgId: string, u: ScimUser, base: string) {
  return {
    schemas: [USER_SCHEMA],
    id: u.id,
    ...(u.externalId ? { externalId: u.externalId } : {}),
    userName: u.userName,
    ...(u.name ? { name: u.name } : {}),
    ...(u.displayName ? { displayName: u.displayName } : {}),
    emails: u.emails,
    active: u.active,
    groups: dir.groupsOfUser(orgId, u.id).map((g) => ({
      value: g.id,
      display: g.displayName,
      $ref: `${base}/Groups/${g.id}`,
    })),
    meta: {
      resourceType: "User",
      created: u.created,
      lastModified: u.modified,
      location: `${base}/Users/${u.id}`,
    },
  };
}

function groupResource(dir: Directory, orgId: string, g: ScimGroup, base: string) {
  return {
    schemas: [GROUP_SCHEMA],
    id: g.id,
    ...(g.externalId ? { externalId: g.externalId } : {}),
    displayName: g.displayName,
    members: g.members.map((m) => ({
      value: m,
      type: "User",
      display: dir.user(orgId, m)?.userName ?? m,
      $ref: `${base}/Users/${m}`,
    })),
    meta: {
      resourceType: "Group",
      created: g.created,
      lastModified: g.modified,
      location: `${base}/Groups/${g.id}`,
    },
  };
}

/** `attributes` and `excludedAttributes` (RFC 7644, 3.9), by top-level attribute. */
function shaped(resource: Record<string, unknown>, url: URL): Record<string, unknown> {
  const names = (key: string) =>
    (url.searchParams.get(key) ?? "")
      .split(",")
      .map((a) => (a.trim().split(":").pop() ?? "").split(".")[0]?.toLowerCase() ?? "")
      .filter(Boolean);
  const only = names("attributes");
  const without = names("excludedAttributes");
  if (only.length === 0 && without.length === 0) return resource;
  const always = new Set(["schemas", "id", "meta"]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(resource)) {
    const key = k.toLowerCase();
    if (always.has(key)) out[k] = v;
    else if (only.length > 0 ? only.includes(key) : !without.includes(key)) out[k] = v;
  }
  return out;
}

// ---- what the provider sends ----------------------------------------------------------------

interface UserDraft {
  userName: string;
  externalId: string | undefined;
  name: {
    givenName?: string | undefined;
    familyName?: string | undefined;
    formatted?: string | undefined;
  };
  displayName: string | undefined;
  emails: { value: string; type?: string | undefined; primary?: boolean | undefined }[];
  active: boolean;
}

function emailsOf(v: unknown): UserDraft["emails"] {
  if (!Array.isArray(v)) return [];
  const out: UserDraft["emails"] = [];
  for (const e of v.slice(0, 10)) {
    const value = isRecord(e) ? str(e.value) : str(e);
    if (!value?.trim()) continue;
    const type = isRecord(e) ? str(e.type) : undefined;
    const primary = isRecord(e) ? bool(e.primary) : undefined;
    out.push({
      value: value.trim().slice(0, 254),
      ...(type ? { type: type.slice(0, 40) } : {}),
      ...(primary !== undefined ? { primary } : {}),
    });
  }
  return out;
}

function nameOf(v: unknown): UserDraft["name"] {
  if (!isRecord(v)) return {};
  const out: UserDraft["name"] = {};
  const given = str(v.givenName);
  const family = str(v.familyName);
  const formatted = str(v.formatted);
  if (given) out.givenName = given.slice(0, 120);
  if (family) out.familyName = family.slice(0, 120);
  if (formatted) out.formatted = formatted.slice(0, 240);
  return out;
}

/** A user as POST or PUT carries it; on a PUT what is absent is cleared, except `active`. */
function userOfBody(body: Record<string, unknown>, was?: ScimUser): UserDraft {
  const userName = str(body.userName);
  if (!userName?.trim()) throw new ScimError(400, "userName is required.", "invalidValue");
  const active = body.active === undefined ? (was?.active ?? true) : bool(body.active);
  if (active === undefined) throw new ScimError(400, "active is true or false.", "invalidValue");
  return {
    userName,
    externalId: str(body.externalId),
    name: nameOf(body.name),
    displayName: str(body.displayName),
    emails: emailsOf(body.emails),
    active,
  };
}

const draftOfUser = (u: ScimUser): UserDraft => ({
  userName: u.userName,
  externalId: u.externalId,
  name: { ...u.name },
  displayName: u.displayName,
  emails: u.emails.map((e) => ({ ...e })),
  active: u.active,
});

const inputOfUser = (d: UserDraft): ScimUserInput => ({
  userName: d.userName,
  externalId: d.externalId,
  name: d.name,
  displayName: d.displayName,
  emails: d.emails,
  active: d.active,
});

type PatchKind = "add" | "replace" | "remove";

/** The operations of a PATCH body, with `op` in the case the RFC writes (Entra capitalises it). */
function operationsOf(
  body: Record<string, unknown>,
): { kind: PatchKind; path: string | null; value: unknown }[] {
  const schemas = Array.isArray(body.schemas) ? body.schemas : [];
  if (
    schemas.length > 0 &&
    !schemas.some((s) => str(s)?.toLowerCase() === PATCH_SCHEMA.toLowerCase())
  )
    throw new ScimError(400, `A PATCH body has the schema ${PATCH_SCHEMA}.`, "invalidSyntax");
  const raw = body.Operations ?? body.operations;
  if (!Array.isArray(raw) || raw.length === 0)
    throw new ScimError(400, "A PATCH body has Operations.", "invalidSyntax");
  if (raw.length > 1000) throw new ScimError(413, "A PATCH carries at most 1000 operations.");
  return raw.map((op) => {
    if (!isRecord(op)) throw new ScimError(400, "An operation is an object.", "invalidSyntax");
    const kind = str(op.op)?.toLowerCase();
    if (kind !== "add" && kind !== "replace" && kind !== "remove")
      throw new ScimError(400, "An operation's op is add, replace or remove.", "invalidSyntax");
    const path = str(op.path)?.trim() || null;
    if (!path && kind === "remove")
      throw new ScimError(400, "A remove operation needs a path.", "noTarget");
    return { kind, path, value: op.value };
  });
}

/** Take the schema's URN off the front of a path: `urn:…:User:name.givenName` is `name.givenName`. */
function plainPath(path: string): string | null {
  const lowerPath = path.toLowerCase();
  // The enterprise extension (department, manager) is not kept here; it is taken and ignored.
  if (lowerPath.startsWith(ENTERPRISE_SCHEMA.toLowerCase())) return null;
  for (const urn of [USER_SCHEMA, GROUP_SCHEMA])
    if (lowerPath.startsWith(`${urn.toLowerCase()}:`)) return path.slice(urn.length + 1);
  return path;
}

function setUserAttr(d: UserDraft, rawPath: string, value: unknown, kind: PatchKind): void {
  const path = plainPath(rawPath);
  if (path === null) return;
  const p = path.toLowerCase();
  const text = (what: string): string => {
    const v = str(value);
    if (v === undefined) throw new ScimError(400, `${what} is a string.`, "invalidValue");
    return v;
  };
  if (p === "active") {
    if (kind === "remove") return;
    const v = bool(value);
    if (v === undefined) throw new ScimError(400, "active is true or false.", "invalidValue");
    d.active = v;
  } else if (p === "username") {
    if (kind === "remove")
      throw new ScimError(400, "userName is required and cannot be removed.", "mutability");
    d.userName = text("userName");
  } else if (p === "externalid") {
    d.externalId = kind === "remove" ? undefined : text("externalId");
  } else if (p === "displayname") {
    d.displayName = kind === "remove" ? undefined : text("displayName");
  } else if (p === "name") {
    d.name = kind === "remove" ? {} : { ...d.name, ...nameOf(value) };
  } else if (p === "name.givenname" || p === "name.familyname" || p === "name.formatted") {
    const key = { givenname: "givenName", familyname: "familyName", formatted: "formatted" }[
      p.slice(5)
    ] as "givenName" | "familyName" | "formatted";
    if (kind === "remove") delete d.name[key];
    else d.name[key] = text(path).slice(0, 240);
  } else if (p === "emails") {
    if (kind === "remove") d.emails = [];
    else if (kind === "replace") d.emails = emailsOf(value);
    else
      for (const e of emailsOf(Array.isArray(value) ? value : [value])) {
        const at = d.emails.findIndex((x) => x.value.toLowerCase() === e.value.toLowerCase());
        if (at >= 0) d.emails[at] = { ...d.emails[at], ...e };
        else d.emails.push(e);
      }
  } else if (p.startsWith("emails[") || p === "emails.value") {
    // `emails[type eq "work"].value`, `emails[primary eq true].value`, `emails[value eq "…"]`.
    const m = path.match(/^emails\[\s*(\w+)\s+eq\s+("?)([^"\]]*)\2\s*\](?:\.(\w+))?$/i);
    const attr = m?.[1]?.toLowerCase() ?? "primary";
    const want = m?.[3] ?? "true";
    const sub = (m?.[4] ?? "value").toLowerCase();
    if (path.includes("[") && !m)
      throw new ScimError(400, `The path ${rawPath} is not one this server reads.`, "invalidPath");
    const matches = (e: UserDraft["emails"][number]): boolean =>
      attr === "type"
        ? (e.type ?? "").toLowerCase() === want.toLowerCase()
        : attr === "primary"
          ? String(e.primary ?? false) === want.toLowerCase()
          : attr === "value"
            ? e.value.toLowerCase() === want.toLowerCase()
            : false;
    if (kind === "remove") {
      d.emails = d.emails.filter((e) => !matches(e));
      return;
    }
    const found = d.emails.find(matches);
    if (sub === "value") {
      const v = text("An email's value").trim().slice(0, 254);
      if (found) found.value = v;
      else
        d.emails.push({
          value: v,
          ...(attr === "type" ? { type: want } : {}),
          ...(attr === "primary" || d.emails.length === 0 ? { primary: true } : {}),
        });
    } else if (found && sub === "primary") {
      const v = bool(value);
      if (v !== undefined) found.primary = v;
    } else if (found && sub === "type") found.type = text("An email's type").slice(0, 40);
  }
  // Anything else the provider maps (title, phone numbers, a password) is not kept here.
}

function applyUserPatch(d: UserDraft, body: Record<string, unknown>): void {
  for (const op of operationsOf(body)) {
    if (op.path) {
      setUserAttr(d, op.path, op.value, op.kind);
      continue;
    }
    // No path: the value is an object of attributes (Okta's `{ "active": false }`).
    if (!isRecord(op.value))
      throw new ScimError(400, "An operation without a path carries an object.", "invalidValue");
    for (const [k, v] of Object.entries(op.value)) {
      if (k.toLowerCase() === ENTERPRISE_SCHEMA.toLowerCase() || k === "schemas" || k === "id")
        continue;
      setUserAttr(d, k, v, op.kind);
    }
  }
}

function memberIds(v: unknown): string[] {
  const list = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  const out: string[] = [];
  for (const m of list) {
    const id = isRecord(m) ? str(m.value) : str(m);
    if (!id) throw new ScimError(400, "A member is { value: a user's id }.", "invalidValue");
    if (isRecord(m) && str(m.type)?.toLowerCase() === "group")
      throw new ScimError(
        400,
        "A group inside a group is not supported: a group's members are users.",
        "invalidValue",
      );
    out.push(id);
  }
  return out;
}

function groupOfBody(body: Record<string, unknown>): ScimGroupInput {
  const displayName = str(body.displayName);
  if (!displayName?.trim()) throw new ScimError(400, "displayName is required.", "invalidValue");
  return { displayName, externalId: str(body.externalId), members: memberIds(body.members) };
}

function applyGroupPatch(g: ScimGroupInput, body: Record<string, unknown>): void {
  const members = new Set(g.members);
  const set = (rawPath: string, value: unknown, kind: PatchKind) => {
    const path = plainPath(rawPath);
    if (path === null) return;
    const p = path.toLowerCase();
    if (p === "displayname") {
      const v = str(value);
      if (kind === "remove" || !v?.trim())
        throw new ScimError(400, "displayName is required.", "invalidValue");
      g.displayName = v;
    } else if (p === "externalid") {
      g.externalId = kind === "remove" ? undefined : str(value);
    } else if (p === "members") {
      const ids = memberIds(value);
      if (kind === "remove") {
        // Entra names the members to remove in the value; with none, every member goes.
        if (ids.length === 0) members.clear();
        for (const id of ids) members.delete(id);
      } else {
        if (kind === "replace") members.clear();
        for (const id of ids) members.add(id);
      }
    } else if (p.startsWith("members[")) {
      // `members[value eq "id"]`, as Okta and the RFC write a removal.
      const ids = [...path.matchAll(/value\s+eq\s+"([^"]+)"/gi)].map((m) => m[1] as string);
      if (ids.length === 0)
        throw new ScimError(
          400,
          `The path ${rawPath} is not one this server reads.`,
          "invalidPath",
        );
      for (const id of ids) {
        if (kind === "remove") members.delete(id);
        else members.add(id);
      }
    }
  };
  for (const op of operationsOf(body)) {
    if (op.path) {
      set(op.path, op.value, op.kind);
      continue;
    }
    if (!isRecord(op.value))
      throw new ScimError(400, "An operation without a path carries an object.", "invalidValue");
    for (const [k, v] of Object.entries(op.value)) {
      if (k === "schemas" || k === "id") continue;
      set(k, v, op.kind);
    }
  }
  g.members = [...members];
}

/** `attr eq "value"`: the one comparison the providers send; anything else is refused by name. */
function filterOf(url: URL, allowed: readonly string[]): { attr: string; value: string } | null {
  const raw = url.searchParams.get("filter");
  if (raw === null || raw.trim() === "") return null;
  const m = raw.trim().match(/^([A-Za-z0-9_.:-]+)\s+eq\s+("(?:[^"\\]|\\.)*"|[^\s"]+)$/i);
  const refuse = (): never => {
    throw new ScimError(
      400,
      `This server filters by one comparison: ${allowed.join(", ")} with eq. It does not read "${raw.slice(0, 120)}".`,
      "invalidFilter",
    );
  };
  if (!m) return refuse();
  const attr = (plainPath(m[1] as string) ?? "").toLowerCase();
  if (!allowed.map((a) => a.toLowerCase()).includes(attr)) return refuse();
  let value = m[2] as string;
  if (value.startsWith('"')) {
    try {
      value = JSON.parse(value) as string;
    } catch {
      return refuse();
    }
  }
  return { attr, value };
}

function pageOf<T>(all: T[], url: URL): { startIndex: number; count: number; rows: T[] } {
  const int = (key: string, fallback: number): number => {
    const raw = url.searchParams.get(key);
    const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isInteger(n) ? n : fallback;
  };
  // A startIndex below 1 is 1, and a negative count is 0 (RFC 7644, 3.4.2.4).
  const startIndex = Math.max(1, int("startIndex", 1));
  const count = Math.min(SCIM_PAGE_MAX, Math.max(0, int("count", SCIM_PAGE)));
  return { startIndex, count, rows: all.slice(startIndex - 1, startIndex - 1 + count) };
}

// ---- the documents a provider reads once -----------------------------------------------------

function serviceProviderConfig(base: string) {
  return {
    schemas: [CONFIG_SCHEMA],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: SCIM_PAGE_MAX },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Bearer token",
        description: "A provisioning token an admin makes in Settings, Workspace, Directory sync.",
        primary: true,
      },
    ],
    meta: { resourceType: "ServiceProviderConfig", location: `${base}/ServiceProviderConfig` },
  };
}

function resourceTypes(base: string) {
  return [
    {
      schemas: [RESOURCE_TYPE_SCHEMA],
      id: "User",
      name: "User",
      endpoint: "/Users",
      description: "A person of the workspace",
      schema: USER_SCHEMA,
      meta: { resourceType: "ResourceType", location: `${base}/ResourceTypes/User` },
    },
    {
      schemas: [RESOURCE_TYPE_SCHEMA],
      id: "Group",
      name: "Group",
      endpoint: "/Groups",
      description: "A team of the workspace",
      schema: GROUP_SCHEMA,
      meta: { resourceType: "ResourceType", location: `${base}/ResourceTypes/Group` },
    },
  ];
}

function schemas(base: string) {
  const attr = (
    name: string,
    type: string,
    more: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    name,
    type,
    multiValued: false,
    required: false,
    caseExact: false,
    mutability: "readWrite",
    returned: "default",
    uniqueness: "none",
    ...more,
  });
  return [
    {
      schemas: [SCHEMA_SCHEMA],
      id: USER_SCHEMA,
      name: "User",
      description: "A person of the workspace",
      attributes: [
        attr("userName", "string", { required: true, uniqueness: "server" }),
        attr("externalId", "string", { caseExact: true }),
        attr("displayName", "string"),
        attr("name", "complex", {
          subAttributes: [
            attr("givenName", "string"),
            attr("familyName", "string"),
            attr("formatted", "string"),
          ],
        }),
        attr("emails", "complex", {
          multiValued: true,
          subAttributes: [
            attr("value", "string"),
            attr("type", "string"),
            attr("primary", "boolean"),
          ],
        }),
        attr("active", "boolean"),
        attr("groups", "complex", {
          multiValued: true,
          mutability: "readOnly",
          subAttributes: [
            attr("value", "string", { mutability: "readOnly" }),
            attr("display", "string", { mutability: "readOnly" }),
            attr("$ref", "reference", { mutability: "readOnly", referenceTypes: ["Group"] }),
          ],
        }),
      ],
      meta: { resourceType: "Schema", location: `${base}/Schemas/${USER_SCHEMA}` },
    },
    {
      schemas: [SCHEMA_SCHEMA],
      id: GROUP_SCHEMA,
      name: "Group",
      description: "A team of the workspace",
      attributes: [
        attr("displayName", "string", { required: true, uniqueness: "server" }),
        attr("externalId", "string", { caseExact: true }),
        attr("members", "complex", {
          multiValued: true,
          subAttributes: [
            attr("value", "string", { mutability: "immutable" }),
            attr("display", "string", { mutability: "readOnly" }),
            attr("type", "string", { mutability: "immutable", canonicalValues: ["User"] }),
            attr("$ref", "reference", { mutability: "immutable", referenceTypes: ["User"] }),
          ],
        }),
      ],
      meta: { resourceType: "Schema", location: `${base}/Schemas/${GROUP_SCHEMA}` },
    },
  ];
}

// ---- the routes the identity provider calls --------------------------------------------------

/** Handle a request under `/scim/v2`; false when the URL is not one. */
export function handleScimApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: ScimApiContext,
): boolean {
  const m = url.pathname.match(SCIM_PATH);
  if (!m) return false;
  const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
    if (res.headersSent) return;
    res.writeHead(status, {
      "content-type": "application/scim+json; charset=utf-8",
      "cache-control": "no-store",
      ...(status === 413 ? { connection: "close" } : {}),
      ...headers,
    });
    res.end(body === null ? "" : JSON.stringify(body));
  };
  const refuse = (err: unknown): void => {
    const e =
      err instanceof ScimError
        ? err
        : err instanceof RequestError
          ? new ScimError(
              err.status,
              err.status === 413
                ? `The request is larger than ${SCIM_MAX_BODY_BYTES} bytes. Send fewer members in one request.`
                : "The body is not a JSON object.",
              err.status === 400 ? "invalidSyntax" : undefined,
            )
          : err instanceof WorkspaceError
            ? new ScimError(
                ({ invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const)[
                  err.code
                ],
                err.message,
              )
            : null;
    if (!e) ctx.log?.(`scim: ${err instanceof Error ? err.message : String(err)}`);
    const status = e?.status ?? 500;
    send(
      status,
      {
        schemas: [ERROR_SCHEMA],
        status: String(status),
        ...(e?.scimType ? { scimType: e.scimType } : {}),
        detail: e?.message ?? "The server could not carry this out. Try again.",
      },
      status === 401
        ? { "www-authenticate": 'Bearer realm="scim"' }
        : status === 429
          ? { "retry-after": "1" }
          : {},
    );
  };
  // The address the provider calls, for `meta.location`: where this request itself arrived.
  const rawPath = new URL(req.url ?? "/", "http://localhost").pathname;
  const mount = rawPath.slice(0, rawPath.indexOf("/scim/v2") + "/scim/v2".length);
  const forwarded = req.headers["x-forwarded-proto"];
  const proto =
    ctx.trustProxy > 0 && typeof forwarded === "string" && forwarded.trim()
      ? (forwarded.split(",")[0] as string).trim()
      : (req.socket as TLSSocket).encrypted
        ? "https"
        : "http";
  const base = `${proto}://${req.headers.host ?? "localhost"}${mount}`;
  const method = req.method ?? "GET";
  const parts = (m[1] ?? "/").split("/").filter(Boolean).map(decodeURIComponent);

  void (async () => {
    if (!(await ctx.serving())) {
      res.setHeader("retry-after", "2");
      throw new ScimError(503, "Another server is serving this store. Try again in a moment.");
    }
    // A token is read from the header alone: one in a URL would be written to access logs.
    const header = req.headers.authorization;
    const token =
      typeof header === "string" && header.toLowerCase().startsWith("bearer ")
        ? header.slice(7).trim()
        : null;
    let orgId = ctx.directory.orgOfToken(token);
    if (!orgId && token && ctx.fresh) {
      // A token another process of a shared store just made.
      await ctx.fresh();
      orgId = ctx.directory.orgOfToken(token);
    }
    if (!orgId) {
      if (!ctx.limits.badTokens.take(clientAddress(req, ctx.trustProxy)))
        throw new ScimError(429, "Too many requests with a wrong token. Wait a minute.");
      throw new ScimError(
        401,
        "The provisioning token is missing, wrong or revoked. An admin makes one in Settings, Workspace, Directory sync.",
      );
    }
    if (!ctx.limits.requests.take(orgId))
      throw new ScimError(429, "Too many requests. Slow down and try again.", "tooMany");
    const org = orgId;
    const dir = ctx.directory;
    const [kind, id, extra] = parts;
    if (extra !== undefined) throw new ScimError(404, "Not found.");
    const body = async (): Promise<Record<string, unknown>> => {
      const parsed = await readJson(req, SCIM_MAX_BODY_BYTES);
      // The change is made to the documents as they are now, not as they were when it arrived.
      await ctx.fresh?.();
      if (dir.orgOfToken(token) !== org)
        throw new ScimError(401, "The provisioning token was revoked.");
      return parsed;
    };
    const only = (...methods: string[]) => {
      if (!methods.includes(method))
        throw new ScimError(405, `This resource answers ${methods.join(", ")}.`);
    };

    if (kind === "ServiceProviderConfig" && !id) {
      only("GET");
      return send(200, serviceProviderConfig(base));
    }
    if (kind === "ResourceTypes" || kind === "Schemas") {
      only("GET");
      const all = kind === "ResourceTypes" ? resourceTypes(base) : schemas(base);
      if (!id)
        return send(200, {
          schemas: [LIST_SCHEMA],
          totalResults: all.length,
          startIndex: 1,
          itemsPerPage: all.length,
          Resources: all,
        });
      const one = all.find((r) => r.id.toLowerCase() === id.toLowerCase());
      if (!one) throw new ScimError(404, `${kind} ${id} not found.`);
      return send(200, one);
    }
    if (kind === "Bulk" || kind === "Me" || kind === ".search")
      throw new ScimError(501, `${kind} is not supported.`);

    if (kind === "Users") {
      const show = (u: ScimUser) => shaped(userResource(dir, org, u, base), url);
      if (!id) {
        if (method === "POST") {
          const made = dir.saveUser(org, inputOfUser(userOfBody(await body())));
          return send(201, show(made), { location: `${base}/Users/${made.id}` });
        }
        only("GET", "POST");
        const f = filterOf(url, ["userName", "externalId", "id", "emails.value", "emails"]);
        const all = !f
          ? dir.users(org)
          : f.attr === "username"
            ? [dir.userByName(org, f.value)]
            : f.attr === "externalid"
              ? [dir.userByExternal(org, f.value)]
              : f.attr === "id"
                ? [dir.user(org, f.value)]
                : dir
                    .users(org)
                    .filter((u) =>
                      u.emails.some((e) => e.value.toLowerCase() === f.value.toLowerCase()),
                    );
        const found = all.filter((u): u is ScimUser => u !== null);
        const page = pageOf(found, url);
        return send(200, {
          schemas: [LIST_SCHEMA],
          totalResults: found.length,
          startIndex: page.startIndex,
          itemsPerPage: page.rows.length,
          Resources: page.rows.map(show),
        });
      }
      const was = dir.user(org, id);
      if (!was) throw new ScimError(404, `User ${id} not found.`);
      if (method === "GET") return send(200, show(was));
      if (method === "PUT") {
        const parsed = await body();
        const now = dir.user(org, id);
        if (!now) throw new ScimError(404, `User ${id} not found.`);
        return send(200, show(dir.saveUser(org, inputOfUser(userOfBody(parsed, now)), id)));
      }
      if (method === "PATCH") {
        const parsed = await body();
        const now = dir.user(org, id);
        if (!now) throw new ScimError(404, `User ${id} not found.`);
        const draft = draftOfUser(now);
        applyUserPatch(draft, parsed);
        return send(200, show(dir.saveUser(org, inputOfUser(draft), id)));
      }
      only("GET", "PUT", "PATCH", "DELETE");
      await ctx.fresh?.();
      dir.deleteUser(org, id);
      return send(204, null);
    }

    if (kind === "Groups") {
      const show = (g: ScimGroup) => shaped(groupResource(dir, org, g, base), url);
      if (!id) {
        if (method === "POST") {
          const made = dir.saveGroup(org, groupOfBody(await body()));
          return send(201, show(made), { location: `${base}/Groups/${made.id}` });
        }
        only("GET", "POST");
        const f = filterOf(url, ["displayName", "externalId", "id", "members.value"]);
        const found = dir
          .groups(org)
          .filter((g) =>
            !f
              ? true
              : f.attr === "displayname"
                ? g.displayName.toLowerCase() === f.value.toLowerCase()
                : f.attr === "externalid"
                  ? g.externalId === f.value
                  : f.attr === "id"
                    ? g.id === f.value
                    : g.members.includes(f.value),
          );
        const page = pageOf(found, url);
        return send(200, {
          schemas: [LIST_SCHEMA],
          totalResults: found.length,
          startIndex: page.startIndex,
          itemsPerPage: page.rows.length,
          Resources: page.rows.map(show),
        });
      }
      const was = dir.group(org, id);
      if (!was) throw new ScimError(404, `Group ${id} not found.`);
      if (method === "GET") return send(200, show(was));
      if (method === "PUT") {
        const parsed = await body();
        if (!dir.group(org, id)) throw new ScimError(404, `Group ${id} not found.`);
        return send(200, show(dir.saveGroup(org, groupOfBody(parsed), id)));
      }
      if (method === "PATCH") {
        const parsed = await body();
        const now = dir.group(org, id);
        if (!now) throw new ScimError(404, `Group ${id} not found.`);
        const draft: ScimGroupInput = {
          displayName: now.displayName,
          externalId: now.externalId,
          members: [...now.members],
        };
        applyGroupPatch(draft, parsed);
        return send(200, show(dir.saveGroup(org, draft, id)));
      }
      only("GET", "PUT", "PATCH", "DELETE");
      await ctx.fresh?.();
      dir.deleteGroup(org, id);
      return send(204, null);
    }
    throw new ScimError(404, "Not found.");
  })().catch(refuse);
  return true;
}

// ---- Settings, Workspace, "Directory sync" ---------------------------------------------------

export interface DirectoryApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  directory: Directory;
  nameOf: (userId: string) => string;
  /** Whether users can be listed before they sign in here (scim.ts `canListEarly`). */
  canListEarly: () => boolean;
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

const STATUS = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const;
const NO_WORKSPACE = "That workspace does not exist.";
export const DIRECTORY_PAGE_SIZE = 25;
export const DIRECTORY_PAGE_SIZE_MAX = 200;

function intOf(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key);
  const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/** Handle the Settings routes of directory sync; false when the URL is none of them. */
export function handleDirectoryApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: DirectoryApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(DIRECTORY_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  if (!ctx.auth.acceptsSharedToken(bearerOf(req, url))) return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  const part = m[2] ?? null;
  const item = m[3] ? decodeURIComponent(m[3]) : null;
  // Outside the workspace it does not exist, as far as the answer says.
  if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId) || !ctx.orgs.isMember(userId, orgId))
    return json(404, { error: NO_WORKSPACE });
  const fail = (err: unknown): boolean => {
    if (err instanceof WorkspaceError) return json(STATUS[err.code], { error: err.message });
    if (err instanceof RequestError) return json(err.status, { error: err.message });
    return json(500, { error: err instanceof Error ? err.message : String(err) });
  };
  const isAdmin = () => ctx.orgs.isOrgAdmin(userId, orgId);
  const needAdmin = () => {
    if (!isAdmin())
      throw new WorkspaceError(
        "forbidden",
        "Only an admin of the workspace sets up directory sync.",
      );
  };
  const fresh = async () => {
    await ctx.fresh?.();
    if (who?.verified) ctx.orgs.resolve(who);
    if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId) || !ctx.orgs.isMember(userId, orgId))
      throw new WorkspaceError("not_found", NO_WORKSPACE);
    needAdmin();
  };
  const dir = ctx.directory;
  const tokens = () =>
    dir.tokensOf(orgId).map((t) => ({ ...t, createdByName: ctx.nameOf(t.createdBy) }));
  // Directory sync places people a sign-in proved; a server nobody signs in to has none.
  const available = ctx.auth.mode !== "dev";
  const view = () => ({
    available,
    endpoint: "/api/scim/v2",
    canManage: true,
    ids: dir.ids(orgId),
    canListEarly: ctx.canListEarly(),
    adminsMapped: dir.adminsMapped(orgId),
    tokens: tokens(),
    counts: dir.counts(orgId),
  });
  const page = <T>(all: T[]) => {
    const limit = Math.max(1, intOf(url, "limit", DIRECTORY_PAGE_SIZE, DIRECTORY_PAGE_SIZE_MAX));
    const offset = intOf(url, "offset", 0, Number.MAX_SAFE_INTEGER);
    return {
      rows: all.slice(offset, offset + limit),
      matched: all.length,
      offset,
      next: offset + limit < all.length ? offset + limit : null,
    };
  };
  const run = async (): Promise<boolean> => {
    if (part === "managed") {
      if (method !== "GET") return json(405, { error: "GET" });
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean).slice(0, 200);
      const managed: Record<string, { remove: boolean; role: boolean; teams: string[] }> = {};
      const teams = dir
        .groupViews(orgId)
        .flatMap((g) => (g.map.kind === "admins" ? [] : [g.map.teamId]));
      for (const id of ids) {
        if (!dir.managed(orgId, id)) continue;
        managed[id] = {
          remove: dir.refusal(orgId, id, "remove", { self: id === userId }) !== null,
          role: dir.refusal(orgId, id, "role") !== null,
          teams: [...new Set(teams)],
        };
      }
      return json(200, { managed });
    }
    needAdmin();
    if (!part) {
      if (method === "GET") return json(200, { directory: view() });
      if (method !== "PUT") return json(405, { error: "GET or PUT" });
      const body = await readJson(req);
      await fresh();
      dir.setIds(orgId, body.ids, userId);
      return json(200, { directory: view() });
    }
    if (part === "tokens") {
      if (method === "POST" && !item) {
        const body = await readJson(req);
        await fresh();
        if (!available)
          throw new WorkspaceError(
            "conflict",
            "Directory sync places people their sign-in proved, and this server has no sign-in. Turn on company sign-in or accounts first (docs/07_security_and_compliance.md).",
          );
        const made = dir.createToken(orgId, userId, body.label);
        ctx.log?.(`scim: ${userId} made a provisioning token for ${orgId}`);
        return json(201, { token: made.token, made: made.view.id, directory: view() });
      }
      if (method === "DELETE" && item) {
        await fresh();
        if (!dir.revokeToken(orgId, item, userId))
          throw new WorkspaceError("not_found", "That token does not exist.");
        ctx.log?.(`scim: ${userId} revoked a provisioning token of ${orgId}`);
        return json(200, { directory: view() });
      }
      return json(405, { error: "POST, or DELETE with an id" });
    }
    if (part === "groups") {
      if (method === "GET" && !item) {
        const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const all = dir.groupViews(orgId);
        const p = page(q ? all.filter((g) => g.displayName.toLowerCase().includes(q)) : all);
        // The teams as they are now: a group pushed a moment ago made one the page has not read.
        const teams = (ctx.orgs.orgs.orgs.find((o) => o.id === orgId)?.teams ?? []).map((t) => ({
          id: t.id,
          name: t.name,
        }));
        return json(200, { groups: p.rows, teams, total: all.length, ...p, rows: undefined });
      }
      if (method === "PUT" && item) {
        const body = await readJson(req);
        await fresh();
        return json(200, {
          group: dir.setGroupMap(orgId, item, body.map, userId),
          directory: view(),
        });
      }
      return json(405, { error: "GET, or PUT with an id" });
    }
    // part === "people"
    if (method !== "GET" || item) return json(405, { error: "GET" });
    const asked = url.searchParams.get("state");
    const state = (["member", "waiting", "inactive", "left"] as const).find((s) => s === asked);
    const all: DirectoryPersonView[] = dir.people(
      orgId,
      state ?? null,
      url.searchParams.get("q") ?? "",
    );
    const p = page(all);
    return json(200, { people: p.rows, total: dir.counts(orgId).users, ...p, rows: undefined });
  };
  void run().catch(fail);
  return true;
}
