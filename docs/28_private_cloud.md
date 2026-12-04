# Running Henosis on your own machines

A company that will not put its sessions on someone else's service runs the whole product
itself: its machines, its database, its sign-in, its model keys. This page is the container
packaging for that. It is the same code the hosted deployment runs (`docs/20_hosting.md`),
with nothing calling home: the server reaches the database it is given, the model providers
whose keys people connect, the hosts an admin allows agents to reach (`docs/21_network_and_guard.md`),
and nothing else.

## What is in the box

| File | What it is |
| --- | --- |
| `Dockerfile`, target `server` | the Henosis server (`henosis serve`), port 7700, running as the unprivileged `node` user, state under `/data` or in Postgres |
| `Dockerfile`, target `web` | the landing page and the web app as files behind Caddy, which also passes `/ws` and `/api/*` to the server |
| `deploy/compose.yaml` | the two images and a Postgres database on one machine, and with the `standby` profile a second server that takes over when the first is gone |
| `deploy/Caddyfile` | the web front's routes, the same ones `vercel.json` gives the hosted deployment |
| `deploy/.env.example` | the settings to fill in |

## One machine, with Docker Compose

```
cp deploy/.env.example deploy/.env
# fill in POSTGRES_PASSWORD (openssl rand -hex 24) and HENOSIS_KEYS_SECRET (openssl rand -hex 32)
docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build
```

Then open `http://localhost:8080/app/`. The first person creates an account and a workspace
and is its admin; they invite the rest from Settings. Agents run on the scripted demo model
until an admin connects a model key in Settings, Workspace (`docs/20_hosting.md`, "Workspaces
and keys").

`GET /api/health` on the same port answers what is running: the store, the sign-in mode,
whether keys can be connected. `GET /api/ready` answers 200 only from a server that is
serving (see "Standby").

### Settings

`deploy/.env` holds them; `deploy/compose.yaml` passes them on.

| Variable | Value | Why |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | required; letters and digits | the database's password. It is written into the database URL, so no characters a URL would need escaped |
| `HENOSIS_KEYS_SECRET` | required; 16 characters or more | seals the model keys and connector credentials people connect. Keep a copy outside the database and its backups: a restored database without this secret cannot open its keys |
| `HENOSIS_KEYS_SECRET_FILE`, `HENOSIS_KEYS_SECRET_COMMAND` | in place of `HENOSIS_KEYS_SECRET`; exactly one of the three | the same secret from a mounted file, or from a command that prints it (your secrets manager's or key-management service's own tool; run without a shell, ten seconds at most unless `HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT` says). A file or a command that fails stops the server before it opens its port. In `deploy/compose.yaml`, replace the `HENOSIS_KEYS_SECRET` line (`docs/07_security_and_compliance.md`, "The sealing key") |
| `HENOSIS_KEYS_SECRET_HOST_FILE` | optional, with `HENOSIS_KEYS_SECRET_FILE=/run/secrets/henosis_keys_secret` and an empty `HENOSIS_KEYS_SECRET` | the file form with a compose secret: the file on this machine that holds the secret (one line; readable by you alone). `deploy/compose.yaml` mounts it read-only into the server and the standby at `/run/secrets/henosis_keys_secret`, so the secret is in neither `deploy/.env` nor the container's environment. The compose file sets `HENOSIS_KEYS_SECRET_REQUIRED=1`: a server with none of the three forms says so and ends, where it would otherwise start with nothing to seal with |
| `HENOSIS_KEYS_SECRET_PREVIOUS` (or `..._PREVIOUS_FILE`, `..._PREVIOUS_COMMAND`) | optional; only while the secret is being changed | the secret from before the change: what it sealed still opens until `henosis keys rotate` has sealed it again ("Operator commands" below) |
| `HENOSIS_HTTP_PORT` | `8080` by default | the port the web front answers on |
| `HENOSIS_SIGNUP` | `open` by default; `closed` | `closed`: a new account needs an invitation link. Start `open`, make the first account, then set `closed` and run `up -d` again |
| `HENOSIS_TENANCY` | `workspaces` by default; `shared` | `workspaces`: each group makes its own workspace and sees only that. `shared`: one organisation for everyone on the server, with people placed by `users.json` or `HENOSIS_AUTO_JOIN` |
| `HENOSIS_AUTH` | `accounts` by default; `oidc` | `accounts`: the server's own accounts, an email and a password, nothing outside. `oidc`: sign-in through your identity provider, with the next row |
| `HENOSIS_OIDC_ISSUER`, `HENOSIS_OIDC_CLIENT_ID`, `HENOSIS_OIDC_AUDIENCE` | with `HENOSIS_AUTH=oidc`; the audience is optional | the OpenID Connect provider people sign in through (Okta, Entra ID, Google Workspace, Keycloak) and the public client the web app signs in as (`README.md`, "Environment the server reads") |
| `HENOSIS_OIDC_CLIENT_SECRET` | optional, with `oidc` | a client secret the server alone holds. With it, and when the provider has an introspection endpoint, the server asks the provider whether each open sign-in is still active, so one the provider ended is closed before its token expires (`docs/07_security_and_compliance.md`, "Revocation") |
| `HENOSIS_OIDC_INTROSPECT_SECONDS` | optional; 10 to 3600, 60 by default | how long one answer about a token is believed: one request to the provider per open sign-in per that many seconds |
| `HENOSIS_OIDC_ABSENT_DAYS` | optional; 0 to 3650, 7 by default | after how many days without a valid sign-in a person loses what their directory groups gave them, until they sign in again. `0` never |
| `HENOSIS_SMTP_URL`, `HENOSIS_MAIL_FROM` | optional, both or neither | with built-in accounts: proves addresses and resets passwords by a mailed code. Without them an operator resets a password with `henosis account reset` (below). With `HENOSIS_APP_URL` too, a person is mailed what waits on them when no device of theirs was reached (`docs/30_notifications.md`) |
| `HENOSIS_APP_URL` | optional, such as `https://henosis.example.com/app` | where people reach the app, for links in mail and messages |
| `HENOSIS_VAPID_PUBLIC_KEY`, `HENOSIS_VAPID_PRIVATE_KEY` | optional, both or neither; `henosis vapid` prints a pair ("Operator commands" below) | the key pair web push notices are signed with. Without it nothing reaches a browser while the app is closed, and Settings says so. The private key is a secret; a new pair means people turn notifications on again |
| `HENOSIS_VAPID_SUBJECT` | optional; `mailto:you@example.com` or an `https:` address | who a browser's push service may write to about this server's notices. Safari's may refuse notices without a real one |
| `HENOSIS_PUSH_HOSTS` | optional; `host` or `host:port`, by comma | push hosts allowed beside the four the browsers use. Leave it empty unless you run a push service of your own |
| `HENOSIS_TRUST_PROXY` | `1` by default | how many proxies stand in front of the server. The web front is one; add one for each load balancer in front of it, so sign-in limits count each person's own address |
| `HENOSIS_SITE_ADDRESS` | `:80` by default | what the web front answers on. See "TLS" |
| `HENOSIS_OFFLINE` | `0` by default; `1` | `1` blocks every call to a model provider: connected keys are kept and not used |
| `HENOSIS_MAX_TEAMS`, `HENOSIS_MAX_PROJECTS`, `HENOSIS_MAX_INVITES`, `HENOSIS_MAX_WORKSPACES_PER_PERSON`, `HENOSIS_MAX_CONNECTORS`, `HENOSIS_MAX_PERSONAL_CONNECTORS`, `HENOSIS_MAX_COUNCIL_MEMBERS` | optional | what one workspace and one person may hold; the defaults (200 teams, 1000 projects, 500 open invitations) suit a company of a few hundred (`docs/20_hosting.md`, "Limits") |
| `HENOSIS_METRICS_TOKEN` | optional; a long random string | lets your monitoring read `GET /api/metrics` in the Prometheus text format (`docs/20_hosting.md`, "Metrics and request ids") |
| `COMPOSE_PROFILES`, `HENOSIS_SERVER` | optional; `standby` and `server:7700 standby:7700` | start a second server that waits, and tell the web front about both (see "Standby") |
| `HENOSIS_LEASE_TTL` | optional; seconds, 3 to 300, 15 by default | how long a server that stopped is waited for before the other takes over, and how long a server may go without reaching the database before it must stop (see "Standby") |

### TLS

The web front speaks plain http on port 80 inside the compose network by default, for a load
balancer or an ingress in front that ends TLS. Sign-in sends passwords, so do not expose
that port to people without TLS in front of it.

Without a load balancer, the web front can hold the certificate itself: set
`HENOSIS_SITE_ADDRESS=henosis.example.com` and change the `ports` of the `web` service to
`"80:80"` and `"443:443"`. Caddy then fetches and renews a certificate for that name, which
needs both ports reachable from the internet and the name pointing at the machine. For a
name only your network resolves, give Caddy your own certificate by editing
`deploy/Caddyfile` (a `tls /path/cert.pem /path/key.pem` line) and mounting the two files.

### Operator commands

```
# reset a password when no mailer is set; prints a one-time link good for an hour
docker compose -f deploy/compose.yaml --env-file deploy/.env exec server \
  node packages/cli/dist/main.js account reset ana@example.com --store postgres \
  --app-url https://henosis.example.com/app

# print a new key pair for web push notices; put the two lines in deploy/.env and run `up -d`
docker compose -f deploy/compose.yaml --env-file deploy/.env exec server \
  node packages/cli/dist/main.js vapid

# make a person an admin of a workspace whose only admin is gone; the running server applies
# it within a few seconds, writes the audit row and tells the workspace's admins
docker compose -f deploy/compose.yaml --env-file deploy/.env exec server \
  node packages/cli/dist/main.js workspace admin acme ana@example.com --store postgres

# after the sealing secret changed (the new one as HENOSIS_KEYS_SECRET, the old one as
# HENOSIS_KEYS_SECRET_PREVIOUS, then `up -d`): count what is still sealed under the old one,
# then seal it again under the new one. The running server does the work and writes the audit
# rows; nothing stops, and nobody connects a key again
docker compose -f deploy/compose.yaml --env-file deploy/.env exec server \
  node packages/cli/dist/main.js keys rotate --dry-run --store postgres
docker compose -f deploy/compose.yaml --env-file deploy/.env exec server \
  node packages/cli/dist/main.js keys rotate --store postgres

# what the server is doing; a line about a request ends with req=<the response's x-request-id>
docker compose -f deploy/compose.yaml --env-file deploy/.env logs -f server
```

### Backups and restore

Two things hold state:

1. **The database** (volume `db`): every session log, every document (people, workspaces,
   invitations, sealed keys, policies, the audit trail, inboxes, saved searches, usage) and
   the contents of the files sessions wrote. Back it up as any Postgres:
   `docker compose ... exec db pg_dump -U henosis henosis > henosis.sql`, or your own
   Postgres's snapshots.
2. **`HENOSIS_KEYS_SECRET`**: not in the database, on purpose.

The server's folder (volume `data`, `/data` in the container) holds nothing a restore needs
while the store is Postgres. It is where a folder store lives when the server runs without
a database.

To restore: start the database from its backup and start the server with the same secret.

### Upgrades

```
git pull
docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build
```

The server stops, the new one starts and reads the database, and open browsers reconnect by
themselves and pick up from the last event they hold. People see "Reconnecting" for as long
as the start takes. The store's tables are created and brought up to date by the server
when it starts; there is no separate migration step.

## Standby

A second server can run beside the first. It serves nothing while the first serves. When the
first is gone (its process died, its machine stopped, it froze), the second takes the
database, reads it, and serves; open browsers reconnect to it by themselves. This is active
and standby. It is not two servers sharing the load.

```
# in deploy/.env
COMPOSE_PROFILES=standby
HENOSIS_SERVER=server:7700 standby:7700

docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build
```

### How it works

- **One server holds the database's lease** (a row in the `leases` table) and renews it
  every third of its length. The lease is 15 seconds unless `HENOSIS_LEASE_TTL` says
  otherwise. Both servers run `henosis serve --standby`: one that finds the lease held
  waits, asking about once a second, instead of ending.
- **When the lease runs out, a waiting server takes it**, reads the database into memory,
  and serves. If Docker has already started the stopped server again by then, either of the
  two may be the one that takes it; the other waits.
- **A server that comes back after another took the lease ends itself.** A process that was
  frozen finds out the first time it looks at its lease when it wakes, writes
  `another server now serves this database; stopping`, and exits; Docker starts it again
  and it waits. What it still wanted to write is refused by the database: every write
  checks the lease row in its own transaction, so a server that lost the lease changes
  nothing, whatever it had queued.
- **The lease is counted on the database's clock.** Each server measures how far its own
  clock is from the database's and compares the database's time, so two machines whose
  clocks disagree do not take the database from each other.
- **The web front sends requests to the server that serves.** It asks each server
  `GET /api/ready` once a second (`deploy/Caddyfile`) and passes `/ws` and `/api/*` to the
  one that answers 200.

| Route | A server that serves | A standby that waits | A server that is loading, or lost the lease, or cannot reach the database |
| --- | --- | --- | --- |
| `GET /api/health` | 200, `"serving": true` | 200, `"serving": false, "waiting": true` | 503 with `Retry-After` |
| `GET /api/ready` | 200 | 503 with `Retry-After` | 503 with `Retry-After` |
| anything else | answered | 503 with `Retry-After` | 503 with `Retry-After` |

So the container's own health check (`/api/health`) leaves a waiting standby alone, and
nothing that routes by `/api/ready` sends it a request.

### What a person sees during a takeover

- The page says "Reconnecting" from the moment its socket drops until the other server
  serves. It does not reload. When it is back, the session carries on from the last event
  the browser holds: the server sends only what came after it.
- If the server froze instead of dying, its sockets stay open and say nothing. The web app
  asks "are you there" on every open socket every five seconds, and treats one that did not
  answer by the next time as dropped. So a frozen server is noticed after 5 to 10 seconds.
- A page that asks for something meanwhile shows one line, "the server is busy", and asks
  again by itself. A change that was sent and not answered was not made: the app says so and
  never sends it twice.
- Nothing a person was shown is lost. An event is sent to a browser only after the database
  has it.
- **An agent turn that was running carries on.** The server that takes over opens the
  sessions that were at work (within a few seconds of starting, or at once when someone
  opens one), and the turn goes on from the log. The first thing it writes into the session
  is a note that says what happened, for example:
  "The server stopped while this turn was running. The turn carries on from the log.
  workspace.write had begun and left no result, and is run again now: what it does outside
  this session may happen twice. A call that needs approval is asked for again first."
  A tool call the model had decided and the old server had not begun runs once. One that
  had begun and left no result is run again, and the note names it. One that was waiting
  for an approval still waits for the same approval.

### How long it takes

A takeover takes what is left of the lease (between two thirds of it and all of it), plus the
time a server takes to read the database, plus up to a second for the web front to notice.
Measured with `scripts/standby-check.mjs` on one machine with `deploy/compose.yaml`: six
sessions each in the middle of an agent turn, one of them open in a browser, the serving
server's process sent SIGKILL or SIGSTOP.

| Lease | Database | Signal | Runs | A server serves again after | Sockets back after | The browser said "Reconnecting" |
| --- | --- | --- | --- | --- | --- | --- |
| 15 s (default) | under 40,000 events | SIGKILL | 3 | 11.5 to 15.6 s | 11.8 to 15.6 s | from 0.1 to 0.2 s until 11.8 to 17.5 s |
| 15 s (default) | under 40,000 events | SIGSTOP | 3 | 14.1 to 14.9 s | 14.8 to 15.3 s | from 9.0 to 9.1 s until 14.4 to 15.3 s |
| 6 s | under 60,000 events | SIGKILL | 4 | 4.6 to 7.2 s | 5.4 to 8.3 s | from 0.2 s until 6.0 to 8.2 s |
| 6 s | under 60,000 events | SIGSTOP | 4 | 4.6 to 8.4 s | 8.6 to 9.7 s | from 9.0 to 9.4 s until 9.9 to 10.4 s |
| 6 s | about 150,000 events | SIGKILL | 2 | 6.5 to 7.9 s | 7.1 to 8.6 s | from 0.3 s until 7.1 to 8.5 s |
| 6 s | about 150,000 events | SIGSTOP | 2 | 10.3 to 10.8 s | 10.5 to 11.1 s | from 8.2 to 8.6 s until 10.2 to 11.0 s |
| 6 s | 269,000 events, 23,000 file versions, 202 MB | SIGKILL | 4 | 9.2 to 9.4 s | 9.8 to 11.4 s | from 0.2 to 0.5 s until 9.8 to 11.0 s |
| 6 s | the same | SIGSTOP | 2 | 8.4 to 8.6 s | 9.3 to 9.4 s | from 9.0 s until 10.0 s |

In all 24 runs every event a browser had been shown before the stop was in the log
afterwards, at the same place (between 2,500 and 3,700 events a run), and the browser came
back without a reload. In the 22 runs that held a turn open in each of the six sessions,
all six said so in their session as the first thing the new server wrote, and ended once
the approval they waited for was given to it. A frozen server ended itself 0.2 to 1.0
seconds after it woke and was waiting again 1.8 to 3.7 seconds after it woke. Three more
runs were stopped by the check script itself, which at first watched only the standby and
did not expect the stopped server's own container to be the one that took over; it now
watches both.

Reading the database took about half a second under 40,000 events and 2.6 to 3.9 seconds at
269,000: that part grows with what the database holds (`docs/17_performance.md`). With a
6-second lease a frozen server is replaced before a browser has noticed it is frozen (the
"are you there" takes 5 to 10 seconds), so the sockets come back 9 to 10 seconds after the
freeze whatever the lease. The two SIGSTOP runs at 150,000 events took two seconds longer
than the ones at 269,000 and we do not know why.

The turns in these runs were waiting for an approval inside the turn, because a turn of the
scripted model is over in milliseconds: the model had decided a call, the call had been asked
for, nothing had run. A tool call cut off in the middle of running is covered by a test
(`packages/server/test/standby.test.ts`: the call runs again on the server that takes over,
and the note names it), not by these runs.

### A shorter lease

`HENOSIS_LEASE_TTL=6` (seconds; 3 at the least) makes a takeover that much faster. The
trade: the lease is also how long a serving server may go without reaching the database. A
server that cannot renew for a whole lease (the database restarted, the network between
them dropped, the machine stalled) stops answering, and if another server took the lease
meanwhile it ends itself. With a standby running, a short lease turns a database pause of
that length into a takeover. Without a standby it only makes the server stop answering
sooner. Keep it well above the longest pause your database has in normal running (a
failover of a managed Postgres is often 30 seconds or more; the server waits that out
without a standby, and with one the two will swap). Set the same value on both servers.

### On two machines

The compose file runs both servers on one machine, which covers a process that dies or
freezes and nothing else. For a standby that outlives a machine, run the server image on a
second machine with the same `HENOSIS_DATABASE_URL` and `HENOSIS_KEYS_SECRET`, the same
`HENOSIS_LEASE_TTL`, and `--standby`, and put the two behind a web front or a load balancer
that asks each `GET /api/ready` and sends requests to the one that answers 200. The server
keeps nothing a takeover needs on its own disk.

### What is still not there

- **It is active and standby.** One server answers at a time. A second server adds no
  capacity.
- **The standby is cold.** It reads the whole database when it takes over, so the takeover
  grows with the data. It does not follow the serving server's writes while it waits.
- **The database is one database.** If Postgres is down, both servers wait for it. Its own
  replication and failover are yours.
- **A request in flight when the server died is not answered.** The app asks again for
  reads. A change is reported as not made; the person does it again.
- **A tool call in flight is run again**, with the note above. A tool that sends something
  outside (a connector's write) may send it twice. A call that needed approval is asked for
  again before it runs.
- **This was measured on one machine.** Two machines, a cut network between a server and
  the database, and a load balancer other than the Caddy in this repository follow from how
  the lease works and were not run.

## Your own database

To use a Postgres you already run (a managed service, a cluster your team operates), drop
the `db` service and set `HENOSIS_DATABASE_URL` on `server` to it. The server creates its
tables (`branches`, `events`, `docs`, `blobs`, `leases`) in the first schema of the role's
`search_path`, so give it a role that owns one schema and nothing else. Use a direct
connection or a session-mode pooler, as the hosted deployment does; a transaction-mode
pooler has not been tried.

## Kubernetes and other schedulers

There are no manifests in this repository. The two images run anywhere containers do, under
these rules:

- **One server serves.** A server folds its logs in memory and is the only writer of its
  database (`docs/20_hosting.md`, "Known limits"). A second one that starts beside it does
  not corrupt anything: without `--standby` it answers 503 for a lease's length and ends;
  with `--standby` it waits and takes over when the first is gone ("Standby"). Either one
  replica with a `Recreate` strategy, or two that both run `--standby` with the readiness
  probe below, so that only the one that serves gets traffic.
- **The web front can have as many replicas as you like.** It holds no state.
- **Route `/ws` and `/api/*` to the server and everything else to the web front**, or put
  the web front in front and let it do that, as the compose file does. `/ws` is a websocket:
  the ingress must allow upgrades and an idle timeout longer than a minute.
- **Health:** `GET /api/health` on the server, port 7700, says the process is alive: use it
  as the liveness probe, with room for a start (it answers 503 while the database is read).
  `GET /api/ready` says the process is serving: use it as the readiness probe. A standby
  that waits is alive and not ready.
- **Metrics:** `GET /api/metrics` on the same port, with `Authorization: Bearer` and the
  value of `HENOSIS_METRICS_TOKEN`. It reports memory, open sockets, hosted sessions, the
  database queue and whether the database is away, and request counts and durations.
- **A writable `/data`** for the server (nothing in it needs keeping with Postgres), and the
  three settings every deployment needs:
  `HENOSIS_DATABASE_URL`, `HENOSIS_KEYS_SECRET`, and the sign-in mode.

## Building where the internet is behind a proxy

The image build fetches packages from the npm registry. Behind a proxy, pass it as usual
(`--build-arg HTTPS_PROXY=http://proxy:3128`). Where the proxy re-signs TLS with the
company's certificate authority, hand the authority's certificate to the build as a secret:

```
docker build --secret id=ca,src=/etc/ssl/company-ca.pem --target server -t henosis-server .
docker build --secret id=ca,src=/etc/ssl/company-ca.pem --target web -t henosis-web .
docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --no-build
```

The secret is read only while packages are fetched and is in no layer of either image.
`NODE_IMAGE` and `CADDY_IMAGE` are build arguments, and `POSTGRES_IMAGE` a compose variable,
for a registry mirror of the three base images.

## What this is not, yet

- **One server answers at a time.** A standby takes over when the serving server is gone, in
  about the length of the lease plus the time it takes to read the database ("Standby").
  Nobody can work during those seconds, and two servers do not share load.
- **Memory follows the data.** The server keeps what it serves in memory. Plan the machine
  by the size of the organisation and watch it (`docs/17_performance.md`).
- **No keys held in your key-management service, no outbound proxy setting for the agents'
  own web requests, no per-region stores.** The secret that seals model keys can come from a
  mounted file or from your secrets manager's own command, and can be changed without
  downtime, but the server reads it once and holds the keys it derives in memory: it makes
  no call to a KMS per request (`docs/07_security_and_compliance.md`, "The sealing key").
- **Directory sync and revocation are tested against stand-ins.** Your identity provider can
  add, change and remove people and groups over SCIM 2.0, end a sign-in by back-channel
  logout, and be asked about a token by introspection
  (`docs/07_security_and_compliance.md`, "Identity"). The tests send the request shapes Okta
  and Microsoft Entra ID document, from a stub in this repository; nobody has yet run them
  against the live services. Entra ID offers no introspection endpoint, so there a token is
  believed until it expires unless Entra sends a back-channel logout.
- **A legal hold is a flag, not write-once storage.** It stops the product's own retention
  and deletes (`docs/26_governance.md`, "Legal hold"); it does not stop someone with access to
  the database. Keep the database's own backups and access under your controls.
- **The images are built from source by you.** Nothing is published to a registry.

## How this was checked

Built with Docker 29 and brought up with `deploy/compose.yaml` on Linux: the landing page,
`/app/`, `/api/health` and `/api/auth` answer through the web front with the cache headers
above; a person creates an account and a workspace in a browser; the server container is
restarted; the same browser comes back signed in with its workspace, read back from Postgres.
The server runs as uid 1000. Sign-in through an identity provider (`HENOSIS_AUTH=oidc`) is
covered by the server's own tests and was not run in these containers. The Kubernetes rules
above follow from how the server works and were not run on a cluster. The standby was run in
these containers with both signals and both lease lengths ("Standby", "How long it takes");
the write check against the lease and a frozen server's open write being ended by the
database were also run against Postgres 17 by hand.
