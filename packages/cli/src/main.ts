#!/usr/bin/env node
/** fold: the multiplayer kernel for long-running agent sessions. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fleetBrief, Project, type SerializedLedger } from "@henosis/fleet";
import { checkReplay, handoffBrief, type SerializedLog, Session } from "@henosis/kernel";
import type { Actor } from "@henosis/protocol";
import {
  ClaudeModel,
  claudeAvailable,
  defaultTools,
  type EgressPolicy,
  type Model,
  parseHostEntry,
  ScriptedModel,
} from "@henosis/runner";
import {
  Accounts,
  authConfigFromEnv,
  countRotation,
  generateVapidKeys,
  HenosisServer,
  type KeysSecrets,
  keysSecretsFrom,
  lastRotation,
  limitsFromEnv,
  listenFirst,
  MIN_LEASE_TTL_MS,
  migrateStore,
  OrgRegistry,
  openLiveStore,
  openStoreEnd,
  parsePrices,
  pushHostsFromEnv,
  queueAdminGrant,
  queueRotation,
  renderMigrateTable,
  storeKindOf,
  tenancyFromEnv,
  trustProxyFromEnv,
  vapidFrom,
  WorkspaceError,
} from "@henosis/server";
import {
  councilSection,
  isChatLog,
  loadChat,
  loadChatFile,
  renderChatReport,
  renderCouncil,
  renderCouncilList,
} from "./council.js";
import { runDemo } from "./demo.js";
import { joinSession } from "./join.js";
import { renderReport } from "./report.js";

const USAGE = `henosis <command> [options]

  serve    [--port 7700] [--host 127.0.0.1] [--dir ./store] [--token T]         run the session server
           [--model scripted|claude]                                            (--host: the address to listen on)
           [--store file|postgres] [--database-url URL]                         (postgres: the Team edition's store)
           [--standby] [--lease-ttl 15]                                         (postgres: wait while another server serves the
                                                                                database and take over when it is gone; how many
                                                                                seconds a server that stopped is waited for)
           [--allow host,host] [--egress allowlist|open]                        (what agents may reach on the network until an
                                                                                admin sets it in Settings: nothing by default)
  vapid                                                                         print a new push key pair for HENOSIS_VAPID_PUBLIC_KEY
                                                                                and HENOSIS_VAPID_PRIVATE_KEY (web push notices)
  migrate  --from <dir>|postgres --to <dir>|postgres [--database-url URL]      copy every log and document, verify head hashes
  demo     [--dir ./store-demo]                                                 offline multiplayer scenario
  join     <session> --as <name> [--url ws://127.0.0.1:7700/ws] [--token T] [--branch main]
  replay   <log.json> [--branch main]                                           fold the log, print the brief
  verify   <log.json>                                                           check hashes and replay determinism
  report   <log.json> [--chat <chat.json>]                                      markdown report of every branch, with a Tokens section;
                                                                                a chat log reports its groups and councils (Council section)
  council  <org> [<id>] [--dir ./store]                                         a council's rounds and conclusion from the org's chat log; no id lists them
  fleet    <ledger.json>                                                        fleet brief from a project ledger
  slack    --config slack.json [--port 7700] [--host ...] [--dir ./store] [--model ...]    serve plus the Slack adapter (socket mode)
  github   --config github.json [--port 7700] [--host ...] [--dir ./store] [--model ...]   serve plus the GitHub adapter (one comment per pull request)
  account  reset <email> [--dir ./store] [--store ...] [--app-url URL]          built-in accounts: print a one-time link that sets a new password
  workspace admin <workspace> <email or user id> [--dir ./store] [--store ...]  make a person an admin of a workspace (the way back when
                                                                                its only admin is gone); a running server applies it
  keys     rotate [--dry-run] [--wait 30] [--dir ./store] [--store ...]         seal every model key, connector credential and push key again under
                                                                                the current secret (after it changed, with the old one
                                                                                as HENOSIS_KEYS_SECRET_PREVIOUS); a running server does it
  digest   [--dir ./store] [--out ./digests | --smtp smtp://u:p@host:587]      the leads' digests: .eml files, SMTP, or the text to stdout
           [--from "Henosis <digest@example.com>"] [--cadence weekly|daily] [--to <user>] [--app-url URL]

slack.json: { "botToken": "xoxb-...", "appToken": "xapp-...", "map": { "teams": {"payments": "C..."},
             "projects": {"billing": "C..."}, "management": "C...", "users": {"U123": "ana"} }, "projects": ["billing"] }
github.json: { "token": "ghp_...", "prs": { "<sessionId>": "owner/repo#418" }, "projects": ["billing"],
             "appBaseUrl": "https://henosis.example.com", "apiBaseUrl": "https://henosis.example.com" }

Environment: HENOSIS_OFFLINE=1 blocks every provider call, workspace keys included; ANTHROPIC_API_KEY
             is the key --model claude runs on.
             HENOSIS_TENANCY=shared|workspaces: one organisation (the default), or a server of workspaces
             where each company makes its own, sees only that, and its agents run no commands on this machine.
             HENOSIS_KEYS_SECRET seals the model key each workspace connects (16 characters or more). A folder
             store keeps one beside itself when it is unset; with --store postgres no key can be connected without it.
             HENOSIS_KEYS_SECRET_FILE names a file that holds it (a mounted secret) and HENOSIS_KEYS_SECRET_COMMAND a
             command that prints it (a secrets manager's own tool; run without a shell, 10 seconds at most unless
             HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT says). Set one of the three. HENOSIS_KEYS_SECRET_PREVIOUS (or its
             _FILE or _COMMAND) is the secret from before a change: what it sealed still opens until keys rotate.
             HENOSIS_KEYS_SECRET_REQUIRED=1 ends serve at once when none of the three is set.
             HENOSIS_TOKEN is the dev-mode shared token; HENOSIS_OIDC_ISSUER, HENOSIS_OIDC_CLIENT_ID
             and (optional) HENOSIS_OIDC_AUDIENCE switch serve to single sign-on (docs/07, "Identity").
             HENOSIS_OIDC_CLIENT_SECRET lets serve ask the provider whether an open sign-in is still active
             (token introspection, an answer believed HENOSIS_OIDC_INTROSPECT_SECONDS, 60 by default);
             HENOSIS_OIDC_ABSENT_DAYS (7 by default, 0 never) is how long a person's directory groups hold
             without a sign-in. The provider's back-channel logout goes to /api/auth/backchannel-logout,
             and its directory sync (SCIM 2.0) to /api/scim/v2 with a token from Settings, Workspace.
             HENOSIS_AUTH=supabase with SUPABASE_URL and SUPABASE_ANON_KEY (optional SUPABASE_JWT_SECRET,
             HENOSIS_AUTO_JOIN=org:team:project:role) signs people in through Supabase Auth (docs/20).
             HENOSIS_AUTH=accounts keeps people on this server itself: an email and a password, no outside service
             (HENOSIS_SIGNUP=closed: a new account needs an invitation link; HENOSIS_TRUST_PROXY=1 behind one
             reverse proxy, so limits count the real client address; with HENOSIS_SMTP_URL and HENOSIS_MAIL_FROM
             emails are proven and passwords reset by a mailed code). The digest command sends through the same
             two when --smtp and --from are absent.
             HENOSIS_DATABASE_URL is the postgres store's connection string (or --database-url).
             HENOSIS_STANDBY=1 is --standby and HENOSIS_LEASE_TTL is --lease-ttl, in seconds (3 to 300).
             HENOSIS_MAX_TEAMS, HENOSIS_MAX_PROJECTS, HENOSIS_MAX_INVITES, HENOSIS_MAX_WORKSPACES_PER_PERSON,
             HENOSIS_MAX_CONNECTORS, HENOSIS_MAX_PERSONAL_CONNECTORS and HENOSIS_MAX_COUNCIL_MEMBERS set what a
             workspace and a person may hold (docs/20, "Limits"). HENOSIS_METRICS_TOKEN lets a scraper read
             GET /api/metrics; HENOSIS_PRICES_FILE names a JSON list of your own model prices for the cost estimate.
             HENOSIS_VAPID_PUBLIC_KEY, HENOSIS_VAPID_PRIVATE_KEY and HENOSIS_VAPID_SUBJECT (mailto: or https:) are the
             key pair serve signs web push notices with (docs/30); a folder store keeps a pair beside itself when they
             are unset, and with --store postgres push is off without them. HENOSIS_APP_URL is where the web app is
             served: with it and the two mail variables, serve also mails a person what waits on them when no device
             of theirs was reached. HENOSIS_PUSH_HOSTS adds push hosts to the browsers' own (host or host:port, by comma).
Exit codes: 0 ok, 2 usage, 3 verification failed, 4 network.`;

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | true> } {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function flag(flags: Record<string, string | true>, key: string, fallback: string): string {
  const v = flags[key];
  return typeof v === "string" ? v : fallback;
}

function loadLog(path: string): Session {
  const data = JSON.parse(readFileSync(resolve(path), "utf8")) as SerializedLog;
  return Session.fromSerialized(data);
}

/** A store that cannot be opened as asked is a usage error: one line, exit 2. */
class StoreUsageError extends Error {}

/** A chat log that is not where it was said to be is a usage error too. */
function chatOrUsage<T>(load: () => T): T {
  try {
    return load();
  } catch (err) {
    throw new StoreUsageError(err instanceof Error ? err.message : String(err));
  }
}

/** What a server on a database is told about its lease: `--standby`, `--lease-ttl` and their variables. */
function leaseFlags(flags: Record<string, string | true>): { standby: boolean; ttlMs?: number } {
  const standby =
    flags.standby === true || /^(1|true|yes)$/i.test(process.env.HENOSIS_STANDBY ?? "");
  const raw =
    typeof flags["lease-ttl"] === "string" ? flags["lease-ttl"] : process.env.HENOSIS_LEASE_TTL;
  if (raw === undefined || raw.trim() === "") return { standby };
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds * 1000 < MIN_LEASE_TTL_MS || seconds > 300)
    throw new StoreUsageError(
      `--lease-ttl is a number of seconds from ${MIN_LEASE_TTL_MS / 1000} to 300; got "${raw}"`,
    );
  return { standby, ttlMs: Math.round(seconds * 1000) };
}

/** What the listener that opened first is told while the store is taken and read. */
interface StoreProgress {
  waiting(on: boolean): void;
}

/** The store `serve` and `slack` run on: a folder (the default) or postgres (`--store postgres`). */
async function pickStore(
  flags: Record<string, string | true>,
  root: string,
  serving = true,
  progress?: StoreProgress,
) {
  const databaseUrl = typeof flags["database-url"] === "string" ? flags["database-url"] : undefined;
  const say = (line: string) => process.stderr.write(`${line}\n`);
  try {
    const kind = storeKindOf(flag(flags, "store", "file"));
    const lease = serving ? leaseFlags(flags) : { standby: false };
    let waitedFrom = 0;
    const store = await openLiveStore(kind, {
      root,
      databaseUrl,
      // A command that only reads (the digest) opens the database beside the server.
      lease: serving,
      log: say,
      ...(lease.ttlMs !== undefined ? { leaseTtlMs: lease.ttlMs } : {}),
      // A standby waits for as long as another server serves the database, alive on its
      // health route and answering nothing else, and takes over when that server is gone.
      standby: lease.standby,
      onWaiting: () => {
        waitedFrom = Date.now();
        progress?.waiting(true);
        say("henosis: another server serves this database; this one waits to take over");
      },
      onLoading: () => {
        progress?.waiting(false);
        if (waitedFrom)
          say(
            `henosis: the other server is gone after ${Math.round((Date.now() - waitedFrom) / 1000)}s of waiting; this one reads the database and serves it`,
          );
      },
      // One server serves a database at a time. Should another take it over from this one
      // (it stopped renewing its hold for a while), this one ends rather than serve old data.
      onLost: () => {
        say("henosis: another server now serves this database; stopping");
        process.exit(1);
      },
    });
    return { kind, store };
  } catch (err) {
    if (err instanceof StoreUsageError) throw err;
    throw new StoreUsageError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * What `serve`, `slack` and `github` have in common: the port opens first and answers "still
 * loading" while the store is read, and the server gets what the operator set in the
 * environment (what a workspace may hold, the metrics token).
 */
async function listenAndOpen(flags: Record<string, string | true>, root: string) {
  const port = Number(flag(flags, "port", "7700"));
  const standby = await listenFirst(port, flag(flags, "host", "127.0.0.1"));
  const { kind, store } = await pickStore(flags, root, true, standby).catch((err: unknown) => {
    standby.http.close();
    throw err;
  });
  return { standby, kind, store };
}

/** The operator's settings every serving command passes on (docs/20_hosting.md, "Limits"). */
function operatorOptions(env: NodeJS.ProcessEnv) {
  return {
    limits: limitsFromEnv(env),
    metricsToken: env.HENOSIS_METRICS_TOKEN?.trim() || null,
  };
}

/** Built-in accounts mail their codes through HENOSIS_SMTP_URL, from HENOSIS_MAIL_FROM, when both are set. */
async function accountMail(env: NodeJS.ProcessEnv) {
  const smtp = env.HENOSIS_SMTP_URL?.trim();
  const from = env.HENOSIS_MAIL_FROM?.trim();
  if (!smtp || !from) return undefined;
  const { parseSmtpUrl, SmtpMailer } = await import("@henosis/email");
  return { mailer: new SmtpMailer(parseSmtpUrl(smtp)), from };
}

/** The settings page's E-mail row: a mailer is configured when `henosis digest` has somewhere to send. */
function mailConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.HENOSIS_SMTP_URL?.trim());
}

/** How long a stop may take before the process ends anyway. */
const STOP_GRACE_MS = 5000;

/**
 * SIGINT and SIGTERM close the server and end the process. A close that does not finish in a
 * few seconds does not keep a half-dead server on the port: the process ends regardless, and a
 * second signal ends it at once.
 */
function stopOnSignal(close: () => Promise<void>): void {
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    setTimeout(() => {
      process.stderr.write("henosis: the server did not close in time; stopping now\n");
      process.exit(1);
    }, STOP_GRACE_MS).unref();
    close().then(
      () => process.exit(0),
      (err: unknown) => {
        process.stderr.write(`henosis: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

/** A promise nobody caught is written down, not left to end the process without a word. */
function logUnhandled(): void {
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(
      `henosis: unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`,
    );
  });
}

/** `--allow host,host` and `--egress open`: the network policy an organisation starts with. */
function egressDefaults(flags: Record<string, string | true>): EgressPolicy | null {
  const allow = typeof flags.allow === "string" ? flags.allow : "";
  const mode = flags.egress === "open" ? "open" : "allowlist";
  if (typeof flags.egress === "string" && flags.egress !== "open" && flags.egress !== "allowlist") {
    process.stderr.write("--egress is allowlist or open\n");
    process.exit(2);
  }
  if (!allow && mode === "allowlist") return null;
  const hosts: string[] = [];
  for (const raw of allow.split(",").filter((h) => h.trim())) {
    const parsed = parseHostEntry(raw);
    if (!parsed.ok) {
      process.stderr.write(`--allow ${raw.trim()}: ${parsed.error}\n`);
      process.exit(2);
    }
    hosts.push(parsed.entry);
  }
  return { mode, hosts };
}

/**
 * The secrets model keys and connector credentials are sealed with (keys.ts), read before the
 * port opens: a server whose secret file or command fails must not sit there answering "still
 * loading". Null when it could not be read; the reason is already on stderr.
 */
/** "1", "true", "yes" or "on" in an environment variable. */
const isOn = (raw: string | undefined): boolean => /^(1|true|yes|on)$/i.test(raw?.trim() ?? "");

function sealingSecrets(flags: Record<string, string | true>, root: string): KeysSecrets | null {
  try {
    // A folder store keeps a secret beside itself when the environment names none.
    const secrets = keysSecretsFrom(
      process.env,
      flag(flags, "store", "file") === "file" ? root : null,
    );
    // A deployment that must never run without one (deploy/compose.yaml) says so.
    if (!secrets.current && isOn(process.env.HENOSIS_KEYS_SECRET_REQUIRED)) {
      process.stderr.write(
        "henosis: HENOSIS_KEYS_SECRET_REQUIRED is set and there is no sealing secret. Set HENOSIS_KEYS_SECRET, or HENOSIS_KEYS_SECRET_FILE to a file that holds it, or HENOSIS_KEYS_SECRET_COMMAND to a command that prints it.\n",
      );
      return null;
    }
    return secrets;
  } catch (err) {
    process.stderr.write(`henosis: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}

function pickModel(name: string): Model {
  if (name === "claude") {
    if (!claudeAvailable()) {
      process.stderr.write(
        "claude model requested but ANTHROPIC_API_KEY is unset or HENOSIS_OFFLINE=1\n",
      );
      process.exit(4);
    }
    return new ClaudeModel();
  }
  return new ScriptedModel();
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  // A server that stays up keeps going past a promise nobody caught, and says what it was.
  if (cmd === "serve" || cmd === "slack" || cmd === "github") logUnhandled();
  switch (cmd) {
    case "serve": {
      const root = resolve(flag(flags, "dir", "./store"));
      const model = pickModel(flag(flags, "model", "scripted"));
      const tokenFlag = flags.token;
      const token = typeof tokenFlag === "string" ? tokenFlag : process.env.HENOSIS_TOKEN;
      const auth = authConfigFromEnv(process.env, token);
      // What the organisation's agents may reach until an admin sets it in Settings, Workspace:
      // nothing, unless the person starting the server names hosts or opens it. A server of
      // workspaces ignores both: there every workspace starts with an empty list.
      const egress = egressDefaults(flags);
      // A push key pair that is half set or does not fit is a usage error, said before the
      // port opens: a server that cannot start must not sit there answering "still loading".
      try {
        vapidFrom(process.env);
      } catch (err) {
        process.stderr.write(`henosis: ${err instanceof Error ? err.message : String(err)}\n`);
        return 2;
      }
      const secrets = sealingSecrets(flags, root);
      if (!secrets) return 2;
      // The port opens before the store is read: a database takes a while to load, and until
      // it has every request is answered "still loading, try again" instead of refused.
      const { standby, kind, store } = await listenAndOpen(flags, root);
      const tenancy = tenancyFromEnv(process.env);
      const pricesFile = process.env.HENOSIS_PRICES_FILE?.trim();
      const server = new HenosisServer({
        root,
        store,
        model,
        tools: defaultTools(),
        token,
        auth,
        tenancy,
        // What a workspace and a person may hold, the operator's metrics token, and the
        // operator's own prices for the cost estimate (docs/20_hosting.md).
        ...operatorOptions(process.env),
        ...(pricesFile
          ? { prices: parsePrices(JSON.parse(readFileSync(resolve(pricesFile), "utf8"))) }
          : {}),
        // The mailer proves an account's email (accounts mode) and mails a person what waits
        // on them when no device of theirs was reached (docs/30_notifications.md).
        mail: await accountMail(process.env),
        ...(auth.mode === "accounts" ? { trustProxy: trustProxyFromEnv(process.env) } : {}),
        // Web push: the key pair from the environment, or one a folder store keeps beside itself.
        vapid: vapidFrom(process.env, kind === "file" ? root : null),
        pushHosts: pushHostsFromEnv(process.env),
        appUrl: process.env.HENOSIS_APP_URL?.trim() || undefined,
        ...(egress ? { egress: { defaults: egress } } : {}),
        // A workspace can connect its own model key in Settings; a folder store keeps the
        // secret that seals them beside itself when HENOSIS_KEYS_SECRET is not set.
        keysSecret: secrets.current,
        keysSecretPrevious: secrets.previous,
        keysSecretSource: secrets.source,
        log: (l) => process.stderr.write(`${l}\n`),
      });
      server.integrations.email = mailConfigured(process.env);
      server.attach(standby.http);
      standby.ready();
      const bound = standby.port;
      const identity =
        auth.mode === "oidc"
          ? `, sign-in via ${auth.issuer}`
          : auth.mode === "supabase"
            ? `, sign-in via Supabase Auth at ${auth.url}`
            : auth.mode === "accounts"
              ? `, built-in accounts, sign-up ${auth.signup ?? "open"}`
              : token
                ? ", token required"
                : "";
      process.stdout.write(
        `henosis server on ws://127.0.0.1:${bound}/ws (model ${model.name}, store ${kind === "file" ? root : `postgres, a copy of file contents under ${root}`}${identity})\n`,
      );
      stopOnSignal(() => server.close());
      return new Promise(() => {});
    }
    case "slack": {
      const cfgPath = flag(flags, "config", "");
      if (!cfgPath) return usage();
      const cfg = JSON.parse(readFileSync(resolve(cfgPath), "utf8")) as {
        botToken: string;
        appToken: string;
        map: Record<string, unknown>;
        projects?: string[];
        /** Where the web app is served; Slack messages then link into it (or HENOSIS_APP_URL). */
        appBaseUrl?: string;
      };
      const { BoltSlackClient, ChannelMap, SlackAdapter } = await import("@henosis/slack");
      const root = resolve(flag(flags, "dir", "./store"));
      // The port opens before the store is read, as `serve` does it.
      const { standby, store } = await listenAndOpen(flags, root);
      const server = new HenosisServer({
        root,
        store,
        model: pickModel(flag(flags, "model", "scripted")),
        tools: defaultTools(),
        token: process.env.HENOSIS_TOKEN,
        auth: authConfigFromEnv(process.env, process.env.HENOSIS_TOKEN),
        ...operatorOptions(process.env),
        log: (l) => process.stderr.write(`${l}\n`),
      });
      server.attach(standby.http);
      standby.ready();
      const bound = standby.port;
      const adapter = new SlackAdapter({
        server,
        client: new BoltSlackClient({ botToken: cfg.botToken, appToken: cfg.appToken }),
        map: ChannelMap.parse(cfg.map),
        appBaseUrl: cfg.appBaseUrl ?? process.env.HENOSIS_APP_URL,
        log: (l) => process.stderr.write(`${l}\n`),
      });
      for (const pid of cfg.projects ?? server.orgs.projectsFor(null).map((p) => p.projectId))
        adapter.watchProject(pid);
      await adapter.start();
      server.integrations.slack = true;
      server.integrations.email = mailConfigured(process.env);
      process.stdout.write(
        `henosis server on ws://127.0.0.1:${bound}/ws with Slack adapter (socket mode)\n`,
      );
      stopOnSignal(async () => {
        await adapter.stop();
        await server.close();
      });
      return new Promise(() => {});
    }
    case "github": {
      const cfgPath = flag(flags, "config", "");
      if (!cfgPath) return usage();
      const { GitHubAdapter, GitHubConfig, RestGitHubClient } = await import("@henosis/github");
      const cfg = GitHubConfig.parse(JSON.parse(readFileSync(resolve(cfgPath), "utf8")));
      const token = cfg.token ?? process.env.GITHUB_TOKEN;
      if (!token) {
        process.stderr.write('github: a token is needed (github.json "token" or GITHUB_TOKEN)\n');
        return 2;
      }
      const root = resolve(flag(flags, "dir", "./store"));
      // The port opens before the store is read, as `serve` does it.
      const { standby, store } = await listenAndOpen(flags, root);
      const server = new HenosisServer({
        root,
        store,
        model: pickModel(flag(flags, "model", "scripted")),
        tools: defaultTools(),
        token: process.env.HENOSIS_TOKEN,
        auth: authConfigFromEnv(process.env, process.env.HENOSIS_TOKEN),
        ...operatorOptions(process.env),
        log: (l) => process.stderr.write(`${l}\n`),
      });
      server.attach(standby.http);
      standby.ready();
      const bound = standby.port;
      const client = cfg.githubApiBaseUrl
        ? new RestGitHubClient({ token, apiBaseUrl: cfg.githubApiBaseUrl })
        : new RestGitHubClient({ token });
      const adapter = new GitHubAdapter({
        server,
        client,
        prs: cfg.prs,
        appBaseUrl: cfg.appBaseUrl ?? process.env.HENOSIS_APP_URL,
        apiBaseUrl: cfg.apiBaseUrl ?? process.env.HENOSIS_APP_URL,
        log: (l) => process.stderr.write(`${l}\n`),
      });
      for (const pid of cfg.projects ?? server.orgs.projectsFor(null).map((p) => p.projectId))
        adapter.watchProject(pid);
      server.integrations.github = true;
      server.integrations.email = mailConfigured(process.env);
      process.stdout.write(
        `henosis server on ws://127.0.0.1:${bound}/ws with GitHub adapter (${Object.keys(cfg.prs).length} pull request(s))\n`,
      );
      stopOnSignal(async () => {
        adapter.stop();
        await server.close();
      });
      return new Promise(() => {});
    }
    case "digest": {
      const { EmailDigest, FileMailer, parseSmtpUrl, SmtpMailer } = await import("@henosis/email");
      const root = resolve(flag(flags, "dir", "./store"));
      const { store } = await pickStore(flags, root, false);
      const server = new HenosisServer({
        root,
        store,
        model: new ScriptedModel(),
        tools: defaultTools(),
        log: (l) => process.stderr.write(`${l}\n`),
      });
      const out = flag(flags, "out", "");
      const smtp = flag(flags, "smtp", process.env.HENOSIS_SMTP_URL ?? "");
      const from = flag(
        flags,
        "from",
        process.env.HENOSIS_MAIL_FROM ?? "Henosis <digest@localhost>",
      );
      const cadence = flag(flags, "cadence", "weekly") === "daily" ? "daily" : "weekly";
      const only = flag(flags, "to", "");
      const mailer = out
        ? new FileMailer(resolve(out))
        : smtp
          ? new SmtpMailer(parseSmtpUrl(smtp))
          : null;
      try {
        const digests = new EmailDigest({
          server,
          mailer: mailer ?? { send: async () => ({ id: "<printed>" }) },
          from,
          appBaseUrl: flag(flags, "app-url", process.env.HENOSIS_APP_URL ?? ""),
          cadence,
          log: (l) => process.stderr.write(`${l}\n`),
        });
        const recipients = digests.recipients().filter((r) => !only || r.userId === only);
        if (!recipients.length) {
          process.stderr.write(
            "digest: nobody to send to (a lead or manager of a team with an email in users.json)\n",
          );
          return 2;
        }
        for (const r of recipients) {
          if (!mailer) {
            const rendered = digests.render(r.userId, r.teamId);
            process.stdout.write(
              `To: ${r.name} <${r.email}>\nSubject: ${rendered.subject}\n${rendered.preheader}\n\n${rendered.text}\n`,
            );
            continue;
          }
          const sent = await digests.send(r);
          process.stdout.write(`sent ${r.teamName} digest to ${r.email} (${sent.id})\n`);
        }
        return 0;
      } finally {
        await server.close();
      }
    }
    case "vapid": {
      // A key pair for web push (docs/30_notifications.md). It is printed and kept nowhere:
      // whoever runs the server puts the two lines where its environment is set.
      const pair = generateVapidKeys();
      process.stdout.write(
        `HENOSIS_VAPID_PUBLIC_KEY=${pair.publicKey}\nHENOSIS_VAPID_PRIVATE_KEY=${pair.privateKey}\n`,
      );
      process.stderr.write(
        "Set both where the server's environment is set, with HENOSIS_VAPID_SUBJECT=mailto:you@example.com.\nKeep the private key secret. A new pair ends every browser's subscription: people turn notifications on again.\n",
      );
      return 0;
    }
    case "account": {
      // Built-in accounts (docs/20_hosting.md): a one-time link that sets a new password, for
      // the person who runs the server to hand to the person who lost theirs. It writes one
      // document of its own beside a running server and never touches the accounts themselves.
      const email = positional[1];
      if (positional[0] !== "reset" || !email) return usage();
      const root = resolve(flag(flags, "dir", "./store"));
      const { store } = await pickStore(flags, root, false);
      try {
        const token = new Accounts({ store }).createResetToken(email);
        if (!token) {
          process.stderr.write("account: no account has that email\n");
          return 2;
        }
        await store.flush();
        const app = flag(flags, "app-url", process.env.HENOSIS_APP_URL ?? "").replace(/\/+$/, "");
        process.stdout.write(
          `${app || "<where the app is served>"}/#/reset/${token}\nThe link works once, for one hour. Opening it ends every session of the account.\n`,
        );
        return 0;
      } finally {
        await store.close();
      }
    }
    case "keys": {
      // The sealing secret changed (docs/07, "The sealing key"): everything the previous one
      // sealed is sealed again under the current one. The command writes one document of its
      // own beside a running server, which does the work, writes the audit rows and leaves the
      // count; `--dry-run` counts with this environment's secrets and writes nothing.
      if (positional[0] !== "rotate") return usage();
      const root = resolve(flag(flags, "dir", "./store"));
      const dry = flags["dry-run"] === true;
      const waitRaw = Number(flag(flags, "wait", "30"));
      const waitMs =
        (Number.isFinite(waitRaw) && waitRaw >= 0 ? Math.min(waitRaw, 600) : 30) * 1000;
      const secrets = dry ? sealingSecrets(flags, root) : null;
      if (dry && !secrets) return 2;
      const { store } = await pickStore(flags, root, false);
      const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      try {
        if (dry && secrets) {
          if (!secrets.current) {
            process.stderr.write(
              "keys: no sealing secret is set here (HENOSIS_KEYS_SECRET, its _FILE or its _COMMAND), so nothing can be counted. Run the command with the server's environment.\n",
            );
            return 2;
          }
          const found = countRotation(store, secrets);
          process.stdout.write(
            `Dry run, nothing written.\n${plural(found.previous, "sealed secret opens", "sealed secrets open")} only under the previous secret and would be sealed again, in ${plural(found.workspaces, "workspace", "workspaces")}.\n${found.current} already under the current secret.\n${found.unreadable} under neither${found.unreadable > 0 ? (secrets.previous ? ": they would have to be connected again." : ": HENOSIS_KEYS_SECRET_PREVIOUS is not set here, so anything the old secret sealed counts as this.") : "."}\n`,
          );
          return 0;
        }
        const id = queueRotation(store);
        await store.flush();
        const until = Date.now() + waitMs;
        for (;;) {
          await store.refreshDocs?.();
          const last = lastRotation(store);
          if (last?.id === id) {
            const c = last.count;
            process.stdout.write(
              `Sealed again under the current secret: ${c.rotated}, in ${plural(c.workspaces, "workspace", "workspaces")}. Already under it: ${c.current}.\n${
                c.unreadable > 0
                  ? `${plural(c.unreadable, "sealed secret opens", "sealed secrets open")} under neither secret the server has. Those have to be connected again in Settings, or the server started with the secret that sealed them as HENOSIS_KEYS_SECRET_PREVIOUS.\n`
                  : "Nothing is sealed under the previous secret any more: HENOSIS_KEYS_SECRET_PREVIOUS can be taken out of the server's environment at its next restart.\n"
              }Each workspace that had something sealed again has a row in its audit trail.\n`,
            );
            return 0;
          }
          if (Date.now() >= until) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        process.stdout.write(
          `The request is left for the server. No server carried it out in ${Math.round(waitMs / 1000)} seconds: one that runs does within a few seconds, one that is stopped does when it starts. Run the command again to read the outcome; asking twice is safe.\n`,
        );
        return 0;
      } finally {
        await store.close();
      }
    }
    case "workspace": {
      // The way back for a workspace whose only admin is gone (docs/20_hosting.md). It writes
      // one document of its own beside a running server, which makes the person an admin,
      // writes the audit row and tells the workspace's admins.
      const [sub, workspace, who] = positional;
      if (sub !== "admin" || !workspace || !who) return usage();
      const root = resolve(flag(flags, "dir", "./store"));
      const { store } = await pickStore(flags, root, false);
      try {
        const orgs = new OrgRegistry(store);
        const made = queueAdminGrant(store, orgs, workspace, who);
        await store.flush();
        process.stdout.write(
          made.already
            ? `${made.name} is already an admin of ${made.orgName}. Nothing was changed.\n`
            : `${made.name} (${made.userId}) will be an admin of ${made.orgName}.\nA running server applies it within a few seconds; one that is stopped applies it when it starts. The audit trail gets a row, and the workspace's admins are told.\n`,
        );
        return 0;
      } catch (err) {
        if (!(err instanceof WorkspaceError)) throw err;
        process.stderr.write(`workspace: ${err.message}\n`);
        return 2;
      } finally {
        await store.close();
      }
    }
    case "migrate": {
      const from = flag(flags, "from", "");
      const to = flag(flags, "to", "");
      if (!from || !to) return usage();
      if (from === "postgres" && to === "postgres") {
        process.stderr.write("migrate: one end must be a folder; there is one database URL\n");
        return 2;
      }
      const databaseUrl =
        typeof flags["database-url"] === "string" ? flags["database-url"] : undefined;
      let source: Awaited<ReturnType<typeof openStoreEnd>>;
      let target: Awaited<ReturnType<typeof openStoreEnd>>;
      try {
        source = await openStoreEnd(from, { databaseUrl });
        target = await openStoreEnd(to, { databaseUrl });
      } catch (err) {
        throw new StoreUsageError(err instanceof Error ? err.message : String(err));
      }
      try {
        const report = await migrateStore(source, target);
        process.stdout.write(renderMigrateTable(report));
        return report.ok ? 0 : 3;
      } finally {
        await source.close();
        await target.close();
      }
    }
    case "demo": {
      const root = resolve(flag(flags, "dir", "./store-demo"));
      const r = await runDemo(root, (l) => process.stdout.write(`${l}\n`));
      return r.ok ? 0 : 3;
    }
    case "join": {
      const sessionId = positional[0];
      const name = flag(flags, "as", "");
      if (!sessionId || !name) {
        process.stderr.write(`${USAGE}\n`);
        return 2;
      }
      const actor: Actor = {
        id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        kind: "human",
        name,
      };
      const tokenFlag = flags.token;
      const token = typeof tokenFlag === "string" ? tokenFlag : process.env.HENOSIS_TOKEN;
      await joinSession(
        flag(flags, "url", "ws://127.0.0.1:7700/ws"),
        sessionId,
        actor,
        token,
        flag(flags, "branch", "main"),
      );
      return new Promise(() => {});
    }
    case "replay": {
      if (!positional[0]) return usage();
      const s = loadLog(positional[0]);
      const branch = flag(flags, "branch", "main");
      const st = s.state(branch);
      process.stdout.write(handoffBrief(st, { events: s.events(branch) }));
      return 0;
    }
    case "verify": {
      if (!positional[0]) return usage();
      const s = loadLog(positional[0]);
      let ok = true;
      for (const branch of s.branches()) {
        const c = checkReplay(s.log, branch);
        ok &&= c.ok;
        process.stdout.write(
          `${branch}: chain ${c.chain.ok ? "ok" : `BROKEN (${JSON.stringify(c.chain)})`}; replay ${c.fullHash === c.resumedHash ? "deterministic" : "MISMATCH"} ${c.fullHash.slice(0, 12)}\n`,
        );
      }
      return ok ? 0 : 3;
    }
    case "report": {
      if (!positional[0]) return usage();
      const raw = JSON.parse(readFileSync(resolve(positional[0]), "utf8")) as unknown;
      if (isChatLog(raw)) {
        process.stdout.write(renderChatReport(loadChatFile(positional[0])));
        return 0;
      }
      const s = Session.fromSerialized(raw as SerializedLog);
      let report = renderReport(s);
      const chatPath = flag(flags, "chat", "");
      if (chatPath) {
        const council = councilSection(
          chatOrUsage(() => loadChatFile(chatPath)).state(),
          s.state().sessionId,
        );
        if (council) report += `\n${council}`;
      }
      process.stdout.write(report);
      return 0;
    }
    case "council": {
      const org = positional[0];
      if (!org) return usage();
      const chat = chatOrUsage(() => loadChat(flag(flags, "dir", "./store"), org));
      const id = positional[1];
      if (!id) {
        process.stdout.write(renderCouncilList(chat.state()));
        return 0;
      }
      const c = chat.state().councils[id];
      if (!c) {
        process.stderr.write(`no council ${id} in ${org}; \`henosis council ${org}\` lists them\n`);
        return 2;
      }
      process.stdout.write(renderCouncil(chat.state(), c));
      return 0;
    }
    case "fleet": {
      if (!positional[0]) return usage();
      const data = JSON.parse(readFileSync(resolve(positional[0]), "utf8")) as SerializedLedger;
      const p = Project.fromSerialized(data);
      const v = p.ledger.verify();
      process.stdout.write(fleetBrief(p.state()));
      process.stdout.write(`\nledger chain: ${v.ok ? "ok" : `BROKEN ${JSON.stringify(v)}`}\n`);
      return v.ok ? 0 : 3;
    }
    default:
      return usage();
  }
}

function usage(): number {
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

main().then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (err) => {
    if (err instanceof StoreUsageError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
