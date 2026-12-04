# Hosting: one Vercel deployment

One Vercel project is the whole product: the landing page at `/`, the web app at `/app/`,
and the Henosis server running as a Vercel Function with its store on Supabase Postgres and
sign-in through Supabase Auth. Each company that signs in makes its own workspace and brings
its own model key ("Workspaces and keys" below). The same code runs locally exactly as before
(`henosis serve` on files, the dev token, the scripted model, one company's server); the
deployment only wires it differently.

## What runs where

| Path | What | Where it comes from |
| --- | --- | --- |
| `/` and the other files in `site/` | the landing page | `site/` copied to `out/` by `scripts/vercel-build.sh` |
| `/app/` | the web app (hash routes under it: `/app/#/p/…`) | `apps/web/dist` built with `HENOSIS_BASE=/app/`, copied to `out/app/` |
| `/ws` | the session websocket | rewritten to the function |
| `/api/*` | every JSON route (`/api/auth`, `/api/me`, `/api/health`, …) | rewritten to the function |
| `/api/server` | the function itself (`api/server.ts`) | Vercel's Node runtime |

`api/server.ts` at the repo root is the function: a module whose default export is a
`node:http` Server with a `ws` WebSocketServer attached (Vercel keeps the upgraded
connections pinned to the instance), with `export const config = { maxDuration: 300 }` so a
session's socket can stay open. It builds one `HenosisServer` per function instance, lazily
on the first request, and mounts it with `HenosisServer.attach(http, { wsPath: null,
apiPrefix: "/api/server" })`: the websocket is accepted on whatever path the rewrite
delivered, and the `/api/server` prefix is stripped before routing. `HenosisServer.listen`
(what `henosis serve` calls) is the same `attach` on a server of its own.

`vercel.json` holds the rewrites. `/ws` and `/api/:path*` go to `/api/server` with the
original path carried in a `__path` query parameter, which the function reads when the
runtime shows it only the destination and drops otherwise; `/api/server` itself is excluded
from the pattern, so it never rewrites to itself. `/app` redirects to `/app/`. The build
command is `scripts/vercel-build.sh`: `pnpm build` with `HENOSIS_BASE=/app/`, then `out/`
assembled from `site/` and `apps/web/dist`. The output directory is `out`.

**The landing page's card.** The page's canonical address, `og:url` and `og:image` are
written from the root (`/`, `/og.png`), since `site/index.html` does not know where it will
be served. The build puts the deployment's origin in front of the three, so a link pasted
into Slack or a card validator unfurls with the picture: `HENOSIS_SITE_URL` when it is set
(an origin, such as `https://henosis.example.com`), else the production domain Vercel names
in `VERCEL_PROJECT_PRODUCTION_URL`. Set `HENOSIS_SITE_URL` when the project has a custom
domain that is not its production domain. `site/og.html`, the source the card and the icon
are shot from, is left out of `out/`.

**The app under a base.** Vite's `base` is `HENOSIS_BASE` (`/` by default, so the dev server,
`pnpm e2e` and the Playwright smoke are unchanged). The service worker is registered at
`${BASE_URL}sw.js` and caches the shell relative to its own location; the manifest's
`start_url`, `scope` and icons are relative; the favicon and manifest links in `index.html`
are rewritten by Vite. The hash router does not change: `/app/#/p/billing/s/x` is the same
route as `/#/p/billing/s/x`. The app keeps calling `/ws` and `/api/...` on its own origin,
which is where the rewrites are.

## Environment variables

Set these on the Vercel project (Production, and Preview if previews should work):

| Variable | Value | Why |
| --- | --- | --- |
| `HENOSIS_STORE` | `postgres` | the store; unset or `file` keeps a file store under `HENOSIS_DIR` |
| `HENOSIS_DATABASE_URL` | the session pooler URL (see below) | `openLiveStore("postgres", …)` |
| `HENOSIS_DIR` | optional, `/tmp/henosis-store` by default | with `HENOSIS_STORE=postgres`, a copy of file contents on this instance's disk (the database holds them, see "What is kept where"); with a file store, the store itself |
| `HENOSIS_BOOT_WAIT_MS` | optional, `8000` by default | how long a request waits for a starting instance before it is answered "still loading" (see "Starts, stalls and outages") |
| `HENOSIS_AUTH` | `supabase`, or `accounts` | sign-in through Supabase Auth, or the server's own accounts with no outside service ("Built-in accounts" below; then the `SUPABASE_*` rows are not needed) |
| `SUPABASE_URL` | `https://<ref>.supabase.co` | the project; its JWKS is `<url>/auth/v1/.well-known/jwks.json` and its issuer `<url>/auth/v1` |
| `SUPABASE_ANON_KEY` | the project's anon (publishable) key | handed to the browser by `GET /api/auth` |
| `SUPABASE_JWT_SECRET` | optional | only for a project whose Auth still signs HS256 tokens with a shared secret; current projects sign ES256 and the JWKS is enough |
| `HENOSIS_TENANCY` | optional, `workspaces` by default under `HENOSIS_AUTH=supabase` and `accounts` (`shared` otherwise) | `workspaces`: each company makes its own workspace and sees only that. `shared`: the one-company server `henosis serve` is by default |
| `HENOSIS_KEYS_SECRET` | a long random string, 16 characters or more (`openssl rand -hex 32`) | seals the model key each workspace connects; without it no key can be connected and every workspace stays on the demo model. Keep it out of the database and its backups |
| `HENOSIS_AUTO_JOIN` | optional, `shared` tenancy only; `default:default:default:contributor` by default | where a verified person users.json does not know is placed (`org:team:project:role`, comma-separated); the org, team and project are created on first use. A server of workspaces ignores it: nobody is placed, people make or join a workspace |
| `HENOSIS_OFFLINE` | not set; `1` blocks every provider call | with it on, workspace keys are kept but not called, and every workspace runs the demo model. `0`, `false` and `no` mean off |
| `HENOSIS_TOKEN` | not set | the dev-mode shared token; only meaningful without `HENOSIS_AUTH=supabase` |
| `HENOSIS_MAX_TEAMS`, `HENOSIS_MAX_PROJECTS`, `HENOSIS_MAX_INVITES`, `HENOSIS_MAX_WORKSPACES_PER_PERSON`, `HENOSIS_MAX_CONNECTORS`, `HENOSIS_MAX_PERSONAL_CONNECTORS`, `HENOSIS_MAX_COUNCIL_MEMBERS` | optional | what a workspace and a person may hold ("Limits" below) |
| `HENOSIS_METRICS_TOKEN` | optional; a long random string | lets a scraper read `GET /api/metrics` ("Metrics and request ids" below). Without it the route does not exist on a server of workspaces |
| `HENOSIS_VAPID_PUBLIC_KEY`, `HENOSIS_VAPID_PRIVATE_KEY` | optional, both or neither; `henosis vapid` prints a pair | the key pair web push notices are signed with (`30_notifications.md`). Without it nothing reaches a browser while the app is closed, and Settings says so. The private key is a secret |
| `HENOSIS_VAPID_SUBJECT` | optional; `mailto:you@example.com` or an `https:` address | who a browser's push service may write to about this deployment's notices |
| `HENOSIS_APP_URL` | optional; where the app is served, such as `https://<domain>/app` | with it and `HENOSIS_SMTP_URL`, `HENOSIS_MAIL_FROM` ("Built-in accounts" below), a person with a proven address is mailed what waits on them when no device of theirs was reached |
| `HENOSIS_PUSH_HOSTS` | not set | push hosts allowed beside the four the browsers use; leave it unset |

The function reads no provider key. `ANTHROPIC_API_KEY` in the project's environment does
nothing here (`envKey: false` in `api/server.ts`); remove it if an earlier deployment set it.
The models a workspace runs on come from the key that workspace connected, and from nowhere
else.

`GET /api/health` reports what is active: `{ ok, model: "scripted" | "claude", store: "file" |
"postgres", auth: "dev" | "oidc" | "supabase" | "accounts", tenancy: "shared" | "workspaces", keys: true |
false, sessions, projects }`, so a deployment can be checked from outside. `model` is the
server's own model, which is what a workspace without a key runs on: `scripted` for the
hosted function. `keys` says whether workspaces can connect a key here (the server has a
secret to seal them with). A server of workspaces lists no `sessions` and no `projects`: both
are empty arrays, since the route is open to anyone.

## Workspaces and keys

**Making a workspace.** A person signs in with the emailed code and, being in no workspace
yet, is asked for one: a name for their company. The server makes an org with that name, a
first team called General and a first project called Main, and the person is its admin. Ids
are made from the name and are unique on the server. One person can make five workspaces
(`HENOSIS_MAX_WORKSPACES_PER_PERSON`).

**Bringing people in.** An admin makes an invitation link in Settings, Workspace, and sends
it themselves; the link is `/app/#/join/<token>`. The token is shown once, when the link is
made, and only its SHA-256 hash is stored. A link works for 14 days. Addressed to an email,
it works once and only for a person signed in with that address; left open, anyone who has it
can join until it expires or the admin withdraws it. The person who opens it sees which
workspace it leads to and who invited them, and joins on one press. Admins change a person's
role (admin or member), remove people, and add teams and projects; a member can leave; a
workspace keeps at least one admin.

**Teams and leads.** An admin places people in teams and names each team's lead, and a lead
places people in their own team (Settings, Workspace, "Teams and leads";
`07_security_and_compliance.md`, "Teams and leads"). A team that has members is worked in by
them and read by everyone else in the workspace; a team nobody was placed in stays open to
the whole workspace, so a small company changes nothing. The list of people is searched and
paged, so it is the same card for twelve people and for three hundred.

**When the only admin is gone.** A workspace with one admin and three or more people is asked
in Settings to name a second. If it is too late for that, whoever runs the server makes a
person an admin from the command line, beside the running server:

```
henosis workspace admin <workspace id> <email or user id> [--dir ./store] [--store postgres]
```

The command checks that the workspace and the person exist and writes one document of its
own (`admin-grants`); it never writes the people or the workspaces themselves. The running
server takes the grant in within a few seconds (a stopped one, when it starts), makes the
person an admin, writes a row of the workspace's audit trail by "Operator", and tells the
person and the workspace's admins. The person is named by their user id or by the address
their account holds; someone who has never signed in is not known yet. The command can also
bring in a person who was not in the workspace, which is what a workspace with nobody left
needs. On the hosted function, run it from any machine that can reach the database, with
`--store postgres` and `HENOSIS_DATABASE_URL`.

**Isolation.** Membership decides everything a person can see. Every HTTP route and every
websocket join and subscription checks it, and a workspace answers anyone outside it with 404,
as if it did not exist. A session is opened by its id, so a session id that already lives in
another project is refused. Every route except `/api/auth` and `/api/health` needs a signed-in
person. The rules are listed in `07_security_and_compliance.md`, "Tenancy and model keys".

**Connecting the key.** The hosted service has no provider key of its own. In Settings,
Workspace, an admin pastes a key for Anthropic, OpenAI, Google Gemini, or the workspace's own
OpenAI-compatible endpoint, one provider or several (`07_security_and_compliance.md`,
"Tenancy and model keys", says what each is, and where a custom endpoint may point: here,
`https` on the public internet only). The server then:

1. checks it with the provider by listing models with it, which spends no tokens; a key
   the provider refuses is not stored, and neither is one that could not be checked because
   the provider could not be reached;
2. seals it with AES-256-GCM under a key derived with HKDF-SHA256 from `HENOSIS_KEYS_SECRET`
   and the workspace id, with the workspace id and the provider bound in as associated data,
   so one workspace's sealed key does not open as another's;
3. writes the sealed key to the `keys` document of the store (the `docs` table in Postgres,
   `keys.json` in a folder store), beside its last four characters, who connected it and
   when;
4. never answers it again. `GET /api/workspaces/:org/model` and every other route show the
   last four characters, who connected it, when, and whether the provider last accepted it.

**Running on it.** From the next turn the workspace's session agents and the member models
of its councils run on its keys. The admin picks each provider's default model from the
models that provider lists for the key, and which connected provider is the workspace's
default; an agent profile that names another connected provider or another model runs on
that one. Usage is billed by each provider to its key's owner, not by Henosis. A workspace
without a key runs the scripted demo model, which only acts out a session, and the app says
so in a line under the top row, with "Connect your key" for an admin.

**When the key stops working.** If a provider refuses its key in the middle of a turn, the
server remembers it, Settings shows "Refused by" and the provider's name, and the turn ends
with a sentence the team can act on: an admin can replace the key in Settings, Workspace. An
admin can check a key again, replace it, or disconnect it; disconnecting the last one returns
the workspace to the demo model.

**The secret.** The sealed keys are in the database; `HENOSIS_KEYS_SECRET` is in the Vercel
project's environment and nowhere else. A copy of the database without the secret opens no
key. Rotating the secret means every workspace connects its key again: a key sealed under the
old secret no longer opens, and its workspace runs the demo model until an admin replaces it.

**Self-hosted.** `henosis serve` is a `shared` server unless `HENOSIS_TENANCY=workspaces` says
otherwise: it makes no workspaces, and its org, teams and projects are set by whoever runs it.
The org admin in `users.json` connects a key in Settings the same way. When
`HENOSIS_KEYS_SECRET` is unset and the store is a folder, the server keeps a random secret
beside it in `keys.secret` (mode 600); with `--store postgres` the variable must be set.
`--model claude` with the operator's own `ANTHROPIC_API_KEY` still works there, and is what a
workspace without a key of its own then runs on.

## Pointing the deployment at a fresh Supabase project

1. In the project's SQL editor, run `scripts/supabase-setup.sql` with `:password` replaced by
   the password the server will connect with. It creates the `henosis` schema, the store's
   tables (`branches`, `events`, `docs`, `blobs`, `leases`, exactly as
   `PostgresStore.ensureSchema()` creates them), and the login role `henosis_app` with
   `search_path = henosis, public` and grants on the schema and its present and future
   tables. The store's table names are unqualified, so the search path is what puts them in
   that schema; `ensureSchema()` runs `create table if not exists` (and `alter table ... add
   column if not exists` for a column added since) on every start and creates no schema and
   no extension. A database made by an earlier version needs nothing run by hand: the next
   start adds the `blobs` table and the `version` column of `docs`.
2. Set `HENOSIS_DATABASE_URL` to the session pooler URL from the project's connection
   settings, with that role: `postgresql://henosis_app.<ref>:<password>@<pooler-host>:5432/postgres`
   (the pooler's session mode; the server holds one pool and runs transactions on it).
3. Set `HENOSIS_STORE=postgres`, `HENOSIS_AUTH=supabase`, `SUPABASE_URL` and
   `SUPABASE_ANON_KEY` (project settings, API), and `HENOSIS_KEYS_SECRET` to a long random
   string so workspaces can connect their keys. No provider key is set here.
4. In Supabase Auth, enable the email provider; magic links and codes are on by default. The
   app sends a six-digit code and the person types it in; the link in the same mail works
   too and comes back to `/app/`. Add the deployment's `https://<host>/app/` to the Auth
   redirect allow-list.
5. Redeploy. `GET /api/health` should say `store: "postgres", auth: "supabase", tenancy:
   "workspaces", keys: true`. A new sign-up is in no workspace, so the app asks them to make
   one; they become its admin, its first project runs the demo model, and they connect the
   workspace's key in Settings, Workspace, when real sessions should run.

Locally the same works with `HENOSIS_AUTH=supabase SUPABASE_URL=… SUPABASE_ANON_KEY=… pnpm
serve` (and `--store postgres`), which is `henosis serve` with the supabase identity mode.
That server is `shared` by default, so a new sign-up is placed by `HENOSIS_AUTO_JOIN`; add
`HENOSIS_TENANCY=workspaces` for the hosted behaviour.

## Sign-in

`packages/server/src/auth.ts`, mode `supabase`: the web app (`apps/web/src/supabase.ts`,
`views/SupabaseSignIn.tsx`) creates a supabase-js client from what `/api/auth` says, sends a
one-time code with `signInWithOtp`, verifies it with `verifyOtp`, and keeps the access token
as the identity (provider `supabase`, expiry from the JWT), the way the ID token is kept in
oidc mode: sent on every websocket `join` and HTTP request. supabase-js refreshes the token
and reports through `onAuthStateChange`; Sign out calls `signOut`. The library is imported
lazily, so a dev-mode server's bundle does not carry it. The server verifies the token with
jose against the project's JWKS (ES256), or against `SUPABASE_JWT_SECRET` when the token says
HS256 and a secret is set; issuer `<url>/auth/v1`, audience `authenticated`. The user id is
`sub`, the name `user_metadata.full_name`, then `.name`, then the email. On a server of
workspaces a person the server does not know is placed nowhere: they make a workspace or
open an invitation. On a `shared` server such a person is given the memberships
`HENOSIS_AUTO_JOIN` names (reusing `mergeSsoUser`), so a new sign-up lands in a working team
with a demo project; a person users.json knows keeps what the file says.

**What the server asks of a token.** An address is the person's only when the token shows
they proved it: `email_verified` in the user or app metadata, or a session that began with a
code or a link sent to the address (`amr`: `otp`, `magiclink`, `invite`, `recovery`). An
address nobody confirmed names nobody, so an invitation "for this address alone" cannot be
taken by typing the address at sign-up. A token that says `is_anonymous` is refused. The
server enforces both whatever the project's settings are; set them to match all the same,
in the Supabase dashboard under Authentication:

- Sign In / Providers, Email: **Confirm email** on (a person without a confirmed address
  gets no session).
- Sign In / Providers: **Allow anonymous sign-ins** off.

In oidc mode the same holds for the provider's `email_verified` claim: without it the address
is not used (the user id still is).

**No commands on the host.** On a server of workspaces an agent has no tool that starts a
process on the machine the server runs on: `shell.run` is not registered
(`ToolRegistry.withoutHostTools`, applied by `api/server.ts` and again by the server itself
whenever tenancy is `workspaces`). A command there would run beside every workspace's logs,
the database password and `HENOSIS_KEYS_SECRET`. The demo model says so in its summary
("This server runs no commands, so the tests were not run."). `henosis serve` for one
organisation keeps the shell, behind its approval, with none of the server's environment
passed to the command and no path outside the scratch copy of the workspace.

## Built-in accounts

`HENOSIS_AUTH=accounts` makes the server keep its own people: an email, a name and a
password, nothing outside it. It is the mode to use when there is no identity provider to
lean on. A hosted or a self-hosted server signs people in the moment it starts
(`packages/server/src/accounts.ts`, `accountsApi.ts`; in the browser `apps/web/src/accounts.ts`
and `views/AccountSignIn.tsx`).

| Variable | Value | Why |
| --- | --- | --- |
| `HENOSIS_AUTH` | `accounts` | built-in accounts |
| `HENOSIS_TENANCY` | optional; `workspaces` by default on the hosted function, `shared` under `henosis serve` | as everywhere: `workspaces` is a server of separate companies |
| `HENOSIS_SIGNUP` | optional, `open` by default; `closed` | `closed`: a new account can be made only by someone holding an open invitation link (for their address, when the invitation names one) |
| `HENOSIS_TRUST_PROXY` | optional; `1` by default on the hosted function, `0` under `henosis serve` | how many proxies in front of the server write `x-forwarded-for`. Set it to `1` behind one reverse proxy; leave it `0` when clients connect directly |
| `HENOSIS_SMTP_URL`, `HENOSIS_MAIL_FROM` | optional, both or neither: `smtp://user:pass@host:587`, `Henosis <no-reply@example.com>` | with both, emails are proven and passwords reset by a mailed code |
| `HENOSIS_AUTO_JOIN` | optional, `shared` tenancy only | where a new account lands on a one-organisation server, as under Supabase sign-in |

**What a person does.** Create account (name, email, password) or Sign in, on one form.
Settings, Account: change the name, change the password (the current one is asked for again;
every other session ends), Sign out everywhere. An invitation link opened signed out keeps its
place: the person signs in or creates an account and lands back on the invitation.

**What is stored**, as documents of the store (a folder or Postgres alike):

- `accounts`: per account an opaque id (`u_` and 20 hex characters; never the email), the
  email trimmed and lower-cased (one account each), the name, the password as
  `scrypt$N$r$p$salt$hash` (a random 16-byte salt per account, N = 2^15, r = 8, p = 1; the
  parameters sit beside the hash, so the cost can be raised and an older hash is rewritten
  at its owner's next sign-in), whether the email was proven, and the SHA-256 of a pending
  six-digit code.
- `account-sessions`: per session the SHA-256 of its token, the account, when it was made
  and last used, and when it ends. A token is 32 random bytes, answered once at sign-in; it
  ends thirty days after its last use, on Sign out, and (all of an account's) on Sign out
  everywhere or a password reset. An account holds ten sessions at most; an eleventh ends
  the one used longest ago. When sessions end the sockets opened with them are closed.
- `account-resets`: the SHA-256 of one-time reset links (below).

No password, hash, code or token is logged or answered, except the token once.

**Rules and limits.** A password is 10 to 200 characters and is not the email. A wrong
password and an email nobody has get one answer, "That email and password do not match.",
in the same time. Sign-up says when an email already has an account, and reveals nothing
else. Counted in the serving process: 30 sign-in attempts from one client address and 20 on
one email in fifteen minutes; after three wrong passwords for an email from an address a
wait that doubles from five seconds to fifteen minutes; 20 sign-ups from one address an
hour; 5000 accounts; four passwords hashed at once. An IPv6 address is counted by its /64.

**The client address.** The limits count the socket's own address unless
`HENOSIS_TRUST_PROXY` says how many proxies stand in front; then it is the entry that many
from the right of `x-forwarded-for`, the one the outermost trusted proxy wrote. What a client
puts in that header itself is never read. Behind a reverse proxy with the setting left at
`0`, every person shares the proxy's address and its allowance.

**Without a mailer, nothing is proven.** Nobody has shown they hold their address, so the
server names no address for anyone: the sign-in page says nothing about codes, members are
listed without an email, an invitation made "for this address alone" is refused for
everyone as it is for any unproven address (Settings does not offer to make one), and open
invitation links work. With `HENOSIS_SMTP_URL` and `HENOSIS_MAIL_FROM` set, sign-up mails a
six-digit code (kept as a hash, fifteen minutes, five tries); the person is asked for it on
the home page and in Settings and can work meanwhile, and their address counts once it is
entered. Changing the email of an account is not built yet.

**A lost password.** With a mailer: "Forgot your password?" mails a code, and the code with a
new password sets it; the answer is the same whether or not the email has an account.
Without one the page says "Ask whoever runs this server to reset it." and the operator runs

```
henosis account reset <email> [--dir ./store | --store postgres --database-url URL] [--app-url https://henosis.example.com/app]
```

which prints a link (`<app-url>/#/reset/<token>`) that sets a new password once, within the
hour. The command writes only `account-resets`, beside a running server. Either way a reset
ends every session of the account. A workspace admin cannot reset another person's password
in this version.

## What the database store promises

`packages/server/src/store/mirror.ts` keeps every log and document in memory and writes
through to Postgres on a queue. Four things hold for that queue.

- **Nothing is told before it is stored.** A websocket message and the answer to a request
  that changes something leave the server only once every write made so far is in the
  database (`store/outbox.ts`). A process that is killed loses only what nobody was told.
  The cost is a wait: a session flushes its events 20 ms after the first of a burst, so a
  single note comes back in about 23 ms on a local database, where it used to come back in
  under a millisecond without being stored. A burst does not pay it per event: everything
  waiting when the database is free goes as one batch with one commit, and 200 notes sent
  at once came back in 77 ms.
- **No document write is lost.** Each row of `docs` has a `version` that goes up by one with
  every write. Before a write the server still reads again what another process may have
  changed (`MirrorStore.refreshDocs`), but it asks for versions only, reads the documents
  whose version moved, and never replaces a document that has a write of its own on the
  way. A hundred people accepting one invitation at once are all members afterwards.
- **A database that goes away is waited for.** The pool's errors are handled, so a restart
  or a failover of the database does not end the server. A write that could not reach the
  database is tried again, 100 ms later, then 200, up to every 5 seconds, for as long as it
  takes. Meanwhile every request, `/api/health` included, is answered 503 with
  `Retry-After: 2` and `{"ok": false, "database": "away", "error": "The database is not
  answering. Try again in a moment."}`, and nothing is sent on a socket. When the database
  answers, the queue is written and the same process carries on. A request that was waiting
  for its change to be stored is answered 503 after 10 seconds; the change is kept and
  written when the database is back, so asking again is safe for everything the app sends.
- **A write the database refuses stops the server.** Another process's event in the way
  (a conflict), or an error the database answered three times, means memory holds more than
  the database does. The process ends, as it does when it loses the lease, and the next one
  loads the database as it is.

## Starts, stalls and outages

- `henosis serve` opens its port before it reads the store. Until the store is loaded every
  request is answered 503 with `Retry-After: 2` and `{"ok": false, "loading": true, "error":
  "The server is still loading. Try again in a moment."}`; `/api/health` says the same, and
  a websocket upgrade is refused with 503. A load balancer or a health check sees a server
  that is starting, not one that is gone.
- The hosted function builds its server on the first request. A request waits up to
  `HENOSIS_BOOT_WAIT_MS` (8 seconds) for that, which covers a small store; past it the request
  is answered "still loading" as above while the build goes on, instead of being held until
  the platform ends it at 300 seconds.
- A start reads the logs a hundred to a round trip, every document in one read, and file
  contents a hundred to a read.

## What is kept where

With `HENOSIS_STORE=postgres` (and `henosis serve --store postgres`) the database holds
everything a person would miss:

| What | Where | Notes |
| --- | --- | --- |
| Session, ledger, memory and chat logs | `events`, `branches` | one row per event |
| File contents (every version a session wrote) | `blobs (scope, hash, content)` | `scope` is the session; removed with the session. One version holds at most 8 MB of UTF-8 text: a larger write is refused with "This file is too large to keep: one version holds at most 8 MB." |
| Each person's inbox | `docs`, one document per person named `inbox-<hash of their id>` | the newest 200 items per person |
| Each person's devices, quiet hours and mail switch | `docs`, one document per person named `devices-<hash of their id>` | ten devices a person at most (`30_notifications.md`) |
| Notices waiting to be sent | `docs`, document `push-queue` | what was queued before a restart is sent after it; given up after a day |
| Saved searches | `docs`, document `searches` | |
| Tokens per person per day | `docs`, document `usage-days` | fourteen days |
| Recorded audit rows (an admin's acts, exports, deletes, desk answers, guard screens) | `docs`, documents `audit-rows.<workspace>.<n>` | 500 rows to a document, added to and never dropped (`26_governance.md`) |
| People a single sign-on token named | `docs`, documents `sso-users.<xx>` | under `oidc` only: names and what their directory groups gave them, so a restart keeps them |
| Admin grants from the command line | `docs`, document `admin-grants` | written by `henosis workspace admin`, emptied by the server once applied |
| A workspace's teams and projects, its people and its invitations (a server of workspaces) | `docs`, documents `org.<workspace>`, `people.<workspace>.<0-f>`, `invites.<workspace>` | one workspace's change writes one or two of them; see "A document per workspace" below |
| The lifetime of what waits, and when each waiting request began | `docs`, documents `lifetime.<workspace>` | only for a workspace that set one (`26_governance.md`, "A lifetime for what waits") |
| Sealed keys, policy and the rest | `docs` | as before |

`HENOSIS_DIR` then holds only a copy of file contents, written as sessions open, for the
parts of the server that read the disk. An instance that starts with an empty folder is given
every version back from the database. A server that kept file contents, `searches.json` and
`usage-days.json` on its own disk before this (any `--store postgres` server of an earlier
version) hands them to the database the first time it starts with the same `--dir`: file
contents as each session opens, the two documents when the database has none yet. A file
version larger than 8 MB written before the limit stays on that disk and the log says so.

A folder store (`henosis serve` without `--store`) is unchanged: file contents under
`sessions/<id>/blobs/`, `searches.json` and `usage-days.json` in the store folder. The inbox
is new there too: `inbox-<hash>.json` beside them, one per person, so it survives a restart.

`henosis migrate` copies logs and documents (the inbox, saved searches and usage days are
documents). It does not copy file contents: start the server on the database once with the
old folder as `--dir`, and they are taken in as described above.

## Limits

How much one workspace and one person may hold is the server's to set. Each limit is an
option of `HenosisServer` (`limits`) with an environment variable; a value that is not a
whole number of 1 or more stops the server at start with the variable named.

| Variable | Default | What it limits |
| --- | --- | --- |
| `HENOSIS_MAX_TEAMS` | 200 | teams in one workspace |
| `HENOSIS_MAX_PROJECTS` | 1000 | projects in one workspace |
| `HENOSIS_MAX_INVITES` | 500 | invitations one workspace keeps open at once |
| `HENOSIS_MAX_WORKSPACES_PER_PERSON` | 5 | workspaces one person may make |
| `HENOSIS_MAX_CONNECTORS` | 100 | connectors a workspace holds for everyone |
| `HENOSIS_MAX_PERSONAL_CONNECTORS` | 5 | connectors one person holds of their own in a workspace |
| `HENOSIS_MAX_COUNCIL_MEMBERS` | 8 | member models one council convenes (24 at most) |

Teams, projects and invitations were 50, 200 and 100. They were that low while a first page
opened every project and a refresh read every document whole; neither is so now
(`17_performance.md`), so the defaults are what a company of a few hundred needs with room to
spare. Connectors were 40 for the whole workspace with people's own counted in, so the
fortieth person to add their own tracker was refused; a person's own connectors now count
against that person alone. A council stays at 8 by default because every member is a model
call in every round, on the workspace's own key.

A refusal at a limit says the limit and what to do: "A workspace holds 200 teams and this one
is full. Whoever runs the server can raise the limit (HENOSIS_MAX_TEAMS)." "One person holds
5 connectors of their own in a workspace. Remove one of yours first, or ask an admin to add
it for everyone." "A council holds at most 8 member models and this one names 9. Take one out
and convene again."

### A document per workspace

A server of workspaces (`HENOSIS_TENANCY=workspaces`) keeps a workspace's teams and
projects, its people and its invitations in documents of its own, on a folder and on
Postgres alike:

| Document | Holds |
| --- | --- |
| `org.<workspace>` | the workspace: its name, who made it and when, its teams and their projects |
| `people.<workspace>.<0-f>` | its people, in sixteen documents by the first hex digit of the SHA-256 of the person's id. A row is who the person is (name, address, their own agent) and what they are in this workspace: their role, their teams, their projects. A person in two workspaces has a row in each |
| `invites.<workspace>` | its invitations (the hash of each token, never the token) and who was taken out of it and when |
| `people-other.<00-ff>` | people who are in no workspace yet, and any membership that names a workspace, team or project the server does not know, so nothing a row held is dropped |
| `orgs` | `{"split":1,"orgs":[]}`: the mark that the store is in this shape, and the group mapping (`sso`) when there is one |
| `agents.<workspace>` | its shared team agents |
| `agents` | `{"split":1,"agents":[...]}`: the mark, and the rows that are no workspace's (a person's own agent where the server has no row for the person) |

A workspace id the server made is used in the document's name as it is. An id somebody wrote
by hand that a document name cannot hold is named `_` and sixteen hex digits of its hash;
the id itself is inside the document.

**The move.** A store from before this has one `orgs`, one `users` and one `invites`
document. The first time a server of workspaces starts on it, it writes the documents above,
then the mark on `orgs`, then empties `users` and `invites` (`{"split":1,...}`). Nothing else
is needed: no command, no setting. A server stopped before the mark was written finds the
old documents whole and moves them again from the start. Once moved, a store stays moved: a
server or a command that reads it without saying its tenancy (`henosis workspace admin`)
reads the new shape by the mark. An older build of the server does not know the mark and
would start as if the store held no workspace: restore the backup taken before the upgrade
to go back, do not start an older build on a moved store.

**One organisation** (`shared`, the default of `henosis serve`) is not moved and never
writes these documents: `orgs.json` and `users.json` stay whole and pretty, and an operator
who edits them by hand is read as before.

The shared team agents move the same way and at the same moment: each workspace's document
is written first and the mark on `agents` last, a move stopped half way starts again from
`agents`, and one organisation keeps `agents.json` whole. A store that never had an `agents`
document is marked when the first shared agent is saved.

**Finding what changed.** On Postgres every write of a document takes the next number of
one counter (the row of `docs_head`) in the write's own transaction, and the document keeps
it (`docs.seq`). A second process asks for the documents with a number above the last one
it saw, so a look reads as many rows as changed, not one per document. The counter's row is
locked for the length of the write, so numbers are taken in the order writes are stored and
a look cannot pass over one that is still on its way. Every few minutes a look still asks
for every version, which is what finds a write made by a build from before the numbers. An
idle server looks every five seconds, so a key rotation or an admin grant an operator's
command left is taken in without waiting for somebody's request.

## Metrics and request ids

`GET /api/metrics` answers the Prometheus text format (`packages/server/src/metrics.ts`):

| Metric | What it is |
| --- | --- |
| `process_resident_memory_bytes`, `henosis_heap_used_bytes`, `henosis_uptime_seconds` | the process |
| `henosis_event_loop_delay_seconds{stat="mean"\|"max"}` | how long the one thread kept work waiting since the last scrape |
| `henosis_open_sockets`, `henosis_hosted_sessions`, `henosis_open_projects` | what is held in memory now |
| `henosis_events_appended_total{log}` | events appended since start, for `session`, `ledger` and `chat` |
| `henosis_model_calls_total{provider}`, `henosis_model_tokens_total{provider,direction}` | model calls answered and their tokens (`input`, `output`, `cache_read`, `cache_write`) |
| `henosis_store_queue_depth` | writes waiting to reach the database; 0 on a folder store |
| `henosis_database_away` | 1 while the database is not answering |
| `henosis_http_requests_total{class,method,status}` | requests answered |
| `henosis_http_request_duration_seconds{class}` | a histogram of how long they took |

No label names a workspace, a person, a session or a path. A route class is the word after
`/api/` from a fixed list (`projects`, `governance`, `workspaces` and so on); anything else is
`other`. Counters start at zero with the process.

**Who reads it.** The numbers are of the whole server, so on a server of workspaces no
workspace's admin is shown them: the route answers only a request that carries the operator's
token, `Authorization: Bearer <HENOSIS_METRICS_TOKEN>`, and without that variable set the
route does not exist (404). On a one-organisation server an admin of the organisation reads
it signed in, and the token works there too. With the token the route answers before the
store is asked anything, so it still answers while the database is away, which is when the
gauge that says so matters.

```
scrape_configs:
  - job_name: henosis
    metrics_path: /api/metrics
    authorization: { credentials: <HENOSIS_METRICS_TOKEN> }
    static_configs: [{ targets: ["henosis.example.com"] }]
```

**Request ids.** Every response carries `x-request-id`, and every line the server logs while
it answers that request ends with `req=<id>`: `workspaces: ana made acme req=5f0c2a9e41d7b3aa`.
A caller's own `x-request-id` is kept when it is 8 to 64 letters, digits, dots, dashes or
underscores, so a trace that starts at a load balancer runs through; anything else is
replaced. Lines that belong to no request (a timer's sweep, a turn that runs after its
request was answered) carry none. There are no traces and no structured log format: a line
is text.

## Known limits (a demo-grade deployment)

- **One instance serves the store.** A `HenosisServer` folds every log in memory and writes
  through to Postgres; that is sound only while one process writes the database. So the
  process that opens a database takes its lease first (`packages/server/src/store/lease.ts`,
  a row in `leases`), keeps it while it serves, and gives it back when it closes. A second
  instance that starts meanwhile (a cold start beside a busy one, another region) does not
  open the store: it answers 503 with `Retry-After` until the first is gone, then takes the
  lease and loads the database as it then is. An instance that was frozen past its lease
  (15 seconds without a renewal) and finds another has taken over ends its process, since
  what it holds in memory is older than the database. A deployment does not wait for the old
  one's sockets to close: the new deployment's instance leaves a note beside the lease naming
  its build (`VERCEL_DEPLOYMENT_ID`), the old instance reads it before its next renewal, closes
  its clients (they reconnect to the new deployment), writes what is queued, gives the lease
  back and ends, all within a few seconds. Two instances of one deployment never ask each
  other, and `henosis serve` names no build, so it neither asks nor hands over. Beneath the lease the store itself
  refuses to replace what another writer stored: an append never overwrites a different
  event at the same place, and a log is created only where none of that id exists, so a
  session id one workspace holds is not taken over through another instance. The documents
  (orgs, users, agents, invitations, the sealed keys) are still checked against the database
  before every write and before a change that waited on its body or on the provider
  (`MirrorStore.refreshDocs`): their versions are read, and only a document another process
  changed is read whole. `henosis serve --store postgres` holds the same lease;
  `henosis digest` reads beside it without one. The lease is counted on the database's
  clock, and every write of a server checks the lease row in its own transaction, so a
  server that lost the lease writes nothing more (`postgresStore.ts`, `fence`). The
  production shape is one long-lived `henosis serve --store postgres` process, with a second
  one beside it as a standby when the company wants a takeover measured in seconds
  (`henosis serve --standby`, `docs/28_private_cloud.md`, "Standby"); the Vercel function is
  fine for a small team and for demos.
- **The whole store is in memory.** File contents included: a start reads every log,
  document and file version from Postgres, and memory grows with the database. Reading on
  demand is the next step.
- **Push subscriptions and the inbox are whole documents.** An inbox is rewritten whole when
  it changes (at most 200 items), and every refresh lists one version per person.
- **When a file version was stored** (`storedAt` in the Work panel) comes from the copy on
  this instance's disk, so on a replaced instance it is the time the copy was made.
- **Function duration.** A session's socket closes when the function's `maxDuration` (300 s)
  runs out; the client re-dials and rejoins from the last event it holds (`sinceSeq`), as it
  does on any drop. Long agent turns keep running only while something keeps the instance
  alive.
- **Cold starts.** The first request after an idle period loads every log from Postgres
  (`MirrorStore.open`). A request waits 8 seconds for that and is then answered "still
  loading" with `Retry-After` until it is done ("Starts, stalls and outages"). Folding the
  logs is linear in their length: a workspace of 1,238 sessions and 190,000 events (fourteen
  months of a twelve-person company) is loaded and has answered its first page in 13
  seconds, where it took 14 minutes on the same machine.
- **Magic links.** The link in the email returns to `/app/` with the session in the URL
  fragment, which supabase-js reads before the router does; the code is the primary path
  because the link opens in whatever browser the mail client picks.

## Proving the deployment

Every CI run proves the hosted deployment is wired front to back (`.github/workflows/ci.yml`,
job `live`, after the `browser` job; `HENOSIS_LIVE_URL` names the deployment):

- `scripts/live-check.mjs` (Node, `ws` only) checks `GET /api/health` reports `ok`, `store`
  and `auth`; `GET /api/auth` says `supabase` with a project `url` and `anonKey` (or `dev`
  with `tokenRequired`, for a local pair); `GET /app/` is the app shell with its scripts
  under `/app/assets/`; `GET /` is the landing page with its hero sentence; and a websocket
  `join` on `/ws` with no token is answered with the `unauthorized…` error the web client
  treats as final, which proves the rewrite, the function and the websocket upgrade in one
  go. One line per check; any failure exits non-zero with a `FAIL` line.
- `apps/web/test/live.spec.ts` (`pnpm --filter @henosis/web run smoke:live`, config
  `apps/web/playwright.live.config.ts`, no local servers) loads `/app/` in Chromium, waits
  for the sign-in card the backend's `/api/auth` asks for (the email field and "Send a
  code"; the dev form for a local pair), asserts the console logged no errors while the app
  loaded, and loads `/` for the hero sentence. Without `HENOSIS_LIVE_URL` the spec skips
  itself, and the ordinary smoke config ignores it.

Both run against a local pair too: `henosis serve` on one port and `out/` (built with
`HENOSIS_BASE=/app/ bash scripts/vercel-build.sh`) served with `vercel.json`'s rewrites in
front of it, then `HENOSIS_LIVE_URL=http://127.0.0.1:<port>`.
