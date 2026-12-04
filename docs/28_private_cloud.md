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
| `deploy/compose.yaml` | the two images and a Postgres database on one machine |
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
whether keys can be connected.

### Settings

`deploy/.env` holds them; `deploy/compose.yaml` passes them on.

| Variable | Value | Why |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | required; letters and digits | the database's password. It is written into the database URL, so no characters a URL would need escaped |
| `HENOSIS_KEYS_SECRET` | required; 16 characters or more | seals the model keys people connect. Keep a copy outside the database and its backups: a restored database without this secret cannot open its keys |
| `HENOSIS_HTTP_PORT` | `8080` by default | the port the web front answers on |
| `HENOSIS_SIGNUP` | `open` by default; `closed` | `closed`: a new account needs an invitation link. Start `open`, make the first account, then set `closed` and run `up -d` again |
| `HENOSIS_TENANCY` | `workspaces` by default; `shared` | `workspaces`: each group makes its own workspace and sees only that. `shared`: one organisation for everyone on the server, with people placed by `users.json` or `HENOSIS_AUTO_JOIN` |
| `HENOSIS_AUTH` | `accounts` by default; `oidc` | `accounts`: the server's own accounts, an email and a password, nothing outside. `oidc`: sign-in through your identity provider, with the next row |
| `HENOSIS_OIDC_ISSUER`, `HENOSIS_OIDC_CLIENT_ID`, `HENOSIS_OIDC_AUDIENCE` | with `HENOSIS_AUTH=oidc`; the audience is optional | the OpenID Connect provider people sign in through (Okta, Entra ID, Google Workspace, Keycloak) and the public client the web app signs in as (`README.md`, "Environment the server reads") |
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

## Your own database

To use a Postgres you already run (a managed service, a cluster your team operates), drop
the `db` service and set `HENOSIS_DATABASE_URL` on `server` to it. The server creates its
tables (`branches`, `events`, `docs`, `leases`) in the first schema of the role's
`search_path`, so give it a role that owns one schema and nothing else. Use a direct
connection or a session-mode pooler, as the hosted deployment does; a transaction-mode
pooler has not been tried.

## Kubernetes and other schedulers

There are no manifests in this repository. The two images run anywhere containers do, under
these rules:

- **One server replica.** A server folds its logs in memory and is the only writer of its
  database (`docs/20_hosting.md`, "Known limits"). A second replica that starts beside it
  does not corrupt anything: it waits, answering 503 with `Retry-After`, until the first is
  gone. So use one replica and a `Recreate` strategy, not a rolling update with two.
- **The web front can have as many replicas as you like.** It holds no state.
- **Route `/ws` and `/api/*` to the server and everything else to the web front**, or put
  the web front in front and let it do that, as the compose file does. `/ws` is a websocket:
  the ingress must allow upgrades and an idle timeout longer than a minute.
- **Health:** `GET /api/health` on the server, port 7700.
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

- **No second server to fail over to.** One process serves a database. If its machine dies,
  the server is down until it starts again somewhere, and then it reads back what Postgres
  holds. Nobody can work during it.
- **Memory follows the data.** The server keeps what it serves in memory. Plan the machine
  by the size of the organisation and watch it (`docs/17_performance.md`).
- **No directory sync (SCIM), no keys held in your key-management service, no outbound
  proxy setting for the agents' own web requests, no per-region stores.** People are added
  by sign-in and invitation; model keys are sealed with `HENOSIS_KEYS_SECRET`. Under `oidc`
  the people who signed in are kept across a restart and a socket closes within a minute of
  its token expiring, but a person removed from your directory stays listed until SCIM
  exists (`docs/07_security_and_compliance.md`, "Identity").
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
above follow from how the server works and were not run on a cluster.
