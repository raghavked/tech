/**
 * A workspace's network policy and what the firewall did with it
 * (docs/21_network_and_guard.md; the gate itself is packages/runner/src/egress.ts).
 *
 * WHERE IT IS KEPT
 *
 *   The store document `policy` holds every workspace's policy. This module owns two of its
 *   top-level fields and writes nothing else of it, so other fields of the document (spend
 *   caps, retention) stay as their own owners left them:
 *
 *     { "egress": { "<orgId>": { "mode": "allowlist" | "open", "hosts": ["example.com"] } },
 *       "guard":  { "<orgId>": "rules" | "model" },
 *       "providerCode": { "<orgId>": true } }
 *
 *   `providerCode` is whether the workspace's agents may run code in the model provider's own
 *   sandbox (packages/runner/src/providerCode.ts). It is off until an admin turns it on. The
 *   code runs at the provider, outside this list of hosts: the list rules what this server
 *   reaches, not what a provider's sandbox does.
 *
 *   The document `network` is this module's own: the last refused attempts and the requests
 *   to allow a host, per workspace.
 *
 * WHAT ANOTHER MODULE CALLS
 *
 *   `WorkspaceNetwork.firewall(orgId)` is the `Firewall` a session's runner is given: its
 *   `net` is the one gate (`ctx.net` in a tool). A connector that makes a call outside a
 *   session's tool (a webhook the server itself sends for a workspace) goes through the same
 *   gate with `network.net(orgId).request({ url, method, headers, body })`.
 *
 * DEFAULTS
 *
 *   A workspace that has set nothing: `allowlist` with an empty list on a server of
 *   workspaces; on a server one organisation runs for itself, `allowlist` with the hosts the
 *   server was started with (`henosis serve --allow host,host`, or `--egress open`).
 */

import type { EgressRefusalCode } from "@henosis/protocol";
import {
  DEFAULT_EGRESS_POLICY,
  Egress,
  type EgressOptions,
  type EgressPolicy,
  type Firewall,
  type GuardMode,
  MAX_EGRESS_HOSTS,
  type Model,
  type Net,
  normalizeEgressPolicy,
  parseHostEntry,
  refusalAskable,
} from "@henosis/runner";
import type { LiveStore } from "./store/index.js";

export const POLICY_DOC = "policy";
export const NETWORK_DOC = "network";

/** How many refused attempts and open requests a workspace keeps. */
export const MAX_REFUSED_ROWS = 50;
export const MAX_ALLOW_REQUESTS = 50;

/** One refused attempt, as the Network card lists it. */
export interface RefusedRow {
  id: string;
  /** The host; for a refusal an admin can lift, the entry they would add. */
  host: string;
  code: EgressRefusalCode;
  reason: string;
  /** Whether allowing `host` would let the call through. */
  askable: boolean;
  projectId: string;
  sessionId: string;
  sessionTitle: string;
  /** Whose agent asked: the session's owner. */
  who: string | null;
  whoName: string | null;
  at: string;
  /** How many times the same host was refused in the same session. */
  count: number;
}

/** A person asked the admins to allow a host. */
export interface AllowRequest {
  id: string;
  host: string;
  by: string;
  byName: string;
  projectId: string | null;
  sessionId: string | null;
  at: string;
}

interface NetworkFile {
  refused: Record<string, RefusedRow[]>;
  requests: Record<string, AllowRequest[]>;
}

/** A change to the list that could not be made; `message` is the sentence the field shows. */
export class NetworkError extends Error {
  constructor(
    readonly code: "invalid" | "conflict" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "NetworkError";
  }
}

export interface WorkspaceNetworkOptions {
  store: LiveStore;
  /** A server of workspaces: inside addresses are refused whatever a list says. */
  strict: () => boolean;
  /** The workspace's name for the sentences. */
  nameOf: (orgId: string) => string;
  /** The policy of a workspace that has set none, on a one-organisation server. */
  defaults?: EgressPolicy | undefined;
  /** The workspace's own model for the guard's screen; null when it has no key of its own. */
  screenModel: (orgId: string) => Model | null;
  /** Test seams of the gate (egress.ts): the resolver and where a checked address is dialled. */
  resolve?: EgressOptions["resolve"];
  dial?: EgressOptions["dial"];
  now?: (() => Date) | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export class WorkspaceNetwork {
  private readonly firewalls = new Map<string, Firewall>();
  private counter = 0;

  constructor(private readonly opts: WorkspaceNetworkOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  // ---- the policy document: two fields of it, nothing else ------------------------------

  private policyDoc(): Record<string, unknown> {
    const doc = this.opts.store.readDoc(POLICY_DOC);
    return isRecord(doc) ? doc : {};
  }

  /** Write one of this module's fields for one workspace; every other part of the document stays. */
  private writeField(
    field: "egress" | "guard" | "providerCode",
    orgId: string,
    value: unknown,
  ): void {
    const doc = this.policyDoc();
    const own = isRecord(doc[field]) ? { ...(doc[field] as Record<string, unknown>) } : {};
    own[orgId] = value;
    this.opts.store.writeDoc(POLICY_DOC, { ...doc, [field]: own });
  }

  /** What a workspace that set nothing gets. */
  defaultEgress(): EgressPolicy {
    if (this.opts.strict()) return { ...DEFAULT_EGRESS_POLICY, hosts: [] };
    return normalizeEgressPolicy(this.opts.defaults ?? DEFAULT_EGRESS_POLICY);
  }

  /** The workspace's policy as the gate reads it, at this moment. */
  egress(orgId: string): EgressPolicy {
    const all = this.policyDoc().egress;
    const own = isRecord(all) ? all[orgId] : undefined;
    return own === undefined ? this.defaultEgress() : normalizeEgressPolicy(own);
  }

  /** Whether the workspace has set a policy of its own (else it runs on the server's default). */
  hasOwnEgress(orgId: string): boolean {
    const all = this.policyDoc().egress;
    return isRecord(all) && all[orgId] !== undefined;
  }

  guard(orgId: string): GuardMode {
    const all = this.policyDoc().guard;
    return isRecord(all) && all[orgId] === "model" ? "model" : "rules";
  }

  /** Whether the workspace's agents may run code in the model provider's own sandbox. Off by default. */
  providerCode(orgId: string): boolean {
    const all = this.policyDoc().providerCode;
    return isRecord(all) && all[orgId] === true;
  }

  setProviderCode(orgId: string, on: unknown): boolean {
    if (typeof on !== "boolean")
      throw new NetworkError("invalid", "Code at the provider is true or false.");
    this.writeField("providerCode", orgId, on);
    return on;
  }

  setMode(orgId: string, mode: unknown): EgressPolicy {
    if (mode !== "allowlist" && mode !== "open")
      throw new NetworkError("invalid", "The mode is allowlist or open.");
    const next: EgressPolicy = { ...this.egress(orgId), mode };
    this.writeField("egress", orgId, next);
    return next;
  }

  setGuard(orgId: string, guard: unknown): GuardMode {
    if (guard !== "rules" && guard !== "model")
      throw new NetworkError("invalid", "The guard is rules or model.");
    this.writeField("guard", orgId, guard);
    return guard;
  }

  /** Add one entry as a person typed it. The refusal is a sentence for the field. */
  allow(orgId: string, raw: unknown): { policy: EgressPolicy; entry: string } {
    const parsed = parseHostEntry(raw, { strict: this.opts.strict() });
    if (!parsed.ok) throw new NetworkError("invalid", parsed.error);
    const policy = this.egress(orgId);
    if (policy.hosts.includes(parsed.entry))
      throw new NetworkError("conflict", `${parsed.entry} is already on the list.`);
    if (policy.hosts.length >= MAX_EGRESS_HOSTS)
      throw new NetworkError(
        "conflict",
        `A list holds ${MAX_EGRESS_HOSTS} hosts at most. Remove one first.`,
      );
    const next = { mode: policy.mode, hosts: [...policy.hosts, parsed.entry] };
    this.writeField("egress", orgId, next);
    // What was waiting on this host is settled: the refused rows and the requests for it go.
    this.settle(orgId, parsed.entry);
    return { policy: next, entry: parsed.entry };
  }

  remove(orgId: string, entry: string): EgressPolicy {
    const policy = this.egress(orgId);
    if (!policy.hosts.includes(entry))
      throw new NetworkError("not_found", `${entry} is not on the list.`);
    const next = { mode: policy.mode, hosts: policy.hosts.filter((h) => h !== entry) };
    this.writeField("egress", orgId, next);
    return next;
  }

  // ---- the gate, per workspace ---------------------------------------------------------

  /** The one gate of a workspace: every outbound call made for it goes through here. */
  net(orgId: string): Net {
    return this.firewall(orgId).net;
  }

  /** What a session's runner is given (runner/guard.ts `Firewall`). One per workspace. */
  firewall(orgId: string): Firewall {
    let f = this.firewalls.get(orgId);
    if (!f) {
      f = {
        net: new Egress({
          policy: () => this.egress(orgId),
          strict: this.opts.strict(),
          workspace: () => this.opts.nameOf(orgId),
          ...(this.opts.resolve ? { resolve: this.opts.resolve } : {}),
          ...(this.opts.dial ? { dial: this.opts.dial } : {}),
        }),
        guard: () => this.guard(orgId),
        screenModel: () => this.opts.screenModel(orgId),
        // Read at every model call, so a change in Settings rules the next call.
        providerCode: () => this.providerCode(orgId),
      };
      this.firewalls.set(orgId, f);
    }
    return f;
  }

  // ---- what was refused, and who asked for what -----------------------------------------

  private networkDoc(): NetworkFile {
    const doc = this.opts.store.readDoc(NETWORK_DOC);
    const d = isRecord(doc) ? doc : {};
    return {
      refused: isRecord(d.refused) ? (d.refused as Record<string, RefusedRow[]>) : {},
      requests: isRecord(d.requests) ? (d.requests as Record<string, AllowRequest[]>) : {},
    };
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}${this.now().getTime().toString(36)}${this.counter.toString(36)}`;
  }

  refused(orgId: string): RefusedRow[] {
    const rows = this.networkDoc().refused[orgId];
    return Array.isArray(rows) ? [...rows].reverse() : [];
  }

  requests(orgId: string): AllowRequest[] {
    const rows = this.networkDoc().requests[orgId];
    return Array.isArray(rows) ? [...rows].reverse() : [];
  }

  /** A session's tool was refused (the `egress.refused` event): keep it for the workspace's admins. */
  noteRefused(
    orgId: string,
    at: {
      projectId: string;
      sessionId: string;
      sessionTitle: string;
      who: string | null;
      whoName: string | null;
    },
    refusal: { host: string; code: EgressRefusalCode; reason: string },
  ): void {
    const doc = this.networkDoc();
    const rows = Array.isArray(doc.refused[orgId]) ? [...(doc.refused[orgId] as RefusedRow[])] : [];
    const same = rows.findIndex(
      (r) => r.host === refusal.host && r.code === refusal.code && r.sessionId === at.sessionId,
    );
    const stamp = this.now().toISOString();
    if (same >= 0) {
      const was = rows[same] as RefusedRow;
      rows.splice(same, 1);
      rows.push({ ...was, at: stamp, count: was.count + 1, reason: refusal.reason });
    } else {
      rows.push({
        id: this.nextId("rf"),
        host: refusal.host,
        code: refusal.code,
        reason: refusal.reason,
        askable: refusalAskable(refusal.code),
        ...at,
        at: stamp,
        count: 1,
      });
    }
    doc.refused[orgId] = rows.slice(-MAX_REFUSED_ROWS);
    this.opts.store.writeDoc(NETWORK_DOC, doc);
  }

  /**
   * A person asks the admins to allow a host. The same host asked again by the same person is
   * the same request, made fresh. Throws when the host does not read as an entry.
   */
  request(
    orgId: string,
    raw: unknown,
    by: { userId: string; name: string },
    at: { projectId: string | null; sessionId: string | null },
  ): AllowRequest {
    const parsed = parseHostEntry(raw, { strict: this.opts.strict() });
    if (!parsed.ok) throw new NetworkError("invalid", parsed.error);
    if (this.egress(orgId).hosts.includes(parsed.entry))
      throw new NetworkError("conflict", `${parsed.entry} is already on the list.`);
    const doc = this.networkDoc();
    const rows = (Array.isArray(doc.requests[orgId]) ? doc.requests[orgId] : []).filter(
      (r) => !(r.host === parsed.entry && r.by === by.userId),
    );
    const made: AllowRequest = {
      id: this.nextId("rq"),
      host: parsed.entry,
      by: by.userId,
      byName: by.name,
      projectId: at.projectId,
      sessionId: at.sessionId,
      at: this.now().toISOString(),
    };
    rows.push(made);
    doc.requests[orgId] = rows.slice(-MAX_ALLOW_REQUESTS);
    this.opts.store.writeDoc(NETWORK_DOC, doc);
    return made;
  }

  /** Take a refused row off the list without allowing its host. */
  dismiss(orgId: string, rowId: string): void {
    const doc = this.networkDoc();
    doc.refused[orgId] = (doc.refused[orgId] ?? []).filter((r) => r.id !== rowId);
    doc.requests[orgId] = (doc.requests[orgId] ?? []).filter((r) => r.id !== rowId);
    this.opts.store.writeDoc(NETWORK_DOC, doc);
  }

  /** A host was allowed: the rows and requests that were waiting on that entry are settled. */
  private settle(orgId: string, entry: string): void {
    const doc = this.networkDoc();
    const refused = (doc.refused[orgId] ?? []).filter((r) => !(r.askable && r.host === entry));
    const requests = (doc.requests[orgId] ?? []).filter((r) => r.host !== entry);
    if (
      refused.length === (doc.refused[orgId] ?? []).length &&
      requests.length === (doc.requests[orgId] ?? []).length
    )
      return;
    doc.refused[orgId] = refused;
    doc.requests[orgId] = requests;
    this.opts.store.writeDoc(NETWORK_DOC, doc);
  }

  /** A workspace is gone or a server is closing: nothing is kept in memory for it. */
  forget(orgId: string): void {
    this.firewalls.delete(orgId);
  }
}
