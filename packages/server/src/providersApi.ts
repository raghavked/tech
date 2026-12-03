/**
 * A workspace's model providers over HTTP (keys.ts, models.ts): the keys it brings, one per
 * provider, the default model of each, and which provider its agents run on by default.
 *
 *   GET    /api/workspaces/:org/providers                 every provider and its state; never a key
 *   PUT    /api/workspaces/:org/providers  { default }    choose the workspace's default provider (admin)
 *   PUT    /api/workspaces/:org/providers/:provider { key?, model?, baseUrl?, name? }
 *                                                         connect or replace the key (checked with the
 *                                                         provider first), pick the default model, or
 *                                                         move the custom endpoint (admin)
 *   DELETE /api/workspaces/:org/providers/:provider       disconnect the key (admin)
 *   POST   /api/workspaces/:org/providers/:provider/check ask the provider again whether the key works (admin)
 *   GET    /api/workspaces/:org/providers/:provider/models  the models the key can use, as the
 *                                                         provider lists them
 *
 * `:provider` is `anthropic`, `openai`, `google` or `custom` (an OpenAI-compatible endpoint
 * the workspace names: `baseUrl`, held to the server's endpoint policy in endpoints.ts, and a
 * `name` to call it by).
 *
 * The rules are the workspace routes' (workspaceApi.ts). Every route needs a person. On a
 * server of workspaces a route answers only the workspace's members, and 404 to anyone else,
 * so a workspace's existence is not disclosed. Writes need an admin of the workspace. A
 * member reads which providers are connected and the models they offer (to pick one for
 * their own agent) but not which key it is: its last characters, who connected it and where
 * a custom endpoint lives are for the admins. On a one-org server every route here asks for
 * the shared token where its owner set one.
 */
import type { IncomingMessage } from "node:http";
import { MODEL_ID_PATTERN } from "@henosis/fleet";
import {
  checkClaudeKey,
  checkOpenAICompatKey,
  DEFAULT_CLAUDE_MODEL,
  type KeyCheck,
  listClaudeModels,
  listOpenAICompatModels,
} from "@henosis/runner";
import type { Auth, Principal } from "./auth.js";
import { EndpointError, type EndpointPolicy } from "./endpoints.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import { cleanKeyFor, KEY_PROVIDERS, KeyProvider, type KeyStatus, type KeyVault } from "./keys.js";
import type { KeyedEndpoint, ModelFactory, ModelSource, RunsOn } from "./models.js";
import { type OrgRegistry, WorkspaceError } from "./orgs.js";

export const PROVIDERS_PATH =
  /^\/api\/workspaces\/([^/]+)\/providers(?:\/([^/]+)(?:\/(check|models))?)?$/;

export interface ProvidersApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  vault: KeyVault;
  models: ModelFactory;
  /** Ask a provider whether a key works (and can use a model); never called when offline. */
  check: (endpoint: KeyedEndpoint, key: string, model?: string) => Promise<KeyCheck>;
  /** The models a key can use, as its provider lists them. */
  list: (endpoint: KeyedEndpoint, key: string) => Promise<{ id: string; name: string }[]>;
  /** Whether provider calls are blocked (HENOSIS_OFFLINE): a key is then kept unchecked. */
  offline: () => boolean;
  /** Where a custom endpoint may point on this server. */
  policy: EndpointPolicy;
  /** A custom endpoint's base URL, held to the policy and tidied; throws `EndpointError`. */
  assertEndpoint: (raw: unknown) => Promise<string>;
  /** A display name for a person users.json does not know. */
  nameOf: (userId: string) => string | null;
  /** Read the shared documents again right before a change is written (workspaceApi.ts). */
  fresh?: (() => Promise<void>) | undefined;
  /** Called after a workspace connected a model key (governance.ts says so when no limit is set). */
  onKey?: ((orgId: string) => void) | undefined;
  /** An admin's act, for the audit trail (governance.ts `recordAdmin`): a word and a sentence. */
  audit?: ((orgId: string, by: string | null, act: string, note: string) => void) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

/**
 * How a provider is asked about a key and for its models: Anthropic through its SDK, every
 * other provider at `GET <base>/models`, a workspace's own endpoint through the guarded
 * `fetch` (endpoints.ts). `anthropic` lets a server keep the two calls it always took.
 */
export function providerCalls(opts: {
  customFetch?: typeof fetch | undefined;
  anthropic?:
    | {
        check?: ((key: string, model?: string) => Promise<KeyCheck>) | undefined;
        list?: ((key: string) => Promise<{ id: string; name: string }[]>) | undefined;
      }
    | undefined;
}): Pick<ProvidersApiContext, "check" | "list"> {
  const compat = (e: KeyedEndpoint, key: string) => ({
    baseUrl: e.baseUrl as string,
    apiKey: key,
    label: e.label,
    ...(e.provider === "custom" && opts.customFetch ? { fetch: opts.customFetch } : {}),
  });
  return {
    check: async (e, key, model) => {
      if (e.provider === "anthropic") return (opts.anthropic?.check ?? checkClaudeKey)(key, model);
      // A key is only ever sent to its own provider: without an address nobody is asked.
      if (!e.baseUrl)
        return { ok: false, reason: "unreachable", message: `${e.label} has no address to call.` };
      return checkOpenAICompatKey(compat(e, key), model);
    },
    list: async (e, key) => {
      if (e.provider === "anthropic") return (opts.anthropic?.list ?? listClaudeModels)(key);
      return e.baseUrl ? listOpenAICompatModels(compat(e, key)) : [];
    },
  };
}

/** One provider of a workspace as Settings reads it: never the key. */
export interface ProviderView {
  provider: KeyProvider;
  /** The provider's name; a custom endpoint's is the one its workspace gave it. */
  label: string;
  connected: boolean;
  /** The key's last characters and who connected it: for the workspace's admins. */
  last4: string | null;
  addedBy: string | null;
  addedByName: string | null;
  addedAt: string | null;
  /** The default model its admin picked; empty for none (Anthropic then runs its own default). */
  model: string;
  /** The provider's own default where the server knows one (Anthropic); null elsewhere. */
  defaultModel: string | null;
  /** Connected, but nothing runs on it until a default model is picked. */
  needsModel: boolean;
  status: KeyStatus["status"];
  checkedAt: string | null;
  /** A custom endpoint's address: for the workspace's admins. */
  baseUrl: string | null;
  /** The workspace's default provider: what its agents run on unless a profile names another. */
  isDefault: boolean;
}

export interface ProvidersView {
  providers: ProviderView[];
  defaultProvider: KeyProvider | null;
  /** `workspace`: its own key. `server`: the server owner's model. `demo`: the scripted stand-in. */
  source: ModelSource;
  /** What the workspace's session agents run on right now. */
  running: RunsOn;
  canManage: boolean;
  /** Whether this server can keep keys at all. */
  storage: boolean;
  /** Provider calls are switched off here (HENOSIS_OFFLINE): keys are kept, nobody asked a provider. */
  offline: boolean;
  /** Whether a custom endpoint may be plain http or on a private network here (a one-org server). */
  privateEndpoints: boolean;
}

const STATUS = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const;
const NO_WORKSPACE = "That workspace does not exist.";

function fail(json: Json, err: unknown): boolean {
  if (err instanceof WorkspaceError) return json(STATUS[err.code], { error: err.message });
  if (err instanceof EndpointError) return json(400, { error: err.message, reason: "endpoint" });
  if (err instanceof RequestError) return json(err.status, { error: err.message });
  return json(500, { error: err instanceof Error ? err.message : String(err) });
}

export function providersView(
  ctx: Pick<ProvidersApiContext, "orgs" | "vault" | "models" | "nameOf" | "offline" | "policy">,
  orgId: string,
  userId: string | null,
): ProvidersView {
  const admin = ctx.orgs.isOrgAdmin(userId, orgId);
  const chosen = ctx.vault.defaultProvider(orgId);
  return {
    providers: KEY_PROVIDERS.map((provider): ProviderView => {
      const s = ctx.vault.describe(orgId, provider);
      const by = admin ? s.addedBy : null;
      return {
        provider,
        label: ctx.models.endpoint(orgId, provider).label,
        connected: s.connected,
        last4: admin ? s.last4 : null,
        addedBy: by,
        addedByName: by ? (ctx.orgs.user(by)?.name ?? ctx.nameOf(by) ?? null) : null,
        addedAt: admin ? s.addedAt : null,
        model: s.model,
        defaultModel: provider === "anthropic" ? DEFAULT_CLAUDE_MODEL : null,
        needsModel: s.connected && provider !== "anthropic" && !s.model,
        status: s.status,
        checkedAt: s.checkedAt,
        baseUrl: admin ? (s.baseUrl ?? null) : null,
        isDefault: chosen === provider,
      };
    }),
    defaultProvider: chosen,
    source: ctx.models.source(orgId),
    running: ctx.models.runsOn(orgId, null, true),
    canManage: admin,
    storage: ctx.vault.configured,
    offline: ctx.offline(),
    privateEndpoints: ctx.policy.allowPrivate,
  };
}

/** The model lists the providers answered lately, so a page of pickers asks each provider once. */
const LISTED = new Map<string, { at: number; models: { id: string; name: string }[] }>();
const LISTED_FOR_MS = 60_000;
const LISTED_MAX = 200;

function checkedBody(checked: Exclude<KeyCheck, { ok: true }>) {
  return { error: checked.message, reason: checked.reason };
}

/** Handle the provider routes; false when the URL is not one of them. */
export function handleProvidersApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: ProvidersApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(PROVIDERS_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  // On a one-org server the key's routes ask for the shared token where its owner set one,
  // reads included, as the model routes do.
  if ((method !== "GET" || !ctx.orgs.strict) && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  // Outside the workspace it does not exist, as far as the answer says.
  if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId) || !ctx.orgs.canSee(userId, orgId))
    return json(404, { error: NO_WORKSPACE });
  const fresh = async () => {
    await ctx.fresh?.();
    // What a verified token says of the person is remembered again after the documents were read.
    if (who?.verified) ctx.orgs.resolve(who);
    if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId))
      throw new WorkspaceError("not_found", NO_WORKSPACE);
  };
  // Asked again after anything that waited, so a role taken away meanwhile does not act.
  const needAdmin = (what: string) => {
    if (!ctx.orgs.isOrgAdmin(userId, orgId))
      throw new WorkspaceError("forbidden", `Only an admin of the workspace can ${what}.`);
  };
  const view = (extra: Record<string, unknown> = {}, code = 200) =>
    json(code, { ...providersView(ctx, orgId, userId), ...extra });
  const work = async (): Promise<boolean> => {
    const rawProvider = m[2] ? decodeURIComponent(m[2]) : null;
    if (rawProvider === null) {
      if (method === "GET") return view();
      if (method !== "PUT") return json(405, { error: "GET or PUT" });
      needAdmin("choose its default provider");
      const body = await readJson(req);
      const wanted = KeyProvider.safeParse(body.default);
      if (!wanted.success)
        throw new WorkspaceError("invalid", "A default is one of the workspace's providers.");
      await fresh();
      needAdmin("choose its default provider");
      if (!ctx.vault.setDefaultProvider(orgId, wanted.data))
        throw new WorkspaceError("not_found", "Connect a key for that provider first.");
      ctx.audit?.(
        orgId,
        userId,
        "default provider set",
        `${wanted.data} made the default provider`,
      );
      ctx.log?.(`keys: ${userId} made ${wanted.data} the default provider of ${orgId}`);
      return view();
    }
    const parsed = KeyProvider.safeParse(rawProvider);
    if (!parsed.success) return json(404, { error: "That is not a provider this server knows." });
    const provider = parsed.data;
    const label = () => ctx.models.endpoint(orgId, provider).label;

    if (m[3] === "models") {
      if (method !== "GET") return json(405, { error: "GET" });
      const key = ctx.vault.key(orgId, provider);
      if (!key || ctx.offline()) return json(200, { models: [] });
      const cacheKey = `${orgId}:${provider}:${ctx.vault.version(orgId)}`;
      const kept = LISTED.get(cacheKey);
      if (kept && Date.now() - kept.at < LISTED_FOR_MS) return json(200, { models: kept.models });
      try {
        const models = await ctx.list(ctx.models.endpoint(orgId, provider), key);
        if (LISTED.size >= LISTED_MAX) LISTED.clear();
        LISTED.set(cacheKey, { at: Date.now(), models });
        return json(200, { models });
      } catch {
        return json(200, { models: [], error: `${label()} could not be reached.` });
      }
    }

    if (m[3] === "check") {
      if (method !== "POST") return json(405, { error: "POST" });
      needAdmin("check its key");
      const key = ctx.vault.key(orgId, provider);
      if (!key)
        throw new WorkspaceError("not_found", "The workspace has no key for that provider.");
      if (ctx.offline()) return view();
      const endpoint = ctx.models.endpoint(orgId, provider);
      // A custom endpoint is held to the policy again, as it is at every call.
      if (provider === "custom") await ctx.assertEndpoint(endpoint.baseUrl);
      const checked = await ctx.check(
        endpoint,
        key,
        ctx.vault.describe(orgId, provider).model || undefined,
      );
      // The provider took its time: the verdict is written on the keys as they are now, and
      // only if the key it is about is still the workspace's key.
      await fresh();
      if (ctx.vault.key(orgId, provider) === key) {
        if (checked.ok) ctx.vault.mark(orgId, "ok", undefined, provider);
        else if (checked.reason === "refused")
          ctx.vault.mark(orgId, "refused", undefined, provider);
      }
      return view(checked.ok ? {} : checkedBody(checked));
    }

    if (method === "GET") return view();
    if (method === "DELETE") {
      needAdmin("disconnect a key");
      await fresh();
      needAdmin("disconnect a key");
      ctx.vault.remove(orgId, provider);
      ctx.audit?.(orgId, userId, "key disconnected", `The ${provider} key was disconnected`);
      ctx.log?.(`keys: ${userId} disconnected the ${provider} key of ${orgId}`);
      return view();
    }
    if (method !== "PUT") return json(405, { error: "GET, PUT or DELETE" });
    needAdmin("connect a key");
    if (!ctx.vault.configured)
      return json(503, {
        error: "This server cannot keep keys yet: whoever runs it sets HENOSIS_KEYS_SECRET first.",
      });
    const body = await readJson(req);
    const model = typeof body.model === "string" ? body.model.trim().slice(0, 120) : undefined;
    if (model !== undefined && model !== "" && !MODEL_ID_PATTERN.test(model))
      throw new WorkspaceError("invalid", "A model is a model id, or empty for none.");
    const stored = ctx.vault.describe(orgId, provider);
    // Where the endpoint is and what it is called: a custom provider's alone.
    let baseUrl: string | undefined;
    let name: string | undefined;
    if (provider === "custom") {
      if (body.baseUrl !== undefined) baseUrl = await ctx.assertEndpoint(body.baseUrl);
      else if (body.key !== undefined) baseUrl = await ctx.assertEndpoint(stored.baseUrl);
      if (typeof body.name === "string")
        name = body.name.replace(/\s+/g, " ").trim().slice(0, 40) || undefined;
    } else if (body.baseUrl !== undefined || body.name !== undefined)
      throw new WorkspaceError("invalid", `${label()} has its own address and name.`);
    const endpoint: KeyedEndpoint = {
      ...ctx.models.endpoint(orgId, provider),
      ...(baseUrl ? { baseUrl } : {}),
      ...(name ? { label: name } : {}),
    };

    if (body.key === undefined) {
      if (model === undefined && baseUrl === undefined && name === undefined)
        throw new WorkspaceError("invalid", "A key, a model or an address is required.");
      const key = ctx.vault.key(orgId, provider);
      if (!key) throw new WorkspaceError("not_found", "Connect a key before changing this.");
      const moved = baseUrl !== undefined && baseUrl !== stored.baseUrl;
      if (!ctx.offline() && (model || moved)) {
        const checked = await ctx.check(endpoint, key, (model ?? stored.model) || undefined);
        if (!checked.ok)
          return json(checked.reason === "unreachable" ? 502 : 400, checkedBody(checked));
      }
      await fresh();
      needAdmin("connect a key");
      if (ctx.vault.key(orgId, provider) !== key)
        throw new WorkspaceError("conflict", "The key changed meanwhile. Try again.");
      if (provider === "custom") ctx.vault.setEndpoint(orgId, { baseUrl, name });
      if (model !== undefined) ctx.vault.setModel(orgId, model, provider);
      return view();
    }
    const key = cleanKeyFor(provider, body.key);
    if (!key)
      throw new WorkspaceError(
        "invalid",
        "That does not look like a key: paste it whole, on one line.",
      );
    if (!ctx.offline()) {
      const checked = await ctx.check(endpoint, key, model || undefined);
      if (!checked.ok)
        return json(checked.reason === "unreachable" ? 502 : 400, checkedBody(checked));
    }
    // The check waited on the provider: the key is added to the keys as they are now, so a key
    // another workspace connected meanwhile stays, and by a person who is still an admin.
    await fresh();
    needAdmin("connect a key");
    ctx.vault.set(
      orgId,
      key,
      { userId, ...(model !== undefined ? { model } : {}), baseUrl, name },
      provider,
    );
    ctx.audit?.(orgId, userId, "key connected", `A ${provider} key was connected`);
    ctx.onKey?.(orgId);
    ctx.log?.(`keys: ${userId} connected a ${provider} key for ${orgId}`);
    return view();
  };
  void work().catch((err: unknown) => fail(json, err));
  return true;
}
