/**
 * Changing the secret that seals model keys and connector credentials, without stopping the
 * server (keys.ts has the secrets and the sealing itself; docs/07_security_and_compliance.md,
 * "The sealing key").
 *
 * The operator starts the server with the new secret as the current one and the old one as
 * `HENOSIS_KEYS_SECRET_PREVIOUS`: everything still opens. `henosis keys rotate` then asks for
 * each sealed thing to be sealed again under the current secret. Like `henosis account reset`
 * and `henosis workspace admin`, the command writes one document of its own
 * (`keys-rotation`) beside a running server and never the sealed things themselves: only the
 * serving process writes those. The server takes the request in within a few seconds (or when
 * it next starts), seals again what the previous secret sealed, writes an audit row in each
 * workspace it changed, and leaves the count in the same document for the command to print.
 *
 * It is safe to ask twice and safe to be interrupted: what is already under the current
 * secret is left alone, and a request that was not finished is still there on the next start.
 * `--dry-run` counts and writes nothing.
 *
 *   GET /api/workspaces/:org/sealing    what an admin reads in Settings: where the secret
 *                                       comes from and whether anything of the workspace is
 *                                       still sealed under the previous one
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Auth, Principal } from "./auth.js";
import { type ConnectorRegistry, rotateSealedSecrets } from "./connectors.js";
import { bearerOf } from "./http.js";
import {
  type KeysSecretSource,
  type KeysSecrets,
  KeyVault,
  noSealCounts,
  type SealCounts,
  Sealer,
} from "./keys.js";
import type { OrgRegistry } from "./orgs.js";
import { countDeviceSeals } from "./reach.js";
import type { LiveStore } from "./store/index.js";

export const KEYS_ROTATION_DOC = "keys-rotation";
export const SEALING_PATH = /^\/api\/workspaces\/([^/]+)\/sealing$/;

/** What one rotation did, or what a dry run found. */
export interface RotationCount extends SealCounts {
  /** Sealed again under the current secret by this run. */
  rotated: number;
  /** Workspaces in which something was sealed again. */
  workspaces: number;
}

interface RotationDoc {
  /** A rotation somebody asked for and no server has carried out yet. */
  requested: { id: string; at: number } | null;
  /** The last one carried out. */
  last: { id: string; at: number; count: RotationCount } | null;
}

function rotationDoc(store: LiveStore): RotationDoc {
  const doc = store.readDoc(KEYS_ROTATION_DOC) as Partial<RotationDoc> | null;
  const requested =
    doc?.requested && typeof doc.requested.id === "string" && typeof doc.requested.at === "number"
      ? { id: doc.requested.id, at: doc.requested.at }
      : null;
  const last =
    doc?.last &&
    typeof doc.last.id === "string" &&
    typeof doc.last.at === "number" &&
    doc.last.count
      ? { id: doc.last.id, at: doc.last.at, count: doc.last.count }
      : null;
  return { requested, last };
}

const emptyCount = (): RotationCount => ({ ...noSealCounts(), rotated: 0, workspaces: 0 });

function add(into: RotationCount, from: Map<string, SealCounts & { rotated: number }>): void {
  for (const c of from.values()) {
    into.current += c.current;
    into.previous += c.previous;
    into.unreadable += c.unreadable;
    into.rotated += c.rotated;
  }
}

/**
 * The command's dry run: what a rotation would do with the store as it is and these secrets.
 * `previous` is what would be sealed again; nothing is written.
 */
export function countRotation(store: LiveStore, secrets: KeysSecrets): RotationCount {
  const out = emptyCount();
  if (!secrets.current) return out;
  const keys = new KeyVault(store, secrets.current, secrets.previous).rotate(true);
  const creds = rotateSealedSecrets(
    store,
    new Sealer(secrets.current, secrets.previous),
    secrets.current,
    true,
  );
  add(out, keys);
  add(out, creds);
  // A person's devices belong to no workspace: their push keys count in the totals only.
  const devices = countDeviceSeals(store, new Sealer(secrets.current, secrets.previous));
  out.current += devices.current;
  out.previous += devices.previous;
  out.unreadable += devices.unreadable;
  const touched = new Set<string>();
  for (const from of [keys, creds])
    for (const [org, c] of from) if (c.previous > 0) touched.add(org);
  out.workspaces = touched.size;
  return out;
}

/** The command's half: leave the request for the server. Answers its id, to wait for. */
export function queueRotation(store: LiveStore, now: number = Date.now()): string {
  const doc = rotationDoc(store);
  // A request that is still waiting is the same request.
  if (doc.requested) return doc.requested.id;
  const id = randomBytes(6).toString("hex");
  store.writeDoc(KEYS_ROTATION_DOC, { ...doc, requested: { id, at: now } });
  return id;
}

/** What the last rotation carried out did; the command reads it to know its request was served. */
export function lastRotation(store: LiveStore): RotationDoc["last"] {
  return rotationDoc(store).last;
}

export interface ApplyRotationDeps {
  store: LiveStore;
  vault: KeyVault;
  connectors: ConnectorRegistry;
  /** People's devices (reach.ts): the push keys a browser gave are sealed with the same secret. */
  devices?: { rotate(dry: boolean): SealCounts & { rotated: number } } | undefined;
  /** A row of a workspace's audit trail (governance.ts `recordAdmin`). */
  audit: (orgId: string, act: string, note: string) => void;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

/**
 * The server's half: when a rotation was asked for, seal again everything the previous secret
 * sealed, write an audit row in each workspace that had something, and leave the count.
 * Returns the count, or null when nothing was asked for.
 */
export function applyRotation(deps: ApplyRotationDeps): RotationCount | null {
  let doc: RotationDoc;
  try {
    doc = rotationDoc(deps.store);
  } catch {
    return null;
  }
  if (!doc.requested) return null;
  const count = emptyCount();
  const keys = deps.vault.rotate(false);
  const creds = deps.connectors.rotate(false);
  add(count, keys);
  add(count, creds);
  // Push keys are a person's, not a workspace's: they count, and no audit trail has a row.
  const devices = deps.devices?.rotate(false);
  if (devices) {
    count.current += devices.current;
    count.previous += devices.previous;
    count.unreadable += devices.unreadable;
    count.rotated += devices.rotated;
  }
  const orgs = new Set([...keys.keys(), ...creds.keys()]);
  for (const orgId of orgs) {
    const n = (keys.get(orgId)?.rotated ?? 0) + (creds.get(orgId)?.rotated ?? 0);
    if (n === 0) continue;
    count.workspaces += 1;
    try {
      deps.audit(
        orgId,
        "sealing key rotated",
        `${n} sealed ${n === 1 ? "secret" : "secrets"} of the workspace (model keys and connector credentials) ${n === 1 ? "was" : "were"} sealed again under the server's current sealing key (henosis keys rotate)`,
      );
    } catch (err) {
      deps.log?.(
        `keys: audit row not written: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Written last: a server that stopped half way finds the request still there and finishes.
  deps.store.writeDoc(KEYS_ROTATION_DOC, {
    requested: null,
    last: { id: doc.requested.id, at: (deps.now ?? Date.now)(), count },
  });
  deps.log?.(
    `keys: rotation ${doc.requested.id}: ${count.rotated} sealed again in ${count.workspaces} ${count.workspaces === 1 ? "workspace" : "workspaces"}, ${count.current} already current, ${count.unreadable} unreadable`,
  );
  return count;
}

/** How many sealed things (of one workspace, or of all) open under which secret. */
export function sealingCounts(
  vault: KeyVault,
  connectors: ConnectorRegistry,
  orgId?: string,
): SealCounts {
  const a = vault.sealing(orgId);
  const b = connectors.sealing(orgId);
  return {
    current: a.current + b.current,
    previous: a.previous + b.previous,
    unreadable: a.unreadable + b.unreadable,
  };
}

/** What Settings, Workspace says of the sealing key. */
export interface SealingView {
  /** Whether this server can seal anything at all. */
  configured: boolean;
  source: KeysSecretSource;
  /** Whether a previous secret is accepted for opening right now. */
  previous: boolean;
  /** This workspace's sealed secrets by the secret they open under. */
  counts: SealCounts;
  /** When the last rotation was carried out, and how much it sealed again on this server. */
  last: { at: number; rotated: number } | null;
}

export interface SealingApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  store: LiveStore;
  vault: KeyVault;
  connectors: ConnectorRegistry;
  source: KeysSecretSource;
  previous: boolean;
}

/** Handle `GET /api/workspaces/:org/sealing`; false when the URL is not it. */
export function handleSealingApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: SealingApiContext,
  json: (code: number, body: unknown) => boolean,
): boolean {
  const m = url.pathname.match(SEALING_PATH);
  if (!m) return false;
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  if (!ctx.auth.acceptsSharedToken(bearerOf(req, url))) return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  // Outside the workspace it does not exist, as far as the answer says.
  if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId) || !ctx.orgs.isMember(userId, orgId))
    return json(404, { error: "That workspace does not exist." });
  if ((req.method ?? "GET") !== "GET") return json(405, { error: "GET" });
  if (!ctx.orgs.isOrgAdmin(userId, orgId))
    return json(403, { error: "Only an admin of the workspace reads how its keys are sealed." });
  const last = lastRotation(ctx.store);
  const view: SealingView = {
    configured: ctx.vault.configured,
    source: ctx.source,
    previous: ctx.previous,
    counts: sealingCounts(ctx.vault, ctx.connectors, orgId),
    last: last ? { at: last.at, rotated: last.count.rotated } : null,
  };
  return json(200, { sealing: view });
}
