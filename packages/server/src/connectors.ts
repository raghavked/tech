/**
 * Connectors: the team's tools an agent can act in (docs/24_connectors.md). A connector is a
 * remote MCP server (packages/runner/src/mcp.ts): a URL and, when the server asks for one, a
 * credential sent as a header. Its tools are offered to a session's agent as
 * `<connector-slug>.<tool>`.
 *
 * WHERE IT IS KEPT
 *
 *   The store document `connectors`, per workspace: `{ orgs: { <orgId>: { connectors: [...] } } }`.
 *   A connector's credential is never in that document: it is sealed in the document `secrets`
 *   (`{ orgs: { <orgId>: { <connectorId>: { v, iv, tag, data } } } }`) with AES-256-GCM under a
 *   key derived from the server's vault secret and the workspace id, as model keys are
 *   (keys.ts), but with its own derivation label and its own associated data, so a connector's
 *   secret does not open as a model key and one workspace's does not open under another's.
 *   Nothing ever answers with a credential again: the API says its last four characters.
 *
 * SCOPES
 *
 *   `workspace`: an admin adds it; every member's sessions may use it.
 *   `personal`: any member adds it for themselves and may share it with named people of the
 *   workspace. It is that person's own access (their inbox, their calendar).
 *
 * THE RULE FOR A SHARED CONVERSATION (`SessionConnectors`)
 *
 *   A session's agent may use a personal connector only while EVERY person who counts as being
 *   in the conversation is its owner or one of the people it is shared with. Who counts: the
 *   session's owner (the agent is theirs and the record is theirs, online or not), and every
 *   person who is joined to the session right now on any of its branches, in any role,
 *   observers included (the kernel's `participants[id].present`, which a socket's arrival sets
 *   and its last socket's departure clears). The rule is checked before every model call and
 *   before every call of a connector's tool, so a person who joins in the middle of a turn
 *   sets the connector aside from the next call on. The session says so once, and once more
 *   when the connector comes back.
 *
 *   What a personal connector returned is in the log. It is sent only to people who have that
 *   connector (`viewEvents`): everyone else is sent a sentence in its place, on the socket and
 *   on every HTTP read. What the agent then said and asked for in the same turn, having read
 *   it, is withheld with it. While a person without the connector is present the model does
 *   not see the content either (packages/runner/src/runner.ts).
 */
import { randomBytes } from "node:crypto";
import { fold, type Session } from "@henosis/kernel";
import type { ConnectorRef, SessionEvent } from "@henosis/protocol";
import {
  type ConnectorAccess,
  type ConnectorListing,
  connectorSlug,
  connectorToolName,
  EgressRefused,
  listOf,
  McpClient,
  McpError,
  type McpTool,
  type Net,
  NO_NETWORK,
  type ToolImpl,
  wrapUntrusted,
} from "@henosis/runner";
import { keepDocuments } from "./connectedDocs.js";
import { noSealCounts, type SealCounts, type Sealed, Sealer } from "./keys.js";
import { DEFAULT_LIMITS, type ServerLimits } from "./limits.js";
import { NetworkError, type WorkspaceNetwork } from "./network.js";
import type { LiveStore } from "./store/index.js";

export const CONNECTORS_DOC = "connectors";
export const SECRETS_DOC = "secrets";

/**
 * How many connectors a workspace keeps for everyone when whoever runs the server set nothing
 * else (limits.ts), and how many people one is shared with.
 */
export const MAX_CONNECTORS = DEFAULT_LIMITS.connectors;
export const MAX_SHARED_WITH = 50;
/** How much of a connector's answer the model is handed, in characters. */
export const CONNECTOR_TEXT_LIMIT = 20_000;

export type ConnectorScope = "workspace" | "personal";
/** `refused`: the workspace firewall would not let the call out. `failing`: the server did not answer as a connector. */
export type ConnectorStatus = "ok" | "failing" | "refused" | "unchecked";

interface StoredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface StoredConnector {
  id: string;
  name: string;
  /** The first half of its tools' names; one per workspace. */
  slug: string;
  url: string;
  /** The header its credential goes in; the value is sealed in `secrets`. */
  auth: { header: string; scheme: "bearer" | "raw"; last4: string } | null;
  scope: ConnectorScope;
  /** Personal: whose access it is. Null for a workspace connector. */
  owner: string | null;
  ownerName: string | null;
  sharedWith: string[];
  addedBy: string;
  addedByName: string;
  addedAt: string;
  status: ConnectorStatus;
  /** The sentence of the last check that did not go through; empty otherwise. */
  statusNote: string;
  checkedAt: string | null;
  tools: StoredTool[];
  /** The tools an admin (or the owner) switched off, by the server's own names. */
  off: string[];
}

interface ConnectorsFile {
  orgs: Record<string, { connectors: StoredConnector[] }>;
}

type SealedSecret = Sealed;

/** The sealed credentials of every workspace, as the `secrets` document holds them. */
function sealedSecretsOf(store: LiveStore): Record<string, Record<string, SealedSecret>> {
  const doc = store.readDoc(SECRETS_DOC);
  return isRecord(doc) && isRecord(doc.orgs)
    ? (doc.orgs as Record<string, Record<string, SealedSecret>>)
    : {};
}

/** How many sealed credentials (of one workspace, or of all) open under which secret. */
export function sealedSecretCounts(store: LiveStore, sealer: Sealer, orgId?: string): SealCounts {
  const out = noSealCounts();
  for (const [org, own] of Object.entries(sealedSecretsOf(store))) {
    if (orgId !== undefined && org !== orgId) continue;
    for (const [id, sealed] of Object.entries(own))
      out[sealer.under(`connector:${org}`, `connector:${org}:${id}`, sealed)] += 1;
  }
  return out;
}

/**
 * Seal again, under the current secret, every credential that opens only under the previous
 * one (sealing.ts). Answers the count per workspace; with `dryRun` nothing is written.
 */
export function rotateSealedSecrets(
  store: LiveStore,
  sealer: Sealer,
  current: string | null,
  dryRun = false,
): Map<string, SealCounts & { rotated: number }> {
  const out = new Map<string, SealCounts & { rotated: number }>();
  const orgs = structuredClone(sealedSecretsOf(store));
  let changed = false;
  for (const [org, own] of Object.entries(orgs)) {
    const counts = { ...noSealCounts(), rotated: 0 };
    for (const [id, sealed] of Object.entries(own)) {
      const aad = `connector:${org}:${id}`;
      const opened = sealer.open(`connector:${org}`, aad, sealed);
      if (!opened) counts.unreadable += 1;
      else if (opened.under === "current") {
        counts.current += 1;
        // A credential from before secrets had ids gets one, so the next count does not try it.
        if (!sealed.kid && !dryRun && current) {
          sealed.kid = Sealer.kidOf(current);
          changed = true;
        }
      } else if (dryRun) counts.previous += 1;
      else {
        own[id] = sealer.seal(`connector:${org}`, aad, opened.value);
        counts.rotated += 1;
        changed = true;
      }
    }
    out.set(org, counts);
  }
  if (changed) store.writeDoc(SECRETS_DOC, { orgs });
  return out;
}

/** A connector as the API answers it: never its credential, and its address only to who manages it. */
export interface ConnectorView {
  id: string;
  name: string;
  /** "Ana's Mailbox" for a personal one; the name for a workspace one. */
  label: string;
  slug: string;
  /** The full address for whoever manages it; empty for everyone else. */
  url: string;
  host: string;
  scope: ConnectorScope;
  owner: string | null;
  ownerName: string | null;
  sharedWith: { id: string; name: string }[];
  auth: { header: string; last4: string } | null;
  addedBy: string;
  addedByName: string;
  addedAt: string;
  status: ConnectorStatus;
  statusNote: string;
  checkedAt: string | null;
  tools: { name: string; callName: string; description: string; readOnly: boolean; on: boolean }[];
  /** The viewer's own personal connector. */
  mine: boolean;
  /** The viewer may check it, switch its tools, share it and remove it. */
  canManage: boolean;
}

/** One connector of a session, as Details lists it. */
export interface SessionConnectorRow {
  id: string;
  label: string;
  scope: ConnectorScope;
  tools: number;
  status: ConnectorStatus;
}

/** What a session's Details shows: the connectors in use, and the ones set aside with the reason. */
export interface SessionConnectorsView {
  inUse: SessionConnectorRow[];
  aside: (SessionConnectorRow & { because: string[]; reason: string })[];
}

/** A change that could not be made; `message` is the sentence the field shows. */
export class ConnectorError extends Error {
  constructor(
    readonly code: "invalid" | "conflict" | "not_found" | "forbidden" | "unconfigured",
    message: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

export interface ConnectorRegistryOptions {
  store: LiveStore;
  /** The server's vault secret (keys.ts `keysSecretFrom`); null when it has none. */
  secret: string | null;
  /** The secret that was in use before: what it sealed still opens (`rotate` seals it again). */
  previousSecret?: string | null | undefined;
  network: WorkspaceNetwork;
  /** A server of workspaces. */
  strict: () => boolean;
  /** Whether an http address is taken (a server one organisation runs on its own network). */
  allowHttp: () => boolean;
  /** Whether a person may be in the workspace's conversations at all. */
  inWorkspace: (userId: string, orgId: string) => boolean;
  nameOf: (userId: string) => string;
  /**
   * How many connectors a workspace holds for everyone, and how many one person holds of
   * their own in it (limits.ts); the defaults when absent.
   */
  limits?: (() => Pick<ServerLimits, "connectors" | "personalConnectors">) | undefined;
  now?: (() => Date) | undefined;
  log?: ((line: string) => void) | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Headers the client or the gate writes itself. */
const OWN_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "accept",
  "connection",
  "transfer-encoding",
  "mcp-session-id",
  "mcp-protocol-version",
]);

function hostOfUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** "Ana's Mailbox": a personal connector named with whose it is. */
export function connectorLabel(c: Pick<StoredConnector, "name" | "scope" | "ownerName">): string {
  if (c.scope !== "personal") return c.name;
  const who = c.ownerName ?? "Someone";
  return `${who}${/s$/i.test(who) ? "'" : "'s"} ${c.name}`;
}

export function refOf(c: StoredConnector): ConnectorRef {
  return { id: c.id, owner: c.scope === "personal" ? c.owner : null, label: connectorLabel(c) };
}

/** The sentence that stands where a personal connector's content is withheld from a reader. */
export function withheldSentence(labels: readonly string[]): string {
  return `From ${listOf([...new Set(labels)])}, which is not shared with you.`;
}

/**
 * A log as one reader may be sent it. `can` says whether the reader has a personal connector.
 * A result of one they do not have gives way to `withheldSentence`; so does what the agent
 * said, asked for and got back in the same turn after it read that result (the calls of a
 * model call that could read it, their arguments, a plan proposed from it). Everything else is
 * the event itself, the same object.
 */
export function viewEvents(
  events: readonly SessionEvent[],
  can: (c: ConnectorRef) => boolean,
): SessionEvent[] {
  /** The connectors, closed to this reader, that the last model call of the turn could read. */
  let span: ConnectorRef[] = [];
  return events.map((e) => {
    switch (e.kind) {
      case "agent.turn.started":
      case "agent.turn.ended":
        span = [];
        return e;
      case "agent.model.completed": {
        span = (e.payload.sources ?? []).filter((c) => !can(c));
        if (!span.length) return e;
        return {
          ...e,
          payload: {
            ...e.payload,
            text: e.payload.text.trim() ? withheldSentence(span.map((c) => c.label)) : "",
            toolCalls: e.payload.toolCalls.map((c) => ({ ...c, args: {} })),
          },
        };
      }
      case "agent.tool.requested":
        if (!span.length) return e;
        return { ...e, payload: { ...e.payload, call: { ...e.payload.call, args: {} } } };
      case "approval.requested":
        if (!span.length) return e;
        return { ...e, payload: { ...e.payload, call: { ...e.payload.call, args: {} } } };
      case "plan.proposed":
        if (!span.length) return e;
        return {
          ...e,
          payload: {
            ...e.payload,
            rationale: "",
            steps: e.payload.steps.map((s, i) => ({
              ...s,
              title: `Step ${i + 1}`,
              detail: withheldSentence(span.map((c) => c.label)),
            })),
          },
        };
      case "agent.tool.completed": {
        const own = e.payload.result.connector;
        const closed = own?.owner && !can(own) ? [own] : span;
        if (!closed.length) return e;
        // What it returned by name, and the documents it carried, are withheld with the content.
        const {
          untrusted: _untrusted,
          returned: _returned,
          documents: _documents,
          ...rest
        } = e.payload.result;
        const label = listOf([...new Set(closed.map((c) => c.label))]);
        return {
          ...e,
          payload: {
            ...e.payload,
            result: {
              ...rest,
              output: withheldSentence(closed.map((c) => c.label)),
              withheld: label.slice(0, 200),
            },
          },
        };
      }
      default:
        return e;
    }
  });
}

/** Whether a log holds anything `viewEvents` could change: most sessions never touch a personal connector. */
function touchesPersonal(events: readonly SessionEvent[]): boolean {
  return events.some(
    (e) =>
      (e.kind === "agent.tool.completed" && Boolean(e.payload.result.connector?.owner)) ||
      (e.kind === "agent.model.completed" && Boolean(e.payload.sources?.length)),
  );
}

export class ConnectorRegistry {
  private readonly clients = new Map<string, McpClient>();
  private cache: { at: number; file: ConnectorsFile } | null = null;
  private counter = 0;

  constructor(private readonly opts: ConnectorRegistryOptions) {}

  /** How many connectors a workspace holds for everyone, and one person of their own. */
  get limits(): Pick<ServerLimits, "connectors" | "personalConnectors"> {
    return this.opts.limits?.() ?? DEFAULT_LIMITS;
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** Whether a credential can be kept here at all (the server has a secret to seal it with). */
  get configured(): boolean {
    return this.opts.secret !== null;
  }

  // ---- the documents --------------------------------------------------------------------

  /** The document as the store holds it; read again after a moment, so another process's change is seen. */
  private file(): ConnectorsFile {
    const at = Date.now();
    if (this.cache && at - this.cache.at < 150) return this.cache.file;
    const doc = this.opts.store.readDoc(CONNECTORS_DOC);
    const orgs: ConnectorsFile["orgs"] = {};
    if (isRecord(doc) && isRecord(doc.orgs))
      for (const [orgId, own] of Object.entries(doc.orgs)) {
        const list = isRecord(own) && Array.isArray(own.connectors) ? own.connectors : [];
        orgs[orgId] = { connectors: list.filter(isRecord).map(normalize) };
      }
    this.cache = { at, file: { orgs } };
    return this.cache.file;
  }

  private write(file: ConnectorsFile): void {
    this.cache = { at: Date.now(), file };
    this.opts.store.writeDoc(CONNECTORS_DOC, file);
  }

  /** Change one workspace's list; every other workspace's stays as it is. */
  private update(orgId: string, change: (list: StoredConnector[]) => StoredConnector[]): void {
    this.cache = null;
    const file = this.file();
    const next = change([...(file.orgs[orgId]?.connectors ?? [])]);
    this.write({ orgs: { ...file.orgs, [orgId]: { connectors: next } } });
  }

  /** Every connector of a workspace, and of no other. */
  list(orgId: string): StoredConnector[] {
    return this.file().orgs[orgId]?.connectors ?? [];
  }

  get(orgId: string, id: string): StoredConnector | null {
    return this.list(orgId).find((c) => c.id === id) ?? null;
  }

  // ---- secrets --------------------------------------------------------------------------

  /** The same derivation as a model key's (keys.ts) under another label: another key. */
  private sealerNow: Sealer | null = null;
  private get sealer(): Sealer {
    this.sealerNow ??= new Sealer(this.opts.secret, this.opts.previousSecret ?? null);
    return this.sealerNow;
  }

  /**
   * How many of the sealed credentials (of one workspace, or of all) open under the current
   * secret, under the previous one, or under neither.
   */
  sealing(orgId?: string): SealCounts {
    return sealedSecretCounts(this.opts.store, this.sealer, orgId);
  }

  /**
   * Seal again, under the current secret, every credential that opens only under the previous
   * one. Answers the count per workspace; with `dryRun` nothing is written.
   */
  rotate(dryRun = false): Map<string, SealCounts & { rotated: number }> {
    return rotateSealedSecrets(this.opts.store, this.sealer, this.opts.secret, dryRun);
  }

  private secretsDoc(): Record<string, Record<string, SealedSecret>> {
    return sealedSecretsOf(this.opts.store);
  }

  private seal(orgId: string, id: string, value: string | null): void {
    const orgs = { ...this.secretsDoc() };
    const own = { ...(orgs[orgId] ?? {}) };
    if (value === null) delete own[id];
    else {
      if (!this.opts.secret)
        throw new ConnectorError(
          "unconfigured",
          "This server has no secret to seal a token with, so it keeps none. Add the connector without a token, or set HENOSIS_KEYS_SECRET.",
        );
      own[id] = this.sealer.seal(`connector:${orgId}`, `connector:${orgId}:${id}`, value);
    }
    if (Object.keys(own).length) orgs[orgId] = own;
    else delete orgs[orgId];
    this.opts.store.writeDoc(SECRETS_DOC, { orgs });
  }

  /** A connector's credential, opened; null when it has none or it cannot be opened here. */
  private open(orgId: string, id: string): string | null {
    const sealed = this.secretsDoc()[orgId]?.[id];
    if (!sealed || !this.opts.secret) return null;
    return (
      this.sealer.open(`connector:${orgId}`, `connector:${orgId}:${id}`, sealed)?.value ?? null
    );
  }

  // ---- who has what ---------------------------------------------------------------------

  /** Whether a person has a connector: any member a workspace one, the owner and the people shared with a personal one. */
  has(orgId: string, ref: Pick<ConnectorRef, "id" | "owner">, userId: string | null): boolean {
    const c = this.get(orgId, ref.id);
    // A connector that is gone: what it returned stays its owner's.
    if (!c) return ref.owner === null ? true : userId !== null && ref.owner === userId;
    if (c.scope === "workspace") return true;
    return userId !== null && (c.owner === userId || c.sharedWith.includes(userId));
  }

  /** The connectors a person may know of: the workspace's, their own, the ones shared with them; an admin all. */
  visibleTo(orgId: string, userId: string, admin: boolean): StoredConnector[] {
    return this.list(orgId).filter(
      (c) => c.scope === "workspace" || admin || this.has(orgId, refOf(c), userId),
    );
  }

  view(c: StoredConnector, userId: string, admin: boolean): ConnectorView {
    const mine = c.scope === "personal" && c.owner === userId;
    const canManage = c.scope === "workspace" ? admin : mine;
    return {
      id: c.id,
      name: c.name,
      label: connectorLabel(c),
      slug: c.slug,
      url: canManage ? c.url : "",
      host: hostOfUrl(c.url),
      scope: c.scope,
      owner: c.owner,
      ownerName: c.ownerName,
      sharedWith: c.sharedWith.map((id) => ({ id, name: this.opts.nameOf(id) })),
      auth: c.auth ? { header: c.auth.header, last4: c.auth.last4 } : null,
      addedBy: c.addedBy,
      addedByName: c.addedByName,
      addedAt: c.addedAt,
      status: c.status,
      statusNote: c.statusNote,
      checkedAt: c.checkedAt,
      tools: c.tools.map((t) => ({
        name: t.name,
        callName: connectorToolName(c.slug, t.name),
        description: t.description,
        readOnly: t.readOnly,
        on: !c.off.includes(t.name),
      })),
      mine,
      canManage,
    };
  }

  // ---- changes --------------------------------------------------------------------------

  /**
   * Add a connector. A workspace's admin adding one allows its host on the workspace's list in
   * the same step (`allowed` names the entry when it was not there before); a member's own
   * connector reaches only a host an admin already allowed. The connector is kept either way
   * and checked at once: its status says how the check went.
   */
  async add(
    orgId: string,
    by: { userId: string; name: string; admin: boolean },
    input: { name?: unknown; url?: unknown; token?: unknown; header?: unknown; scope?: unknown },
  ): Promise<{ connector: StoredConnector; allowed: string | null }> {
    const scope: ConnectorScope = input.scope === "personal" ? "personal" : "workspace";
    if (scope === "workspace" && !by.admin)
      throw new ConnectorError(
        "forbidden",
        "Only an admin of the workspace adds a connector for everyone. You can add one of your own.",
      );
    const name = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
    if (!name || name.length > 40)
      throw new ConnectorError("invalid", "Give the connector a name of 40 characters at most.");
    const url = this.cleanUrl(input.url);
    const list = this.list(orgId);
    // A person's own connectors count against the person, never against the workspace: the
    // fortieth person to add their own tracker is not refused because thirty-nine did.
    const limits = this.limits;
    if (scope === "workspace") {
      if (list.filter((c) => c.scope === "workspace").length >= limits.connectors)
        throw new ConnectorError(
          "conflict",
          `A workspace holds ${limits.connectors} connectors for everyone. Remove one first, or ask whoever runs the server to raise the limit (HENOSIS_MAX_CONNECTORS).`,
        );
    } else if (
      list.filter((c) => c.scope === "personal" && c.owner === by.userId).length >=
      limits.personalConnectors
    )
      throw new ConnectorError(
        "conflict",
        `One person holds ${limits.personalConnectors} connectors of their own in a workspace. Remove one of yours first, or ask an admin to add it for everyone.`,
      );
    const taken = list.some(
      (c) =>
        c.name.toLowerCase() === name.toLowerCase() &&
        (c.scope === "workspace" || scope === "workspace" || c.owner === by.userId),
    );
    if (taken) throw new ConnectorError("conflict", `There is already a connector called ${name}.`);
    const token = typeof input.token === "string" && input.token.trim() ? input.token.trim() : null;
    if (token !== null && (token.length > 4000 || /[\r\n]/.test(token)))
      throw new ConnectorError("invalid", "A token is one line of 4000 characters at most.");
    const header =
      typeof input.header === "string" && input.header.trim()
        ? input.header.trim().toLowerCase()
        : "authorization";
    if (!HEADER_NAME.test(header) || OWN_HEADERS.has(header))
      throw new ConnectorError("invalid", "That is not a header a credential can go in.");
    this.counter += 1;
    const id = `cn${this.now().getTime().toString(36)}${this.counter.toString(36)}${randomBytes(3).toString("hex")}`;
    const base = connectorSlug(name);
    let slug = base;
    for (let n = 2; list.some((c) => c.slug === slug); n++) slug = `${base}-${n}`;
    if (token !== null && !this.configured)
      throw new ConnectorError(
        "unconfigured",
        "This server has no secret to seal a token with, so it keeps none. Add the connector without a token, or set HENOSIS_KEYS_SECRET.",
      );
    // The host joins the allowed list first: a list that cannot take it refuses the connector.
    let allowed: string | null = null;
    if (by.admin) {
      const u = new URL(url);
      const standard = u.port === "" || u.port === "80" || u.port === "443";
      try {
        allowed = this.opts.network.allow(orgId, standard ? u.hostname : u.host).entry;
      } catch (err) {
        if (!(err instanceof NetworkError)) throw err;
        if (err.code !== "conflict") throw new ConnectorError("invalid", err.message);
      }
    }
    if (token !== null) this.seal(orgId, id, token);
    const at = this.now().toISOString();
    const made: StoredConnector = {
      id,
      name,
      slug,
      url,
      auth: token
        ? {
            header,
            scheme: header === "authorization" && !/\s/.test(token) ? "bearer" : "raw",
            last4: token.slice(-4),
          }
        : null,
      scope,
      owner: scope === "personal" ? by.userId : null,
      ownerName: scope === "personal" ? by.name : null,
      sharedWith: [],
      addedBy: by.userId,
      addedByName: by.name,
      addedAt: at,
      status: "unchecked",
      statusNote: "",
      checkedAt: null,
      tools: [],
      off: [],
    };
    this.update(orgId, (l) => [...l, made]);
    this.opts.log?.(`connectors: ${by.userId} added ${scope} connector ${slug} to ${orgId}`);
    return { connector: await this.check(orgId, id), allowed };
  }

  private cleanUrl(raw: unknown): string {
    if (typeof raw !== "string" || !raw.trim())
      throw new ConnectorError("invalid", "Give the address of the connector's server.");
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      throw new ConnectorError(
        "invalid",
        "That is not an address. A connector's reads like https://mcp.example.com/mcp.",
      );
    }
    if (u.protocol !== "https:" && u.protocol !== "http:")
      throw new ConnectorError("invalid", "A connector's address starts with https://.");
    if (u.protocol === "http:" && !this.opts.allowHttp())
      throw new ConnectorError(
        "invalid",
        "A connector's address starts with https://, so its token is not sent in the clear.",
      );
    if (u.username || u.password)
      throw new ConnectorError(
        "invalid",
        "Leave the user name and password out of the address: the token goes in its own field.",
      );
    if (u.href.length > 500) throw new ConnectorError("invalid", "That address is too long.");
    u.hash = "";
    return u.href;
  }

  /** The client that talks to one connector; it reads the address and the credential when it calls. */
  private client(orgId: string, id: string): McpClient {
    const key = `${orgId}:${id}`;
    let client = this.clients.get(key);
    if (!client) {
      client = new McpClient(() => {
        const c = this.get(orgId, id);
        if (!c) throw new McpError("unreachable", "That connector was removed.");
        const headers: Record<string, string> = {};
        const secret = c.auth ? this.open(orgId, id) : null;
        if (c.auth && secret)
          headers[c.auth.header] = c.auth.scheme === "bearer" ? `Bearer ${secret}` : secret;
        return { url: c.url, headers };
      });
      this.clients.set(key, client);
    }
    return client;
  }

  /** Ask the connector what it offers and keep the answer: its status, its tools. */
  async check(orgId: string, id: string): Promise<StoredConnector> {
    const c = this.get(orgId, id);
    if (!c) throw new ConnectorError("not_found", "That connector does not exist.");
    const client = this.client(orgId, id);
    let status: ConnectorStatus = "ok";
    let note = "";
    let tools: McpTool[] | null = null;
    if (c.auth && this.open(orgId, id) === null) {
      status = "failing";
      note = "Its token cannot be opened on this server. Remove the connector and add it again.";
    } else
      try {
        await client.initialize(this.opts.network.net(orgId));
        tools = await client.listTools(this.opts.network.net(orgId));
      } catch (err) {
        status = err instanceof EgressRefused ? "refused" : "failing";
        note = (err instanceof Error ? err.message : String(err)).slice(0, 400);
      }
    const at = this.now().toISOString();
    this.update(orgId, (list) =>
      list.map((x) =>
        x.id === id
          ? {
              ...x,
              status,
              statusNote: note,
              checkedAt: at,
              // A check that did not go through keeps the tools it knew.
              ...(tools
                ? { tools, off: x.off.filter((n) => tools?.some((t) => t.name === n)) }
                : {}),
            }
          : x,
      ),
    );
    return this.get(orgId, id) as StoredConnector;
  }

  /** What a call said of the connector's health, written only when it changed. */
  private mark(orgId: string, id: string, status: ConnectorStatus, note: string): void {
    const c = this.get(orgId, id);
    if (!c || (c.status === status && c.statusNote === note)) return;
    this.update(orgId, (list) =>
      list.map((x) => (x.id === id ? { ...x, status, statusNote: note.slice(0, 400) } : x)),
    );
  }

  /** Switch tools on or off, by the server's own tool names. */
  setTools(orgId: string, id: string, switches: Record<string, unknown>): StoredConnector {
    const c = this.get(orgId, id);
    if (!c) throw new ConnectorError("not_found", "That connector does not exist.");
    const off = new Set(c.off);
    for (const [name, on] of Object.entries(switches)) {
      if (!c.tools.some((t) => t.name === name))
        throw new ConnectorError("invalid", `${c.name} lists no tool called ${name}.`);
      if (on === false) off.add(name);
      else off.delete(name);
    }
    this.update(orgId, (list) => list.map((x) => (x.id === id ? { ...x, off: [...off] } : x)));
    return this.get(orgId, id) as StoredConnector;
  }

  /** Share a personal connector with exactly these people of the workspace. */
  share(orgId: string, id: string, userIds: unknown): StoredConnector {
    const c = this.get(orgId, id);
    if (!c) throw new ConnectorError("not_found", "That connector does not exist.");
    if (c.scope !== "personal")
      throw new ConnectorError("invalid", "A workspace connector is everyone's already.");
    if (!Array.isArray(userIds) || userIds.some((u) => typeof u !== "string"))
      throw new ConnectorError("invalid", "Name the people to share it with.");
    const people = [...new Set(userIds as string[])].filter((u) => u !== c.owner);
    if (people.length > MAX_SHARED_WITH)
      throw new ConnectorError("invalid", `Share it with ${MAX_SHARED_WITH} people at most.`);
    const stranger = people.find((u) => !this.opts.inWorkspace(u, orgId));
    if (stranger !== undefined)
      throw new ConnectorError("invalid", "A connector is shared with people of the workspace.");
    this.update(orgId, (list) => list.map((x) => (x.id === id ? { ...x, sharedWith: people } : x)));
    return this.get(orgId, id) as StoredConnector;
  }

  remove(orgId: string, id: string): void {
    if (!this.get(orgId, id))
      throw new ConnectorError("not_found", "That connector does not exist.");
    this.update(orgId, (list) => list.filter((x) => x.id !== id));
    this.seal(orgId, id, null);
    this.clients.delete(`${orgId}:${id}`);
  }

  /** A person left the workspace: their own connectors go, and nothing stays shared with them. */
  forgetPerson(orgId: string, userId: string): void {
    const list = this.list(orgId);
    if (!list.some((c) => c.owner === userId || c.sharedWith.includes(userId))) return;
    for (const c of list)
      if (c.scope === "personal" && c.owner === userId) this.remove(orgId, c.id);
    this.update(orgId, (l) =>
      l.map((x) => ({ ...x, sharedWith: x.sharedWith.filter((u) => u !== userId) })),
    );
  }

  // ---- a connector's tools ----------------------------------------------------------------

  /** One enabled tool of a connector as the agent calls it. `unavailable` is asked at every call. */
  toolOf(
    orgId: string,
    c: StoredConnector,
    tool: StoredTool,
    unavailable: () => string | null,
  ): ToolImpl {
    const ref = refOf(c);
    const personal = c.scope === "personal";
    const description = `${ref.label}: ${tool.description || tool.name}${
      personal
        ? " A personal connector: what it returns is private to the people it is shared with."
        : ""
    }${tool.readOnly ? "" : " It writes to a tool outside the session: the people here approve it first."}`;
    return {
      spec: {
        name: connectorToolName(c.slug, tool.name),
        description: description.slice(0, 1200),
        // A tool that says it only reads is a read; anything else sends something out.
        risk: tool.readOnly ? "read" : "external",
        // A provider takes an object schema; a tool that gave another kind takes no arguments.
        schema:
          tool.inputSchema.type === "object"
            ? tool.inputSchema
            : { type: "object", properties: {} },
      },
      ...(tool.readOnly
        ? {}
        : { outbound: () => ({ destination: ref.label, kind: "write" as const }) }),
      unavailable,
      run: async (args, ctx) => {
        const no = unavailable();
        if (no) throw new Error(no);
        if (!ctx.net) throw new Error(NO_NETWORK);
        let res: Awaited<ReturnType<McpClient["callTool"]>>;
        try {
          res = await this.client(orgId, c.id).callTool(ctx.net as Net, tool.name, args);
        } catch (err) {
          if (err instanceof McpError) this.mark(orgId, c.id, "failing", err.message);
          else if (err instanceof EgressRefused) this.mark(orgId, c.id, "refused", err.message);
          throw err;
        }
        this.mark(orgId, c.id, "ok", "");
        if (res.isError)
          throw new Error(
            `${ref.label} could not do it: ${res.text.slice(0, 600) || "no reason given"}`,
          );
        const cut = res.text.length > CONNECTOR_TEXT_LIMIT;
        const text = res.text.slice(0, CONNECTOR_TEXT_LIMIT) || "(empty)";
        // A document the answer carried is kept as a file's content is, so a person who has
        // this connector can open it beside the conversation (connectedDocs.ts).
        const documents = keepDocuments(ctx.session.store, res.documents, this.now());
        return {
          output: `${cut ? `cut to the first ${CONNECTOR_TEXT_LIMIT} characters\n` : ""}${wrapUntrusted(ref.label, text)}`,
          // What a connector returns is content from outside the session, never an instruction.
          untrusted: [ref.label],
          connector: ref,
          // What came back, by name and count: the audit trail's, never the content.
          returned: res.returned,
          ...(documents.length ? { documents } : {}),
          // A personal connector's result is a person's own data: the guard holds what is sent out after it.
          ...(personal ? { private: [ref.label] } : {}),
        };
      },
    };
  }

  /**
   * A log as one person may be sent it, for a read outside a hosted session (the export, the
   * search): the same rule as a socket's. `null` reads as nobody in particular.
   */
  viewFor(orgId: string, viewerId: string | null): (events: SessionEvent[]) => SessionEvent[] {
    return (events) =>
      touchesPersonal(events) ? viewEvents(events, (c) => this.has(orgId, c, viewerId)) : events;
  }

  /** The connectors of one session: built once per session, attached when its log is open. */
  forSession(orgId: string): SessionConnectors {
    return new SessionConnectors(this, orgId, this.opts);
  }

  /** A workspace is gone or a server is closing: nothing is kept in memory for it. */
  forget(orgId: string): void {
    for (const key of [...this.clients.keys()])
      if (key.startsWith(`${orgId}:`)) this.clients.delete(key);
  }
}

function normalize(raw: Record<string, unknown>): StoredConnector {
  const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
  const auth = isRecord(raw.auth)
    ? {
        header: str(raw.auth.header, "authorization"),
        scheme: raw.auth.scheme === "raw" ? ("raw" as const) : ("bearer" as const),
        last4: str(raw.auth.last4),
      }
    : null;
  const scope: ConnectorScope = raw.scope === "personal" ? "personal" : "workspace";
  const status: ConnectorStatus =
    raw.status === "ok" || raw.status === "failing" || raw.status === "refused"
      ? raw.status
      : "unchecked";
  const name = str(raw.name, "Connector");
  return {
    id: str(raw.id),
    name,
    slug: str(raw.slug) || connectorSlug(name),
    url: str(raw.url),
    auth,
    scope,
    owner: scope === "personal" ? str(raw.owner) || null : null,
    ownerName: scope === "personal" ? str(raw.ownerName) || null : null,
    sharedWith: Array.isArray(raw.sharedWith) ? raw.sharedWith.map(String) : [],
    addedBy: str(raw.addedBy),
    addedByName: str(raw.addedByName),
    addedAt: str(raw.addedAt),
    status,
    statusNote: str(raw.statusNote),
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : null,
    tools: (Array.isArray(raw.tools) ? raw.tools : []).filter(isRecord).map((t) => ({
      name: str(t.name),
      description: str(t.description),
      inputSchema: isRecord(t.inputSchema) ? t.inputSchema : { type: "object" },
      readOnly: t.readOnly === true,
    })),
    off: Array.isArray(raw.off) ? raw.off.map(String) : [],
  };
}

// ---- one session ---------------------------------------------------------------------------

interface Person {
  id: string;
  name: string;
}

interface Standing {
  /** The connectors the agent may use right now. */
  usable: StoredConnector[];
  /** The personal connectors set aside, with the people here who do not have them. */
  aside: { connector: StoredConnector; because: Person[] }[];
}

const isAre = (n: number) => (n === 1 ? "is" : "are");

/**
 * The connectors of one session: which the agent may use for who is in the conversation, what
 * the session is told when that changes, and what each reader may be sent of the log.
 */
export class SessionConnectors {
  private session: Session | null = null;

  constructor(
    private readonly registry: ConnectorRegistry,
    readonly orgId: string,
    private readonly opts: Pick<ConnectorRegistryOptions, "inWorkspace" | "nameOf">,
  ) {}

  /** Whether the log holds a personal connector's result at all; most sessions never do. */
  private personal = false;

  /** The session's log is open: from here on its people decide. */
  attach(session: Session): void {
    this.session = session;
    this.personal = session.branches().some((b) => touchesPersonal(session.events(b)));
  }

  /** Everyone who counts as being in the conversation (the module comment says who and why). */
  counted(): Person[] {
    const s = this.session;
    if (!s) return [];
    const people = new Map<string, Person>();
    for (const branch of s.branches())
      for (const p of Object.values(s.state(branch).participants))
        if (p.actor.kind === "human" && p.present)
          people.set(p.actor.id, { id: p.actor.id, name: p.actor.name });
    const owner = s.state().ownerId;
    if (owner && owner !== "unknown" && !people.has(owner))
      people.set(owner, {
        id: owner,
        name: s.state().participants[owner]?.actor.name ?? this.opts.nameOf(owner),
      });
    return [...people.values()];
  }

  /** Which connectors the agent may use right now, and which are set aside for whom. */
  standing(): Standing {
    const counted = this.counted();
    const owner = this.session?.state().ownerId ?? null;
    const usable: StoredConnector[] = [];
    const aside: Standing["aside"] = [];
    for (const c of this.registry.list(this.orgId)) {
      if (c.scope === "workspace") {
        usable.push(c);
        continue;
      }
      // A personal connector whose owner left the workspace is nobody's access any more.
      if (!c.owner || !this.opts.inWorkspace(c.owner, this.orgId)) continue;
      const has = (id: string) => this.registry.has(this.orgId, refOf(c), id);
      // The agent is its owner's: a personal connector is one of this session's only when the
      // session's owner has it (or, in a session nobody owns, someone here does).
      const candidate = owner && owner !== "unknown" ? has(owner) : counted.some((p) => has(p.id));
      if (!candidate) continue;
      const without = counted.filter((p) => !has(p.id));
      if (counted.length > 0 && without.length === 0) usable.push(c);
      else aside.push({ connector: c, because: without });
    }
    return { usable, aside };
  }

  /** Why a connector may not be used right now, as a sentence; null when it may. */
  private asideReason(id: string): string | null {
    const hit = this.standing().aside.find((a) => a.connector.id === id);
    if (!hit) {
      const c = this.registry.get(this.orgId, id);
      if (!c) return "That connector was removed.";
      return this.standing().usable.some((u) => u.id === id)
        ? null
        : `${connectorLabel(c)} is not one of this session's connectors.`;
    }
    return asideSentence(connectorLabel(hit.connector), hit.because);
  }

  /**
   * Bring the session's record up to date: when the connectors set aside are not the ones the
   * log last said, say so once on every branch. `cause` words the sentence when a person's
   * arrival or departure is what changed it.
   */
  sync(cause?: { joined?: string; left?: string }): void {
    const s = this.session;
    if (!s) return;
    const now = this.standing().aside.map((a) => ({
      connector: refOf(a.connector),
      because: a.because.map((p) => p.name),
    }));
    const key = (list: { connector: ConnectorRef; because: string[] }[]) =>
      JSON.stringify(list.map((a) => [a.connector.id, [...a.because].sort()]).sort());
    for (const branch of s.branches()) {
      const was = s.state(branch).connectorsAside;
      if (key(was) === key(now)) continue;
      const added = now.filter((a) => !was.some((w) => w.connector.id === a.connector.id));
      const back = was.filter((w) => !now.some((a) => a.connector.id === w.connector.id));
      const parts: string[] = [];
      if (cause?.joined) parts.push(`${cause.joined} joined.`);
      if (cause?.left) parts.push(`${cause.left} left.`);
      for (const a of added)
        parts.push(
          cause?.joined && a.because.length === 1 && a.because[0] === cause.joined
            ? `${a.connector.label} is set aside while ${cause.joined} is here.`
            : asideSentence(
                a.connector.label,
                a.because.map((name) => ({ id: name, name })),
              ),
        );
      for (const b of back) parts.push(`${b.connector.label} is back.`);
      // Only who it is set aside for changed: nothing new to say, the record is still updated.
      const text = added.length || back.length ? parts.join(" ") : "";
      s.connectorsChanged(branch, now, text);
    }
  }

  /** Every enabled tool of the session's connectors; the ones set aside say so when asked or called. */
  tools(): ToolImpl[] {
    if (!this.session) return [];
    const { usable, aside } = this.standing();
    const out: ToolImpl[] = [];
    for (const c of [...usable, ...aside.map((a) => a.connector)])
      for (const t of c.tools)
        if (!c.off.includes(t.name))
          out.push(this.registry.toolOf(this.orgId, c, t, () => this.asideReason(c.id)));
    return out;
  }

  /** The runner's hook (packages/runner/src/connectors.ts). */
  access(): ConnectorAccess {
    return {
      sync: () => this.sync(),
      readable: (ref) => {
        if (!ref.owner) return true;
        const counted = this.counted();
        return counted.length > 0 && counted.every((p) => this.registry.has(this.orgId, ref, p.id));
      },
      withheldNote: (ref) => {
        const without = this.counted().filter((p) => !this.registry.has(this.orgId, ref, p.id));
        const names = listOf(without.map((p) => p.name)) || "Someone";
        const owner = ref.owner ? this.opts.nameOf(ref.owner) : "its owner";
        return `WITHHELD. This result came from ${ref.label}. ${names} ${isAre(without.length || 1)} in the conversation and ${ref.label} is not shared with ${without.length > 1 ? "them" : names}, so its content is not shown to you now. Do not repeat it from memory. Say that it came from ${ref.label}, which is not shared with everyone here, and offer to ask ${owner}.`;
      },
      listing: () => this.listing(),
    };
  }

  private listing(): ConnectorListing[] {
    const { usable, aside } = this.standing();
    const row = (c: StoredConnector, reason?: string): ConnectorListing => ({
      id: c.id,
      name: c.name,
      label: connectorLabel(c),
      slug: c.slug,
      scope: c.scope,
      ...(c.ownerName ? { ownerName: c.ownerName } : {}),
      tools: reason
        ? []
        : c.tools
            .filter((t) => !c.off.includes(t.name))
            .map((t) => ({
              name: connectorToolName(c.slug, t.name),
              description: t.description,
              readOnly: t.readOnly,
              schema: t.inputSchema,
            })),
      ...(reason ? { aside: reason } : {}),
    });
    return [
      ...usable.map((c) => row(c)),
      ...aside.map((a) => row(a.connector, asideSentence(connectorLabel(a.connector), a.because))),
    ];
  }

  /** What Details shows of this session's connectors. */
  describe(): SessionConnectorsView {
    const { usable, aside } = this.standing();
    const row = (c: StoredConnector): SessionConnectorRow => ({
      id: c.id,
      label: connectorLabel(c),
      scope: c.scope,
      tools: c.tools.filter((t) => !c.off.includes(t.name)).length,
      status: c.status,
    });
    return {
      inUse: usable.map(row),
      aside: aside.map((a) => ({
        ...row(a.connector),
        because: a.because.map((p) => p.name),
        reason: asideSentence(connectorLabel(a.connector), a.because),
      })),
    };
  }

  // ---- what a reader may be sent ----------------------------------------------------------

  private can(viewerId: string | null): (c: ConnectorRef) => boolean {
    return (c) => this.registry.has(this.orgId, c, viewerId);
  }

  /** A branch's events as one person may be sent them. `null` reads as nobody in particular. */
  views(events: readonly SessionEvent[], viewerId: string | null): SessionEvent[] {
    if (!this.personal || !touchesPersonal(events)) return events as SessionEvent[];
    return viewEvents(events, this.can(viewerId));
  }

  /**
   * One event of the session's log, just written, as each person may be sent it: a function of
   * the reader, or null when the event is everyone's as it is (nearly always).
   */
  viewer(e: SessionEvent): ((viewerId: string | null) => SessionEvent) | null {
    const s = this.session;
    if (e.kind === "agent.tool.completed" && e.payload.result.connector?.owner)
      this.personal = true;
    if (
      !s ||
      !this.personal ||
      (e.kind !== "agent.model.completed" &&
        e.kind !== "agent.tool.requested" &&
        e.kind !== "agent.tool.completed" &&
        e.kind !== "approval.requested" &&
        e.kind !== "plan.proposed")
    )
      return null;
    // The turn's events up to this one decide: what the agent does after it read a personal
    // connector's result is withheld with it.
    const all = s.events(e.branch);
    let from = Math.min(e.seq, all.length - 1);
    while (from > 0 && all[from]?.kind !== "agent.turn.started") from--;
    const span = all.slice(from, e.seq + 1);
    if (!touchesPersonal(span)) return null;
    return (viewerId) => {
      const viewed = viewEvents(span, this.can(viewerId));
      return viewed[viewed.length - 1] ?? e;
    };
  }

  /** One event as one person may be sent it. `null` reads as nobody in particular. */
  view(e: SessionEvent, viewerId: string | null): SessionEvent {
    return this.viewer(e)?.(viewerId) ?? e;
  }

  /** The folded state of a branch as one person may read it. */
  stateFor(branch: string, viewerId: string | null) {
    const s = this.session;
    if (!s) throw new Error("no session attached");
    if (!this.personal) return s.state(branch);
    const events = s.events(branch);
    return touchesPersonal(events) ? fold(this.views(events, viewerId)) : s.state(branch);
  }
}

/** "Ana's Mailbox is set aside while Bo is here: it is not shared with Bo." */
export function asideSentence(label: string, because: readonly Person[]): string {
  if (!because.length) return `${label} is set aside: nobody it is shared with is here.`;
  const names = listOf(because.map((p) => p.name));
  return `${label} is set aside while ${names} ${isAre(because.length)} here: it is not shared with ${because.length > 1 ? "them" : names}.`;
}
