/**
 * The model factory: which `Model` does a piece of work run on.
 *
 * Bring your own keys (keys.ts): a workspace connects a key for one provider or several
 * (Anthropic, OpenAI, Google Gemini, and `custom`, any OpenAI-compatible endpoint it names),
 * and all of its work runs on those keys. One connected provider is the workspace's default.
 * A session's agent runs on the default provider's default model unless its owner's profile
 * names a connected provider or a model id of its own. A member model in a council
 * (docs/19_council.md, "Member models") runs on the provider and model id its profile names,
 * so one council can seat members on different providers; a profile that names neither runs
 * on the workspace default. The demo stand-in is retired for a workspace with a key: a profile
 * still marked `scripted` runs on the workspace default too.
 *
 * A profile that names a provider the workspace has not connected (or one with no model to
 * run) falls back the way a workspace without a key does, said once in the log. A workspace
 * without a key runs on what the server itself offers: the server's own model for session
 * agents (the scripted stand-in, or Claude when the person running the server started it with
 * their own key), and for a `claude` member profile the environment's key when the server
 * allows it (`claude`), else the scripted stand-in, said once in the log.
 * HENOSIS_OFFLINE blocks every provider call, every workspace key included.
 *
 * Models are shared between profiles that name the same provider, key and model, since a
 * `Model` holds no per-member state: the persona rides on every request.
 */
import { type AgentProfile, type AgentProvider, MODEL_ID_PATTERN } from "@henosis/fleet";
import type { Usage } from "@henosis/protocol";
import {
  ClaudeModel,
  claudeAvailable,
  claudeKeyRefused,
  claudeModelFor,
  DEFAULT_CLAUDE_MODEL,
  GEMINI_OPENAI_BASE_URL,
  type Model,
  type ModelRequest,
  type ModelResponse,
  OPENAI_BASE_URL,
  OpenAICompatModel,
  offlineFromEnv,
  openaiCompatKeyRefused,
  ScriptedModel,
  type ToolRegistry,
  type ToolSpec,
} from "@henosis/runner";
import { KEY_PROVIDERS, type KeyProvider, type KeyVault } from "./keys.js";
import { providerOfCall } from "./usageApi.js";

export { offlineFromEnv };

/** A provider's name as people read it. A `custom` endpoint is called what its workspace named it. */
export const PROVIDER_LABEL: Record<KeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google Gemini",
  custom: "Custom endpoint",
};

/** Where the providers with a fixed address are called. */
export const PROVIDER_BASE_URL: Record<"openai" | "google", string> = {
  openai: OPENAI_BASE_URL,
  google: GEMINI_OPENAI_BASE_URL,
};

/** The workspace key a profile's provider runs on; null for the stand-in, which names none. */
export function keyProviderOf(provider: AgentProvider): KeyProvider | null {
  if (provider === "scripted") return null;
  return provider === "claude" ? "anthropic" : provider;
}

/** What a profile writes to name a connected provider. */
export function agentProviderOf(provider: KeyProvider): AgentProvider {
  return provider === "anthropic" ? "claude" : provider;
}

/** Where a workspace's key is used: the provider, its address, and its name in sentences. */
export interface KeyedEndpoint {
  provider: KeyProvider;
  /** The API root for every provider but Anthropic, whose SDK knows its own. */
  baseUrl: string | null;
  label: string;
}

/** What a model call is for and whose it is, so its tokens count against the right limits. */
export interface ModelUse {
  purpose: "session" | "council" | "desk" | "skill-draft" | "guard";
  /** The person the work is attributed to (a session's owner, the asker); null for the workspace alone. */
  who: string | null;
  projectId?: string | null | undefined;
  sessionId?: string | null | undefined;
}

/**
 * The workspace's spend limits (governance.ts), at the one place every model call of a
 * workspace passes. `before` throws to refuse a call; the turn then ends with its sentence.
 */
export interface ModelMeter {
  before(orgId: string, use: ModelUse, provider: string): void;
  after(
    orgId: string,
    use: ModelUse,
    provider: string,
    model: string,
    usage: Usage | undefined,
  ): void;
}

const WORKSPACE_USE: ModelUse = { purpose: "session", who: null };

/**
 * A model that is not a workspace's own (a server's stand-in handed to a council) held to the
 * same limits: asked before the call, told after.
 */
export function meteredModel(
  model: Model,
  orgId: string,
  meter: ModelMeter | null,
  use: () => ModelUse,
): Model {
  if (!meter) return model;
  return {
    get name() {
      return model.name;
    },
    get provider() {
      return model.provider;
    },
    get runsCode() {
      return model.runsCode;
    },
    async complete(req: ModelRequest): Promise<ModelResponse> {
      const u = use();
      const via = providerOfCall(model.provider, model.name);
      meter.before(orgId, u, via);
      const res = await model.complete(req);
      meter.after(orgId, u, via, model.name, res.usage);
      return res;
    },
  };
}

export interface ModelFactoryOptions {
  /** Spend limits: asked before every model call of a workspace, told after. */
  meter?: ModelMeter | undefined;
  /**
   * Whether the server's own environment key may be called for a `claude` profile;
   * `claudeAvailable()` (the key and HENOSIS_OFFLINE) by default. A hosted server passes
   * `() => false`: there, only a workspace's own key ever reaches the provider.
   */
  claude?: (() => boolean) | undefined;
  /** How a Claude model on the server's own key is built for a model id (tests inject a stub). */
  buildClaude?: ((modelId: string) => Model) | undefined;
  /**
   * How a model on a workspace's key is built (tests inject a stub). `endpoint` says which
   * provider the key is for; a builder that ignores it builds for Anthropic, as before.
   */
  buildKeyed?: ((apiKey: string, modelId: string, endpoint: KeyedEndpoint) => Model) | undefined;
  /** The workspaces' keys; without a vault no workspace has one. */
  vault?: KeyVault | undefined;
  /** The server's own model: what a session agent runs on in a workspace without a key. */
  fallback?: Model | undefined;
  /** Whether every provider call is blocked; HENOSIS_OFFLINE by default. */
  offline?: (() => boolean) | undefined;
  /** Whether an error is the provider turning the key itself down (tests inject). */
  refused?: ((err: unknown) => boolean) | undefined;
  /** Read the shared documents again before the vault is written; absent on a store one process owns. */
  fresh?: (() => Promise<void>) | undefined;
  /** Other addresses for the providers with a fixed one (tests point them at a stub). */
  baseUrls?: Partial<Record<"openai" | "google", string>> | undefined;
  /**
   * How a workspace's own endpoint is called: the server passes a `fetch` that holds every
   * address to its policy (endpoints.ts). Global `fetch` when absent.
   */
  customFetch?: typeof fetch | undefined;
  log?: ((line: string) => void) | undefined;
}

/** How many built models the factory keeps; the least recently built go first. */
const MAX_CACHED_MODELS = 64;
/** How many "said once" notes the factory remembers before it starts over. */
const MAX_WARNED = 2000;

/** What a workspace's work runs on: its own key, the server's own model, or the demo stand-in. */
export type ModelSource = "workspace" | "server" | "demo";

/** What the person sees when the provider turned the workspace's key down mid-turn. */
export const KEY_REFUSED_MESSAGE =
  "The workspace's model key was refused by the provider. An admin can replace it in Settings, Workspace.";

/** The provider's model id a profile runs on: its own, else the provider's default. */
export function modelNameOf(p: Pick<AgentProfile, "provider" | "model">): string {
  if (p.provider === "claude") return p.model || DEFAULT_CLAUDE_MODEL;
  if (p.provider === "scripted") return SCRIPTED_MODEL_NAME;
  // Any other provider's default is the one its workspace picked; the profile holds only its own.
  return p.model;
}

export const SCRIPTED_MODEL_NAME = new ScriptedModel().name;

/** The tool specs a profile may call: the ones it names, every one when it names none. */
export function toolSpecsFor(p: Pick<AgentProfile, "tools">, tools: ToolRegistry): ToolSpec[] {
  const specs = tools.specs();
  if (p.tools.length === 0) return specs;
  return specs.filter((s) => p.tools.includes(s.name));
}

export type ProfileRef = Pick<AgentProfile, "id" | "provider" | "model">;

/** The model picked for a piece of work, and the workspace key it runs on (null: none of them). */
export interface Picked {
  model: Model;
  provider: KeyProvider | null;
}

/** What a piece of work runs on, in words for the people who read it. */
export interface RunsOn {
  /** A connected provider; `server` for the server owner's model; `demo` for the stand-in. */
  provider: KeyProvider | "server" | "demo";
  label: string;
  model: string;
}

export class ModelFactory {
  private readonly cache = new Map<string, Model>();
  private readonly warned = new Set<string>();
  private readonly isClaude: () => boolean;
  private readonly buildClaude: (modelId: string) => Model;
  private readonly buildKeyed: (apiKey: string, modelId: string, endpoint: KeyedEndpoint) => Model;
  private readonly offline: () => boolean;
  /** Whether an error is the provider turning a key down. */
  readonly refused: (err: unknown) => boolean;
  private readonly log: (line: string) => void;
  private readonly vault: KeyVault | null;
  private readonly fallback: Model | null;
  private readonly fresh: (() => Promise<void>) | null;
  private readonly baseUrls: Partial<Record<"openai" | "google", string>>;
  /** The workspace's spend limits; null on a factory nobody gave one. */
  readonly meter: ModelMeter | null;

  constructor(opts: ModelFactoryOptions = {}) {
    this.fresh = opts.fresh ?? null;
    this.meter = opts.meter ?? null;
    this.isClaude = opts.claude ?? claudeAvailable;
    this.buildClaude = opts.buildClaude ?? ((id) => new ClaudeModel(id));
    const customFetch = opts.customFetch;
    this.buildKeyed =
      opts.buildKeyed ??
      ((key, id, endpoint) => {
        if (endpoint.provider === "anthropic") return claudeModelFor(key, id);
        // A key is only ever sent to its own provider: without an address there is no call.
        if (!endpoint.baseUrl) throw new Error(`${endpoint.label} has no address to call.`);
        return new OpenAICompatModel({
          baseUrl: endpoint.baseUrl,
          apiKey: key,
          model: id,
          provider: endpoint.provider,
          label: endpoint.label,
          ...(endpoint.provider === "custom" && customFetch ? { fetch: customFetch } : {}),
        });
      });
    this.offline = opts.offline ?? offlineFromEnv;
    this.refused = opts.refused ?? ((err) => claudeKeyRefused(err) || openaiCompatKeyRefused(err));
    this.log = opts.log ?? (() => {});
    this.vault = opts.vault ?? null;
    this.fallback = opts.fallback ?? null;
    this.baseUrls = opts.baseUrls ?? {};
  }

  /**
   * Whether a `claude` profile runs on Claude: in a workspace, on its own key or the server's;
   * with no workspace named, on the server's own key only.
   */
  claudeAvailable(orgId?: string | null): boolean {
    if (orgId && this.keyOf(orgId, "anthropic")) return true;
    return this.isClaude();
  }

  /** What a workspace's work runs on right now. */
  source(orgId: string): ModelSource {
    if (this.pick(orgId, null, true).provider) return "workspace";
    if (this.fallback && !(this.fallback instanceof ScriptedModel)) return "server";
    return "demo";
  }

  /** The model id a workspace's session agents run on right now. */
  sessionModelName(orgId: string): string {
    return this.resolve(orgId, null).name;
  }

  /**
   * The model a workspace's session agents run on. It is looked up on every call, so a key
   * connected, replaced or removed in Settings applies to the next turn of a running session.
   * `owner` answers the profile of the session's owner at that moment: a profile that names a
   * connected provider or a model id runs the session on it, anything else on the workspace
   * default.
   */
  sessionModel(
    orgId: string,
    owner?: (() => ProfileRef | null) | undefined,
    use?: (() => ModelUse) | undefined,
  ): Model {
    return new WorkspaceModel(this, orgId, owner ?? null, true, use ?? null);
  }

  /** The model that speaks for a profile: in a workspace when one is named, else on the server's own. */
  modelFor(p: ProfileRef, orgId?: string | null, use?: (() => ModelUse) | undefined): Model {
    if (orgId) return new WorkspaceModel(this, orgId, () => p, false, use ?? null);
    return this.resolve(null, p);
  }

  /** The `Model` behind a workspace's or a profile's work at this moment. */
  resolve(orgId: string | null, p: ProfileRef | null): Model {
    return this.pick(orgId, p, false).model;
  }

  /** The address and name of a workspace's provider, as its key is used. */
  endpoint(orgId: string, provider: KeyProvider): KeyedEndpoint {
    const status = this.vault?.describe(orgId, provider);
    if (provider === "custom")
      return {
        provider,
        baseUrl: status?.baseUrl ?? null,
        label: status?.name || PROVIDER_LABEL.custom,
      };
    return {
      provider,
      baseUrl:
        provider === "anthropic" ? null : (this.baseUrls[provider] ?? PROVIDER_BASE_URL[provider]),
      label: PROVIDER_LABEL[provider],
    };
  }

  /** The providers a workspace's work can run on right now: connected, opened, and not offline. */
  usable(orgId: string): KeyProvider[] {
    if (!this.vault || this.offline()) return [];
    return KEY_PROVIDERS.filter((p) => this.keyOf(orgId, p) !== null);
  }

  /**
   * The model for a piece of work and the workspace key it runs on. `session` is a session's
   * agent: without a usable workspace key it runs on the server's own model whatever its
   * owner's profile says, as it always has.
   */
  pick(orgId: string | null, p: ProfileRef | null, session: boolean): Picked {
    const vault = this.vault;
    const usable = orgId ? this.usable(orgId) : [];
    if (orgId && vault && usable.length > 0) {
      const wanted = p ? keyProviderOf(p.provider) : null;
      const chosen = vault.defaultProvider(orgId);
      const standard = chosen && usable.includes(chosen) ? chosen : (usable[0] as KeyProvider);
      // A profile's own model id is used when it is one (a stored profile may hold anything);
      // otherwise the provider's default, which the workspace's admin chose.
      let ownId = p?.model && MODEL_ID_PATTERN.test(p.model) ? p.model : "";
      let provider: KeyProvider | null = standard;
      if (wanted !== null && !usable.includes(wanted)) {
        // A member model that names a provider the workspace has not connected runs as it
        // would in a workspace without a key. A session is the workspace's own work: it runs
        // on the workspace default, and the model id meant for the other provider is not sent.
        provider = session ? standard : null;
        ownId = "";
        if (p)
          this.once(
            `unconnected:${orgId}:${p.id}:${wanted}`,
            session
              ? `models: ${p.id} asks for ${PROVIDER_LABEL[wanted]}, which workspace ${orgId} has not connected; its sessions run on the workspace default`
              : `models: ${p.id} asks for ${PROVIDER_LABEL[wanted]}, which workspace ${orgId} has not connected; it runs as if the workspace had no key`,
          );
      } else if (wanted !== null) provider = wanted;
      if (provider) {
        const id =
          ownId ||
          vault.describe(orgId, provider).model ||
          (provider === "anthropic" ? DEFAULT_CLAUDE_MODEL : "");
        const key = this.keyOf(orgId, provider);
        const endpoint = this.endpoint(orgId, provider);
        if (id && key && (provider === "anthropic" || endpoint.baseUrl)) {
          const version = `key:${orgId}:${vault.version(orgId)}:`;
          // What was built with an earlier key of this workspace is of no use any more.
          for (const k of this.cache.keys())
            if (k.startsWith(`key:${orgId}:`) && !k.startsWith(version)) this.cache.delete(k);
          return {
            model: this.cached(`${version}${provider}:${id}`, () =>
              this.buildKeyed(key, id, endpoint),
            ),
            provider,
          };
        }
        this.once(
          `nomodel:${orgId}:${provider}`,
          `models: workspace ${orgId} connected ${PROVIDER_LABEL[provider]} without a default model; what asks for it runs as if the workspace had no key until an admin picks one`,
        );
      }
    }
    const own = (): Picked => ({
      model: this.fallback ?? this.cached("scripted", () => new ScriptedModel()),
      provider: null,
    });
    if (!p || session) return own();
    if (p.provider === "claude") {
      if (this.isClaude())
        return {
          model: this.cached(`claude:${modelNameOf(p)}`, () => this.buildClaude(modelNameOf(p))),
          provider: null,
        };
      this.once(
        `noclaude:${p.id}`,
        `models: ${p.id} asks for Claude but no key is set or HENOSIS_OFFLINE=1; the scripted model stands in`,
      );
    }
    return own();
  }

  /** What a workspace's session agents, or one of its profiles, run on, for the people who read it. */
  runsOn(orgId: string, p: ProfileRef | null, session = false): RunsOn {
    const picked = this.pick(orgId, p, session);
    if (picked.provider)
      return {
        provider: picked.provider,
        label: this.endpoint(orgId, picked.provider).label,
        model: picked.model.name,
      };
    if (picked.model instanceof ScriptedModel || picked.model.name.startsWith("scripted"))
      return { provider: "demo", label: "Demo model", model: picked.model.name };
    return { provider: "server", label: "Server's model", model: picked.model.name };
  }

  /** The provider said what it thinks of a workspace's key; keep it for Settings to show. */
  noteKey(orgId: string, status: "ok" | "refused", provider: KeyProvider = "anthropic"): void {
    const vault = this.vault;
    const before = vault?.describe(orgId, provider);
    if (!vault || !before?.connected || before.status === status) return;
    const record = (): void => {
      const now = vault.describe(orgId, provider);
      // Only if the key the verdict is about is still the workspace's key.
      if (!now.connected || now.status === status || now.addedAt !== before.addedAt) return;
      vault.mark(orgId, status, undefined, provider);
      if (status === "refused")
        this.log(`models: ${PROVIDER_LABEL[provider]} refused the key of workspace ${orgId}`);
    };
    if (!this.fresh) {
      record();
      return;
    }
    // A store other processes write: the verdict goes on the keys as the store holds them
    // now, so a key another workspace connected since this process last read is not undone.
    void this.fresh()
      .then(record)
      .catch((err: unknown) => {
        this.log(
          `models: key status not recorded: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /** Whether a workspace's work runs on a key of its own. */
  keyed(orgId: string): boolean {
    return this.usable(orgId).length > 0;
  }

  private keyOf(orgId: string, provider: KeyProvider): string | null {
    if (!this.vault || this.offline()) return null;
    return this.vault.key(orgId, provider);
  }

  private once(key: string, line: string): void {
    if (this.warned.has(key)) return;
    if (this.warned.size >= MAX_WARNED) this.warned.clear();
    this.warned.add(key);
    this.log(line);
  }

  private cached(key: string, build: () => Model): Model {
    let m = this.cache.get(key);
    if (!m) {
      m = build();
      // A model holds no state of its own, so one that is dropped is simply built again.
      while (this.cache.size >= MAX_CACHED_MODELS) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      this.cache.set(key, m);
    }
    return m;
  }
}

/**
 * A workspace's model as the hosts hold it: one object for the life of a project or a council,
 * resolved on every call to whatever the workspace runs on at that moment. When the provider
 * turns the workspace's key down, the vault remembers it (for that provider) and the turn ends
 * with a sentence the team can act on rather than the provider's error.
 */
class WorkspaceModel implements Model {
  constructor(
    private readonly factory: ModelFactory,
    private readonly orgId: string,
    private readonly profile: (() => ProfileRef | null) | null,
    private readonly session: boolean,
    /** What the calls are for and whose they are; the workspace alone when nobody said. */
    private readonly use: (() => ModelUse) | null = null,
  ) {}

  private pick(): Picked {
    return this.factory.pick(this.orgId, this.profile?.() ?? null, this.session);
  }

  get name(): string {
    return this.pick().model.name;
  }

  /** Whose API answers right now: the workspace key in use, else what the model itself says. */
  get provider(): string | undefined {
    const picked = this.pick();
    return picked.provider ?? picked.model.provider;
  }

  /** Whether the model in use right now can run code in its provider's own sandbox. */
  get runsCode(): boolean {
    return this.pick().model.runsCode === true;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const { model, provider } = this.pick();
    const meter = this.factory.meter;
    const use = this.use?.() ?? WORKSPACE_USE;
    const via = providerOfCall(provider ?? model.provider, model.name);
    // Over a limit the call is not made: the error's sentence ends the turn (governance.ts).
    meter?.before(this.orgId, use, via);
    try {
      const res = await model.complete(req);
      if (provider) this.factory.noteKey(this.orgId, "ok", provider);
      meter?.after(this.orgId, use, via, model.name, res.usage);
      return res;
    } catch (err) {
      if (provider && this.factory.refused(err)) {
        this.factory.noteKey(this.orgId, "refused", provider);
        throw new Error(KEY_REFUSED_MESSAGE);
      }
      throw err;
    }
  }
}
