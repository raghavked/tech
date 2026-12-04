/**
 * The key vault: each workspace (an org) connects its own model provider keys, one per
 * provider, and the server calls each provider with that key for that workspace's sessions
 * and councils. Nobody else's key is ever used for a workspace's work, and no key ever leaves
 * the server again: the API answers with the last four characters, who connected it and when.
 * Beside each key the vault keeps the provider's default model, and for the `custom` provider
 * (any OpenAI-compatible endpoint) its base URL and the name the workspace gave it. One of the
 * connected providers is the workspace's default: what its agents run on unless a profile
 * names another.
 *
 * At rest a key is sealed with AES-256-GCM under a key derived (HKDF-SHA256) from the server's
 * secret and the workspace id, so one workspace's ciphertext does not open under another's
 * derived key, and the workspace id and provider are bound in as associated data. The sealed
 * keys are the `keys` document of the store. Without a secret the vault is not configured: it
 * stores nothing and says so.
 *
 * The secret (`keysSecretsFrom`) comes from one of three places, or for a folder store on one
 * machine from a random one kept beside it (`keys.secret`, mode 600):
 *
 * - `HENOSIS_KEYS_SECRET`: the secret itself, in the environment.
 * - `HENOSIS_KEYS_SECRET_FILE`: a file that holds it (a mounted secret).
 * - `HENOSIS_KEYS_SECRET_COMMAND`: a command that prints it (a key-management or secrets
 *   manager's own tool). It is run without a shell, with a timeout, and what it prints is
 *   never logged. A server whose file or command fails does not start.
 *
 * The same three with `_PREVIOUS` name the secret that was in use before. While one is set,
 * what was sealed under it still opens, and `henosis keys rotate` seals each of those again
 * under the current secret (`Sealer`, `KeyVault.rotate`, connectors.ts `rotate`). The data
 * key lives in this process's memory from start to stop: this is not a call to a
 * key-management service per request.
 */
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { LiveStore } from "./store/index.js";

export const KEYS_DOC = "keys";

/**
 * The providers a workspace can connect, in the order they are listed and tried as the
 * default: Anthropic, OpenAI, Google Gemini, and `custom`, an OpenAI-compatible endpoint the
 * workspace names itself.
 */
export const KeyProvider = z.enum(["anthropic", "openai", "google", "custom"]);
export type KeyProvider = z.infer<typeof KeyProvider>;
export const KEY_PROVIDERS: readonly KeyProvider[] = KeyProvider.options;

const SealedKey = z.object({
  v: z.literal(1),
  iv: z.string(),
  tag: z.string(),
  data: z.string(),
  /** Which secret sealed it (`Sealer.kidOf`); absent on a key sealed before secrets had ids. */
  kid: z.string().optional(),
  last4: z.string(),
  addedBy: z.string(),
  addedAt: z.string(),
  /** The model the workspace's agents run on by default; empty for the provider's default. */
  model: z.string().default(""),
  /** `refused` once the provider turned the key down; set back by a successful check. */
  status: z.enum(["ok", "refused"]).default("ok"),
  checkedAt: z.string().nullable().default(null),
  /** `custom` only: the endpoint's base URL, and what the workspace calls it. */
  baseUrl: z.string().optional(),
  name: z.string().optional(),
});
type SealedKey = z.infer<typeof SealedKey>;

const KeysFile = z.object({
  orgs: z.record(z.string(), z.record(z.string(), SealedKey)).default({}),
  /** The default provider a workspace's admin chose, by workspace; absent until one is chosen. */
  defaults: z.record(z.string(), KeyProvider).optional(),
});
type KeysFile = z.infer<typeof KeysFile>;

/** What the API says of a workspace's key: never the key. */
export interface KeyStatus {
  provider: KeyProvider;
  connected: boolean;
  last4: string | null;
  addedBy: string | null;
  addedAt: string | null;
  model: string;
  /**
   * `refused`: the provider turned the key down. `unreadable`: the key is kept but this
   * server cannot open it (its secret changed), so it has to be connected again.
   */
  status: "ok" | "refused" | "unreadable" | "none";
  checkedAt: string | null;
  /** `custom` only: where the endpoint is and what the workspace calls it. */
  baseUrl?: string;
  name?: string;
}

/** A key as a person types it: trimmed, one line, long enough to be one. */
export function cleanKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  if (key.length < 20 || key.length > 400 || /\s/.test(key)) return null;
  return key;
}

/**
 * A key for a provider. A workspace's own endpoint may take any token (a local model server
 * often takes whatever it is given), so there one line of any length is a key.
 */
export function cleanKeyFor(provider: KeyProvider, raw: unknown): string | null {
  if (provider !== "custom") return cleanKey(raw);
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  if (key.length < 1 || key.length > 400 || /\s/.test(key)) return null;
  return key;
}

/** Where the server's sealing secret came from; `local` is the file a folder store keeps beside itself. */
export type KeysSecretSource = "env" | "file" | "command" | "local" | "none";

/** The secret things are sealed under now, and the one before it while a rotation is under way. */
export interface KeysSecrets {
  current: string | null;
  previous: string | null;
  source: KeysSecretSource;
}

/** How long a command that prints the secret may take, unless `HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT` (seconds) says. */
export const KEYS_COMMAND_TIMEOUT_MS = 10_000;
/** The shortest secret the server seals with. */
export const KEYS_SECRET_MIN = 16;

/**
 * A command line as its words, with no shell: spaces separate, single and double quotes keep
 * a word together, a backslash keeps the next character. Nothing is expanded: no variables,
 * no globs, no pipes. A line that is a JSON array of strings is taken as the words themselves.
 */
export function splitCommand(line: string): string[] {
  const text = line.trim();
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("the command looks like a JSON array and does not parse as one");
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((w) => typeof w !== "string"))
      throw new Error("a command given as JSON is an array of strings, the program first");
    return parsed as string[];
  }
  const words: string[] = [];
  let word = "";
  let open = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      open = true;
    } else if (ch === "\\" && i + 1 < text.length) {
      word += text[++i];
      open = true;
    } else if (/\s/.test(ch)) {
      if (open || word) words.push(word);
      word = "";
      open = false;
    } else word += ch;
  }
  if (quote) throw new Error("the command has a quote that is not closed");
  if (open || word) words.push(word);
  if (words.length === 0) throw new Error("the command is empty");
  return words;
}

/** Run the words of a command and answer what it printed. The default for `keysSecretsFrom`. */
export function runSecretCommand(words: string[], timeoutMs: number): string {
  return execFileSync(words[0] as string, words.slice(1), {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Why a command failed, without anything it printed: its exit, its signal, or that it was not found. */
function commandFailure(err: unknown, timeoutMs: number): string {
  const e = err as { code?: unknown; status?: unknown; signal?: unknown; message?: unknown };
  if (e.code === "ENOENT") return "the program was not found";
  if (e.code === "EACCES") return "the program may not be run";
  if (e.code === "ETIMEDOUT" || e.signal === "SIGTERM")
    return `it did not finish in ${Math.round(timeoutMs / 1000)} seconds`;
  if (typeof e.status === "number") return `it ended with status ${e.status}`;
  if (typeof e.signal === "string") return `it was ended by ${e.signal}`;
  if (typeof e.code === "string") return `it failed (${e.code})`;
  return "it failed";
}

/**
 * One secret from the environment: `<name>`, `<name>_FILE` or `<name>_COMMAND`, at most one of
 * them. Null when none is set. A file that cannot be read, a command that fails and a secret
 * that is too short each throw a sentence that names the variable and never the secret.
 */
function readSecret(
  env: Record<string, string | undefined>,
  name: string,
  run: (words: string[], timeoutMs: number) => string,
): { value: string; source: "env" | "file" | "command" } | null {
  const given = env[name]?.trim();
  const file = env[`${name}_FILE`]?.trim();
  const command = env[`${name}_COMMAND`]?.trim();
  const set = [given && name, file && `${name}_FILE`, command && `${name}_COMMAND`].filter(
    (v): v is string => Boolean(v),
  );
  if (set.length === 0) return null;
  if (set.length > 1)
    throw new Error(
      `${set.join(" and ")} are both set. Set one: the secret itself, a file that holds it, or a command that prints it.`,
    );
  const long = (value: string, from: string): string => {
    if (value.length < KEYS_SECRET_MIN)
      throw new Error(
        `${from} gave a secret of ${value.length} characters. It must be at least ${KEYS_SECRET_MIN}.`,
      );
    return value;
  };
  if (given) return { value: long(given, name), source: "env" };
  if (file) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      throw new Error(
        `${name}_FILE names ${file}, which could not be read (${typeof code === "string" ? code : "error"}). The server does not start without the secret that opens the keys it holds.`,
      );
    }
    return { value: long(text.trim(), `${name}_FILE (${file})`), source: "file" };
  }
  const timeoutRaw = env.HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT?.trim();
  const seconds = timeoutRaw ? Number(timeoutRaw) : Number.NaN;
  const timeoutMs =
    Number.isFinite(seconds) && seconds >= 1 && seconds <= 300
      ? Math.round(seconds * 1000)
      : KEYS_COMMAND_TIMEOUT_MS;
  let words: string[];
  try {
    words = splitCommand(command as string);
  } catch (err) {
    throw new Error(
      `${name}_COMMAND is not a command this server can run: ${err instanceof Error ? err.message : String(err)}.`,
    );
  }
  let printed: string;
  try {
    printed = run(words, timeoutMs);
  } catch (err) {
    // Only the program's name and how it ended: its arguments and its output may hold secrets.
    throw new Error(
      `${name}_COMMAND (${words[0]}) did not give the secret: ${commandFailure(err, timeoutMs)}. The server does not start without the secret that opens the keys it holds.`,
    );
  }
  return { value: long(printed.trim(), `${name}_COMMAND (${words[0]})`), source: "command" };
}

/**
 * The server's sealing secrets. The current one from `HENOSIS_KEYS_SECRET`,
 * `HENOSIS_KEYS_SECRET_FILE` or `HENOSIS_KEYS_SECRET_COMMAND`; else, when `localDir` is given
 * (a folder store on this machine), a random secret kept in `<localDir>/keys.secret`, created
 * on first use. With none of these the vault refuses to store keys. The previous one from the
 * same three names with `_PREVIOUS` (`HENOSIS_KEYS_SECRET_PREVIOUS`, `..._PREVIOUS_FILE`,
 * `..._PREVIOUS_COMMAND`); the same secret twice is no previous secret.
 */
export function keysSecretsFrom(
  env: Record<string, string | undefined>,
  localDir?: string | null,
  run: (words: string[], timeoutMs: number) => string = runSecretCommand,
): KeysSecrets {
  const given = readSecret(env, "HENOSIS_KEYS_SECRET", run);
  const before = readSecret(env, "HENOSIS_KEYS_SECRET_PREVIOUS", run);
  let current = given?.value ?? null;
  let source: KeysSecretSource = given?.source ?? "none";
  if (!current && localDir) {
    current = localSecret(localDir);
    source = "local";
  }
  if (before && !current)
    throw new Error(
      "HENOSIS_KEYS_SECRET_PREVIOUS is set and there is no current secret. Set HENOSIS_KEYS_SECRET (or its _FILE or _COMMAND) to the new one.",
    );
  const previous = before && before.value !== current ? before.value : null;
  return { current, previous, source };
}

/** A folder store's own secret: `<localDir>/keys.secret`, made on first use. */
function localSecret(localDir: string): string {
  const file = join(localDir, "keys.secret");
  if (existsSync(file)) {
    const kept = readFileSync(file, "utf8").trim();
    if (kept.length >= KEYS_SECRET_MIN) return kept;
  }
  const made = randomBytes(32).toString("hex");
  // The folder of a store that was never opened does not exist yet.
  mkdirSync(localDir, { recursive: true });
  writeFileSync(file, `${made}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return made;
}

/**
 * The server's vault secret: `HENOSIS_KEYS_SECRET` (or its `_FILE` or `_COMMAND`) when set;
 * else, when `localDir` is given (a folder store on this machine), a random secret kept in
 * `<localDir>/keys.secret`, created on first use. Null when neither applies, and the vault
 * then refuses to store keys.
 */
export function keysSecretFrom(
  env: Record<string, string | undefined>,
  localDir?: string | null,
): string | null {
  return keysSecretsFrom(env, localDir).current;
}

/** Something sealed: AES-256-GCM, with the id of the secret that sealed it. */
export interface Sealed {
  v: 1;
  iv: string;
  tag: string;
  data: string;
  kid?: string | undefined;
}

/** Which secret a sealed thing opens under here. */
export type SealedUnder = "current" | "previous" | "unreadable";

/** How many sealed things open under which secret. */
export interface SealCounts {
  current: number;
  previous: number;
  unreadable: number;
}

export const noSealCounts = (): SealCounts => ({ current: 0, previous: 0, unreadable: 0 });

/**
 * Seals and opens under the server's secrets. A thing is sealed under the current secret, and
 * opens under the current or, while one is given, the previous. `info` picks the derived key
 * (one per workspace and kind, so one workspace's ciphertext does not open under another's)
 * and `aad` binds what the thing is.
 */
export class Sealer {
  private readonly derived = new Map<string, Buffer>();
  private readonly kids: { current: string | null; previous: string | null };

  constructor(
    private readonly current: string | null,
    private readonly previous: string | null = null,
  ) {
    this.kids = {
      current: current ? Sealer.kidOf(current) : null,
      previous: previous ? Sealer.kidOf(previous) : null,
    };
  }

  /** A short id of a secret, to tell which secret sealed a thing without trying each. */
  static kidOf(secret: string): string {
    return createHmac("sha256", secret).update("henosis.keys.kid.v1").digest("hex").slice(0, 8);
  }

  /** Whether anything can be sealed here at all. */
  get configured(): boolean {
    return this.current !== null;
  }

  /** Whether a previous secret is accepted for opening. */
  get acceptsPrevious(): boolean {
    return this.previous !== null;
  }

  private key(which: "current" | "previous", info: string): Buffer | null {
    const secret = which === "current" ? this.current : this.previous;
    if (!secret) return null;
    const id = `${which}\n${info}`;
    let key = this.derived.get(id);
    if (!key) {
      key = Buffer.from(hkdfSync("sha256", secret, "henosis.keys.v1", info, 32));
      this.derived.set(id, key);
    }
    return key;
  }

  seal(info: string, aad: string, value: string): Sealed {
    const key = this.key("current", info);
    if (!key) throw new Error("key storage is not configured on this server");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      v: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
      kid: this.kids.current as string,
    };
  }

  /** The sealed value and the secret it opened under; null when neither secret opens it. */
  open(
    info: string,
    aad: string,
    sealed: Sealed,
  ): { value: string; under: "current" | "previous" } | null {
    // The secret its id names is tried first; a thing sealed before ids is tried under both.
    const order: ("current" | "previous")[] =
      sealed.kid && sealed.kid === this.kids.previous
        ? ["previous", "current"]
        : ["current", "previous"];
    for (const which of order) {
      const key = this.key(which, info);
      if (!key) continue;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
        decipher.setAAD(Buffer.from(aad, "utf8"));
        decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
        const value = Buffer.concat([
          decipher.update(Buffer.from(sealed.data, "base64")),
          decipher.final(),
        ]).toString("utf8");
        return { value, under: which };
      } catch {
        // Sealed under another secret: the next one is tried.
      }
    }
    return null;
  }

  /** Which secret a sealed thing opens under. */
  under(info: string, aad: string, sealed: Sealed): SealedUnder {
    if (sealed.kid && sealed.kid === this.kids.current) return "current";
    return this.open(info, aad, sealed)?.under ?? "unreadable";
  }
}

export class KeyVault {
  private file: KeysFile;
  /** Opened keys by `org:provider`, so a turn does not derive and decrypt every time. */
  private readonly open = new Map<string, string>();
  /** Bumped on every change to a workspace's key, so callers can drop what they built with it. */
  private readonly versions = new Map<string, number>();

  private readonly sealer: Sealer;

  constructor(
    private readonly store: LiveStore,
    private readonly secret: string | null,
    /** The secret that was in use before: what it sealed still opens (`rotate` seals it again). */
    previous: string | null = null,
  ) {
    this.sealer = new Sealer(secret, previous);
    const doc = store.readDoc(KEYS_DOC);
    this.file = doc ? KeysFile.parse(doc) : { orgs: {} };
  }

  private static info(orgId: string): string {
    return `workspace:${orgId}`;
  }

  /**
   * How many of the sealed keys (of one workspace, or of all) open under the current secret,
   * under the previous one, or under neither.
   */
  sealing(orgId?: string): SealCounts {
    const out = noSealCounts();
    for (const [org, keys] of Object.entries(this.file.orgs)) {
      if (orgId !== undefined && org !== orgId) continue;
      for (const [provider, k] of Object.entries(keys))
        out[this.sealer.under(KeyVault.info(org), `${org}:${provider}`, k)] += 1;
    }
    return out;
  }

  /**
   * Seal again, under the current secret, every key that opens only under the previous one.
   * What a key says of itself (who connected it, its model, what the provider last said) is
   * kept. Answers the count per workspace; with `dryRun` nothing is written. Running it again
   * finds nothing left to do.
   */
  rotate(dryRun = false): Map<string, SealCounts & { rotated: number }> {
    const out = new Map<string, SealCounts & { rotated: number }>();
    let changed = false;
    for (const [org, keys] of Object.entries(this.file.orgs)) {
      const counts = { ...noSealCounts(), rotated: 0 };
      for (const [provider, k] of Object.entries(keys)) {
        const aad = `${org}:${provider}`;
        const opened = this.sealer.open(KeyVault.info(org), aad, k);
        if (!opened) counts.unreadable += 1;
        else if (opened.under === "current") {
          counts.current += 1;
          // A key from before secrets had ids gets one, so the next count does not try it.
          if (!k.kid && !dryRun) {
            k.kid = Sealer.kidOf(this.secret as string);
            changed = true;
          }
        } else if (dryRun) counts.previous += 1;
        else {
          keys[provider] = { ...k, ...this.sealer.seal(KeyVault.info(org), aad, opened.value) };
          counts.rotated += 1;
          changed = true;
        }
      }
      out.set(org, counts);
    }
    if (changed) this.store.writeDoc(KEYS_DOC, this.file);
    return out;
  }

  /** Read the sealed keys again from the store (another instance may have written them). */
  reload(): void {
    const doc = this.store.readDoc(KEYS_DOC);
    const orgs = new Set([...Object.keys(this.file.orgs)]);
    this.file = doc ? KeysFile.parse(doc) : { orgs: {} };
    for (const id of Object.keys(this.file.orgs)) orgs.add(id);
    this.open.clear();
    for (const id of orgs) this.versions.set(id, this.version(id) + 1);
  }

  /** Whether keys can be stored here at all (the server has a secret to seal them with). */
  get configured(): boolean {
    return this.secret !== null;
  }

  /** Changes whenever the workspace's key or default model does. */
  version(orgId: string): number {
    return this.versions.get(orgId) ?? 0;
  }

  has(orgId: string, provider: KeyProvider = "anthropic"): boolean {
    return Boolean(this.file.orgs[orgId]?.[provider]);
  }

  describe(orgId: string, provider: KeyProvider = "anthropic"): KeyStatus {
    const k = this.file.orgs[orgId]?.[provider];
    if (!k)
      return {
        provider,
        connected: false,
        last4: null,
        addedBy: null,
        addedAt: null,
        model: "",
        status: "none",
        checkedAt: null,
      };
    return {
      provider,
      connected: true,
      last4: k.last4,
      addedBy: k.addedBy,
      addedAt: k.addedAt,
      model: k.model,
      status: this.secret !== null && this.key(orgId, provider) === null ? "unreadable" : k.status,
      checkedAt: k.checkedAt,
      ...(k.baseUrl ? { baseUrl: k.baseUrl } : {}),
      ...(k.name ? { name: k.name } : {}),
    };
  }

  /** The providers a workspace connected a key for, in the listed order. */
  connected(orgId: string): KeyProvider[] {
    const org = this.file.orgs[orgId];
    return org ? KEY_PROVIDERS.filter((p) => Boolean(org[p])) : [];
  }

  /**
   * The workspace's default provider: the one its admin chose while it is still connected (a
   * provider that joins later does not take its place), else the first connected one in the
   * listed order; null when the workspace connected none.
   */
  defaultProvider(orgId: string): KeyProvider | null {
    const connected = this.connected(orgId);
    const chosen = this.file.defaults?.[orgId];
    if (chosen && connected.includes(chosen)) return chosen;
    return connected[0] ?? null;
  }

  /** Choose the workspace's default provider; false when it has no key for that provider. */
  setDefaultProvider(orgId: string, provider: KeyProvider): boolean {
    if (!this.has(orgId, provider)) return false;
    if (this.file.defaults?.[orgId] === provider) return true;
    this.file.defaults = { ...this.file.defaults, [orgId]: provider };
    this.changed(orgId, provider);
    return true;
  }

  /** The workspace's key, opened; null when it has none or it cannot be opened with this secret. */
  key(orgId: string, provider: KeyProvider = "anthropic"): string | null {
    const id = `${orgId}:${provider}`;
    const cached = this.open.get(id);
    if (cached) return cached;
    const k = this.file.orgs[orgId]?.[provider];
    if (!k || !this.secret) return null;
    // Null: sealed under a secret this server was not given (it changed, or the store moved).
    const opened = this.sealer.open(KeyVault.info(orgId), id, k);
    if (!opened) return null;
    this.open.set(id, opened.value);
    return opened.value;
  }

  /** Seal and keep a workspace's key. Throws when the vault has no secret. */
  set(
    orgId: string,
    key: string,
    by: {
      userId: string;
      model?: string | undefined;
      at?: string | undefined;
      /** `custom` only; what is absent keeps what was there. */
      baseUrl?: string | undefined;
      name?: string | undefined;
    },
    provider: KeyProvider = "anthropic",
  ): KeyStatus {
    if (!this.secret) throw new Error("key storage is not configured on this server");
    const at = by.at ?? new Date().toISOString();
    const sealed: SealedKey = {
      ...this.sealer.seal(KeyVault.info(orgId), `${orgId}:${provider}`, key),
      last4: key.slice(-4),
      addedBy: by.userId,
      addedAt: at,
      model: by.model ?? this.file.orgs[orgId]?.[provider]?.model ?? "",
      status: "ok",
      checkedAt: at,
    };
    if (provider === "custom") {
      const was = this.file.orgs[orgId]?.[provider];
      const baseUrl = by.baseUrl ?? was?.baseUrl;
      const name = by.name ?? was?.name;
      if (baseUrl) sealed.baseUrl = baseUrl;
      if (name) sealed.name = name;
    }
    // A second provider joins: the default stays where it was, as a choice now written down.
    const before = this.defaultProvider(orgId);
    if (before && before !== provider && !this.has(orgId, provider))
      this.file.defaults = { ...this.file.defaults, [orgId]: before };
    this.file.orgs[orgId] = { ...this.file.orgs[orgId], [provider]: sealed };
    this.changed(orgId, provider);
    return this.describe(orgId, provider);
  }

  /** Set the model the workspace's agents run on by default; a no-op without a key. */
  setModel(orgId: string, model: string, provider: KeyProvider = "anthropic"): KeyStatus {
    const k = this.file.orgs[orgId]?.[provider];
    if (k && k.model !== model) {
      k.model = model;
      this.changed(orgId, provider);
    }
    return this.describe(orgId, provider);
  }

  /** Record what the provider last said of the key. */
  mark(
    orgId: string,
    status: "ok" | "refused",
    at: string = new Date().toISOString(),
    provider: KeyProvider = "anthropic",
  ): void {
    const k = this.file.orgs[orgId]?.[provider];
    if (!k) return;
    k.status = status;
    k.checkedAt = at;
    // The key itself did not change, so nothing built with it is dropped.
    this.store.writeDoc(KEYS_DOC, this.file);
  }

  /** Forget a workspace's key; true when there was one. */
  remove(orgId: string, provider: KeyProvider = "anthropic"): boolean {
    const org = this.file.orgs[orgId];
    if (!org?.[provider]) return false;
    delete org[provider];
    if (Object.keys(org).length === 0) delete this.file.orgs[orgId];
    // A default that names a provider no longer connected is no choice any more.
    if (this.file.defaults?.[orgId] === provider) {
      delete this.file.defaults[orgId];
      if (Object.keys(this.file.defaults).length === 0) delete this.file.defaults;
    }
    this.changed(orgId, provider);
    return true;
  }

  /** Change where the `custom` endpoint is or what it is called, keeping its key; a no-op without one. */
  setEndpoint(
    orgId: string,
    to: { baseUrl?: string | undefined; name?: string | undefined },
  ): void {
    const k = this.file.orgs[orgId]?.custom;
    if (!k) return;
    const baseUrl = to.baseUrl ?? k.baseUrl;
    const name = to.name ?? k.name;
    if (baseUrl === k.baseUrl && name === k.name) return;
    if (baseUrl) k.baseUrl = baseUrl;
    if (name) k.name = name;
    else delete k.name;
    this.changed(orgId, "custom");
  }

  private changed(orgId: string, provider: KeyProvider): void {
    this.open.delete(`${orgId}:${provider}`);
    this.versions.set(orgId, this.version(orgId) + 1);
    this.store.writeDoc(KEYS_DOC, this.file);
  }
}
