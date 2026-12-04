/**
 * The Henosis server as one Vercel Function (docs/20_hosting.md). Vercel's Node runtime takes
 * a module whose default export is a `node:http` Server and keeps the websocket connections
 * it upgrades pinned to this instance. `vercel.json` rewrites `/ws` and every `/api/*` route
 * here, so the function is reached as `/api/server` (plus whatever the rewrite carried), and
 * the web app at `/app/` keeps talking to `/ws` and `/api/...` on its own origin, exactly as
 * it does against `henosis serve`.
 *
 * One HenosisServer is built per function instance, lazily on the first request, from the
 * environment. A request waits a few seconds for that build; when the store takes longer to
 * load, it is answered 503 with Retry-After and "still loading" while the build goes on.
 *
 *   HENOSIS_STORE=postgres + HENOSIS_DATABASE_URL   the store (file under HENOSIS_DIR otherwise)
 *   HENOSIS_DIR                                      the file store's folder; on postgres, where a
 *                                                    copy of file contents is kept on this instance
 *                                                    (/tmp/henosis-store by default)
 *   HENOSIS_BOOT_WAIT_MS                             how long a request waits for the build before it
 *                                                    is answered "still loading" (8000 by default)
 *   HENOSIS_KEYS_SECRET                              seals the model key each workspace connects
 *                                                    (or HENOSIS_KEYS_SECRET_FILE, or
 *                                                    HENOSIS_KEYS_SECRET_COMMAND; the one from
 *                                                    before a change as ..._PREVIOUS)
 *   HENOSIS_TENANCY                                  `workspaces` (the default under Supabase
 *                                                    sign-in) or `shared`
 *   HENOSIS_AUTH=supabase, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_JWT_SECRET, HENOSIS_AUTO_JOIN
 *   HENOSIS_AUTH=accounts                            the server's own accounts instead: an email
 *                                                    and a password, nothing outside (tenancy
 *                                                    `workspaces` by default, as under Supabase);
 *                                                    HENOSIS_SIGNUP=closed, and HENOSIS_SMTP_URL
 *                                                    with HENOSIS_MAIL_FROM to prove emails
 *   HENOSIS_TRUST_PROXY                              proxies in front that write x-forwarded-for;
 *                                                    1 here, the platform's own edge
 *   HENOSIS_TOKEN                                    the dev-mode shared token instead
 *   HENOSIS_MAX_TEAMS, HENOSIS_MAX_PROJECTS, HENOSIS_MAX_INVITES,
 *   HENOSIS_MAX_WORKSPACES_PER_PERSON, HENOSIS_MAX_CONNECTORS,
 *   HENOSIS_MAX_PERSONAL_CONNECTORS, HENOSIS_MAX_COUNCIL_MEMBERS
 *                                                    what a workspace and a person may hold
 *   HENOSIS_METRICS_TOKEN                            the operator's token for GET /api/metrics;
 *                                                    without it the route does not exist here
 *   HENOSIS_VAPID_PUBLIC_KEY, HENOSIS_VAPID_PRIVATE_KEY, HENOSIS_VAPID_SUBJECT
 *                                                    the key pair web push notices are signed with
 *                                                    (`henosis vapid` prints one); without it push
 *                                                    is off and Settings says so
 *   HENOSIS_APP_URL                                  where the web app is served; with it and
 *                                                    HENOSIS_SMTP_URL, HENOSIS_MAIL_FROM a person is
 *                                                    mailed what waits on them when no device of
 *                                                    theirs was reached (docs/30_notifications.md)
 *   HENOSIS_PUSH_HOSTS                               push hosts allowed beside the browsers' own
 *
 * Models: the hosted service has no provider key of its own and reads none from the
 * environment. Each workspace connects its own key in Settings (bring your own key) and its
 * agents run on that; a workspace without one runs the scripted demo model.
 *
 * Everything else the function does with the store and identity is the same code
 * `henosis serve` runs; only the http server is Vercel's.
 */
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { parseSmtpUrl, SmtpMailer } from "@henosis/email";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import {
  answerLoading,
  authConfigFromEnv,
  HenosisServer,
  keysSecretsFrom,
  limitsFromEnv,
  openLiveStore,
  pushHostsFromEnv,
  refuseUpgradeLoading,
  StoreBusyError,
  storeKindOf,
  tenancyFromEnv,
  trustProxyFromEnv,
  vapidFrom,
} from "@henosis/server";

/** Fluid compute: a session's websocket may stay open this long (seconds). */
export const config = { maxDuration: 300 };

/**
 * How long a request waits for the server to be built before it is answered "still loading".
 * A store that loads in a few seconds answers its first request itself; one that takes longer
 * answers 503 with Retry-After instead of holding the request until the platform ends it.
 */
const BOOT_WAIT_MS = Number(process.env.HENOSIS_BOOT_WAIT_MS) || 8000;

/** Where the rewrites land; the server strips it from every route it is asked for. */
const API_PREFIX = "/api/server";
/** The query parameter `vercel.json` puts the original path in, in case the runtime only shows the destination. */
const PATH_PARAM = "__path";

const http = createServer();
let booting: Promise<HenosisServer> | null = null;
let attached = false;
/** The server once it is built, for the hand-over to a newer deployment. */
let serving: HenosisServer | null = null;

const log = (line: string) => process.stderr.write(`${line}\n`);

async function build(): Promise<HenosisServer> {
  const root = resolve(process.env.HENOSIS_DIR || "/tmp/henosis-store");
  mkdirSync(root, { recursive: true });
  const kind = storeKindOf(process.env.HENOSIS_STORE || "file");
  // One instance serves the database at a time (packages/server/src/store/lease.ts). An
  // instance that starts while another is serving answers "try again" and takes over when that
  // one is gone; one that had the store taken from it (it was frozen past its lease) holds
  // memory older than the database, so it ends and the platform starts a fresh one.
  const store = await openLiveStore(kind, {
    root,
    databaseUrl: process.env.HENOSIS_DATABASE_URL,
    log,
    onLost: () => {
      log("henosis function: another instance now serves the store; this one ends");
      process.exit(1);
    },
    // A new deployment asks the old one's instance for the store instead of answering "try
    // again" until the last socket it holds has closed: this instance closes its clients (they
    // reconnect to the new deployment), writes what is queued, gives the lease back and ends.
    generation: process.env.VERCEL_DEPLOYMENT_ID,
    onYield: () => {
      log("henosis function: a newer deployment asked for the store; this instance hands over");
      const done = () => process.exit(0);
      setTimeout(done, 8000).unref();
      (serving ? serving.close() : Promise.resolve()).then(done, done);
    },
  });
  const token = process.env.HENOSIS_TOKEN;
  const auth = authConfigFromEnv(process.env, token);
  const tenancy = tenancyFromEnv(
    process.env,
    auth.mode === "supabase" || auth.mode === "accounts" ? "workspaces" : "shared",
  );
  // Built-in accounts mail their codes through SMTP when it is configured; without it no
  // email is proven. The platform's edge is the one proxy whose x-forwarded-for is believed.
  const smtp = process.env.HENOSIS_SMTP_URL?.trim();
  const mailFrom = process.env.HENOSIS_MAIL_FROM?.trim();
  // The secret itself, a file that holds it or a command that prints it; a build whose file or
  // command fails stops here, with the reason, and serves nothing.
  const secrets = keysSecretsFrom(process.env);
  const keysSecret = secrets.current;
  // Web push needs the key pair in the environment here: this instance's disk is not kept.
  // A pair that does not fit turns push off and says so in the log; the deployment still serves.
  let vapid: ReturnType<typeof vapidFrom> = null;
  try {
    vapid = vapidFrom(process.env);
  } catch (err) {
    log(`henosis function: push is off. ${err instanceof Error ? err.message : String(err)}`);
  }
  const server = new HenosisServer({
    root,
    store,
    // The demo model; a workspace's real work runs on the key it connected, never on one of ours.
    model: new ScriptedModel(),
    envKey: false,
    keysSecret,
    keysSecretPrevious: secrets.previous,
    keysSecretSource: secrets.source,
    tenancy,
    // No tool that starts a process on this machine: an agent's command would run beside
    // every workspace's logs and the secret their keys are sealed with.
    tools: defaultTools().withoutHostTools(),
    token,
    auth,
    // The mailer proves an account's email, and mails a person what waits on them when no
    // device of theirs was reached (docs/30_notifications.md).
    ...(smtp && mailFrom
      ? { mail: { mailer: new SmtpMailer(parseSmtpUrl(smtp)), from: mailFrom } }
      : {}),
    vapid,
    pushHosts: pushHostsFromEnv(process.env),
    appUrl: process.env.HENOSIS_APP_URL?.trim() || undefined,
    trustProxy: trustProxyFromEnv(process.env, 1),
    limits: limitsFromEnv(process.env),
    metricsToken: process.env.HENOSIS_METRICS_TOKEN?.trim() || null,
    log,
  });
  server.attach(http, { wsPath: null, apiPrefix: API_PREFIX });
  attached = true;
  serving = server;
  log(
    `henosis function up (store ${kind}, auth ${auth.mode}, tenancy ${tenancy}, workspace keys ${keysSecret ? "on" : "off: set HENOSIS_KEYS_SECRET"})`,
  );
  return server;
}

/** The one server of this instance; a failed build is retried on the next request. */
function boot(): Promise<HenosisServer> {
  if (!booting)
    booting = build().catch((err: unknown) => {
      booting = null;
      throw err;
    });
  return booting;
}

/**
 * The path the person asked for. The rewrite carries it in `__path` for the case where the
 * runtime shows only the destination; when the original path is already there (`/api/me`,
 * `/api/server/api/me`) nothing changes except that the carrier parameter goes.
 */
function normalize(req: IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const carried = url.searchParams.get(PATH_PARAM);
  if (carried === null) return;
  url.searchParams.delete(PATH_PARAM);
  if (url.pathname === API_PREFIX || url.pathname === `${API_PREFIX}/`)
    url.pathname = carried.startsWith("/") ? carried : `/${carried}`;
  req.url = `${url.pathname}${url.search}`;
}

function fail(res: ServerResponse, err: unknown): void {
  res.writeHead(503, {
    "content-type": "application/json",
    // Another instance is serving (or this one could not start): a client tries again shortly.
    ...(err instanceof StoreBusyError ? { "retry-after": "2" } : {}),
  });
  res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
}

// A promise nobody caught is written down; it does not end the instance without a word.
process.on("unhandledRejection", (reason) => {
  log(
    `henosis function: unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
  );
});

/** The build, or "still loading" when it has not finished within the wait. */
function bootSoon(): Promise<"up" | "loading"> {
  let timer: NodeJS.Timeout | null = null;
  const late = new Promise<"loading">((resolve) => {
    timer = setTimeout(() => resolve("loading"), BOOT_WAIT_MS);
  });
  return Promise.race([boot().then(() => "up" as const), late]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Until the server is attached, a request waits a few seconds for the build and is then
// replayed to it; when the build takes longer (a large store) the request is answered "still
// loading, try again" and the build goes on. After that these listeners do nothing and the
// server's own take over.
http.on("request", (req: IncomingMessage, res: ServerResponse) => {
  normalize(req);
  if (attached) return;
  bootSoon().then(
    (state) => (state === "up" ? http.emit("request", req, res) : answerLoading(res)),
    (err: unknown) => fail(res, err),
  );
});
http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  normalize(req);
  if (attached) return;
  bootSoon().then(
    (state) =>
      state === "up" ? http.emit("upgrade", req, socket, head) : refuseUpgradeLoading(socket),
    () => socket.destroy(),
  );
});

export default http;
