# Henosis

**One team, people and agents.** Henosis (ἕνωσις, union) is the shared, living session for
a team's long-running AI agents, where agents are members of the team.

<p><img src="design/logo.svg" alt="Henosis" height="56"></p>

Agents now run for hours, days and weeks. Work at that scale pulls in many people, but every
agent product today gives the run to one person and treats the agent as a tool that person
holds. Henosis makes the agent a member and the session the shared object: anyone on the team
drops in, watches, steers, approves, forks, unites and hands off; the kernel decides what
happens when two people steer at once; people and agents sit in the same groups and chats;
nothing is built before the team has rated the plan, and nothing ships before the people who
will live with it have rated the release. The selling moment is joining: a new engineer and a
new agent enter the same circle on the same day, with the same memory, the same manners and
the same manager's view.

Henosis runs the same way for a two-person startup and a company of thousands: one server
and a folder for the first team, an identity provider, a database and sharded session actors
for the large one, the same kernel and the same product in between. The editions and what
scales between them are in [`docs/18_editions.md`](docs/18_editions.md).

Four layers, all event-sourced, all replayable:

- **Session**: one agent, many humans. Arbitrated steering, approvals with quorum, fork and
  merge, handoff with a computed brief. [`docs/05_kernel_design.md`](docs/05_kernel_design.md)
- **Fleet**: many engineers' agents in one project. Claims on shared ground, lead directives
  above owner rank, cross-session contentions, a fleet brief for managers, Slack channels per
  team, project and management. Crews: several agents named onto one task, briefed on each
  other. The agents rail shows every live agent, what it is on, Solo or Team and who with;
  team chat in a session or on a project never reaches the agent.
  [`docs/13_fleet_collaboration.md`](docs/13_fleet_collaboration.md)
- **Organisation memory**: what the fleet knows and who said so. Attributed, scoped, compacting,
  with explicit conflicts and a curator. [`docs/14_organisation_memory.md`](docs/14_organisation_memory.md)
- **Council**: a team's own models deliberate on one task in a group: each answers alone, they
  discuss, a chair writes the plan with an owner per step, people rate it, the work is
  assigned to the members' agents and their reports and the dissent land in the same room.
  Every word and token in the group's replayable log; in Slack as a thread, in the CLI from
  the log. [`docs/19_council.md`](docs/19_council.md)

One web app is the product; the desktop and mobile shells wrap the same client, in the way
Claude on the web, Claude Desktop and Claude mobile are one product. Brand and mockups in
[`design/`](design/) and [`docs/12_brand.md`](docs/12_brand.md). Business docs start at the
[one-pager](docs/00_thesis_one_pager.md).

> Pre-release. `henosis serve` starts with dev-server authentication and the scripted model. The
> one hosted deployment (landing page, app at `/app/`, server as a Vercel Function on
> Postgres) signs people in with the server's own accounts, gives each company its own
> workspace and runs on the keys that workspace brings; it is described in
> `docs/20_hosting.md`. A company that runs it itself uses the container images and compose
> file in `docs/28_private_cloud.md`. See `docs/07_security_and_compliance.md` before pointing
> either at anything real, and `docs/29_rubric_scorecard.md` for what it does and does not
> do yet, including what three customer-profile runs found.

## What is new here

- **Session as a hash-chained, branchable log.** Model and tool outputs are recorded, so any
  session replays deterministically and resumes from a snapshot. `henosis verify` proves it.
- **Intent arbitration.** Concurrent directives from many humans compose into one intent by
  explicit rules (authority, recency, scope). Peers who disagree in the same epoch produce a
  *contention* the agent works around until a driver resolves it. Composition is independent
  of arrival order; a 300-trial property test says so.
- **Authority and approvals.** Observer < contributor < driver < owner, with the driver seat
  as a transferable token. Tool calls carry a risk class; irreversible ones need a quorum of
  distinct humans, and approvals are bound to the hash of the exact call.
- **Plan first, and release gates rated by the people who consume the code.** The agent
  proposes steps with token estimates before it may change anything; the team rates the plan
  one to five and the kernel approves it in the fold; each step records what it actually
  cost. A push or a deploy waits until enough raters approve it with a high enough average.
- **Fork and merge.** Branch at a checkpoint; merge with a three-way workspace merge and
  directive carry-over that turns conflicting steers into contentions instead of overrides.
- **Handoff with a computed brief.** The incoming driver gets situation, open items, what
  the agent did, and what changed since they were last present, generated from the log.
- **Crash-resumable runner.** A new runner finishes the tool calls a dead one left behind.
- **Fleet claims and lead directives.** A write to a path another engineer's session holds
  is refused as a tool result the agent can read; a lead's constraint reaches every session
  above owner rank; denied claims, unclaimed overlaps and merge conflicts on held paths
  become contentions both owners and the lead see.
- **Attributed team memory.** An agent's fact is Ana's fact: entry, session and commit are
  recorded; two engineers disagreeing on one key is a conflict readers see with both names;
  compaction keeps the names.
- **Workspaces and your own keys.** On the hosted service each company makes its own
  workspace, invites its people by link, and nobody outside it sees in. An admin connects the
  workspace's model keys in Settings (Anthropic, OpenAI, Google, or any OpenAI-compatible
  endpoint); each is sealed on the server, never shown again, and the workspace's agents run
  on them from the next turn. Until then they run the demo model.
- **Agents beside the work.** A panel beside the conversation shows the files a session
  wrote, their diffs, documents to read and steer by passage, and a preview of a page the
  agent built (`docs/23_work_panel.md`).
- **A firewall and a guard.** Agents reach only the hosts a workspace allows, and an
  outbound write waits for a person once the session has read private or untrusted content
  (`docs/21_network_and_guard.md`). Connectors are checked per person in a shared
  conversation (`docs/24_connectors.md`).
- **Skills, benchmarks and a desk.** What worked is drafted as a skill and followed next
  time (`docs/22_skills.md`); finished sessions become benchmarks run across models
  (`docs/27_benchmarks.md`); one desk agent answers from what the team knows, asks a named
  person, and raises what went stale (`docs/25_desk_and_followups.md`).
- **Governance.** An audit trail with admin acts, spend limits per person, team, project and
  workspace with an estimated cost, a workspace export, retention, and a legal hold
  (`docs/26_governance.md`). Teams with leads on a server of workspaces.
- **Yours to run.** Two container images and a compose file with Postgres, and a standby
  server that takes over in seconds when the first is gone (`docs/28_private_cloud.md`).
- **Reaches people when the app is closed.** Web push to the devices a person turns on, and
  mail where the server has a mailer, only for what waits on that person
  (`docs/30_notifications.md`).

## Quickstart (five minutes, no network)

```bash
pnpm install
pnpm build
pnpm demo                                   # offline: four humans, one agent, then a two-agent fleet
cat store-demo/sessions/demo/narrative.md   # what happened and why
cat store-demo/sessions/demo/brief.md       # the handoff brief Bo received
cat store-demo/projects/billing/fleet-brief.md   # what the lead sees
node packages/cli/dist/main.js verify store-demo/sessions/demo/log.json
node packages/cli/dist/main.js fleet store-demo/projects/billing/ledger.json
```

Live, in two terminals plus a browser:

```bash
pnpm serve                                   # ws://127.0.0.1:7700/ws, scripted model
node packages/cli/dist/main.js join demo --as Ana      # first in: owner and driver
node packages/cli/dist/main.js join demo --as Bo       # contributor
pnpm --filter @henosis/web dev                # http://localhost:5173, join as a third person
```

In Ana's terminal type `Build a doubling helper and deploy it`; in Bo's type
`/constrain no external dependencies`. Watch the approval prompts, `/approve <id>`, then
`/handoff bo` and `/accept <id>` on the other side, and `/brief`.

With `ANTHROPIC_API_KEY` set, `pnpm serve -- --model claude` runs a real model through the
same kernel on your own key. The org admin in `users.json` can also connect a key in Settings,
Workspace, with the server left on the scripted model. `HENOSIS_OFFLINE=1` blocks both.

Environment the server reads:

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | `henosis serve` only: the operator's own key for `--model claude`. The hosted function does not read it; there each workspace connects its own key in Settings |
| `HENOSIS_OFFLINE=1` | blocks every provider call, the operator's key and a workspace's key alike; tests and e2e set it. Unset, empty, `0`, `false` and `no` mean off |
| `HENOSIS_KEYS_SECRET` | the secret that seals the model key each workspace connects (16 characters or more). Unset with a folder store, `henosis serve` keeps a random one beside the store in `keys.secret`; unset with Postgres or in the hosted function, no key can be connected |
| `HENOSIS_KEYS_SECRET_FILE`, `HENOSIS_KEYS_SECRET_COMMAND` | the same secret read from a file, or printed by a command run without a shell (`HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT` seconds): set one of the three. `HENOSIS_KEYS_SECRET_PREVIOUS` (also `_FILE`, `_COMMAND`) still opens what the old secret sealed while `henosis keys rotate` re-seals it. `HENOSIS_KEYS_SECRET_REQUIRED=1` refuses to start with no secret (`docs/07_security_and_compliance.md`, "The sealing key") |
| `HENOSIS_TENANCY` | `shared` (the default for `henosis serve`): one company's server, as before. `workspaces` (the default for the hosted function under `HENOSIS_AUTH=supabase`): each company makes its own workspace and sees only that |
| `HENOSIS_TOKEN` | dev mode: the shared token every `join` must carry (same as `--token`) |
| `HENOSIS_OIDC_ISSUER` | switches identity to single sign-on: the provider's issuer URL (Team edition) |
| `HENOSIS_OIDC_CLIENT_ID` | the public client the web app signs in as; required with the issuer |
| `HENOSIS_OIDC_AUDIENCE` | what ID tokens' `aud` must carry when it is not the client id (optional) |
| `HENOSIS_OIDC_CLIENT_SECRET`, `HENOSIS_OIDC_INTROSPECT_SECONDS`, `HENOSIS_OIDC_ABSENT_DAYS` | with a client secret the server asks the provider whether a token is still good (an answer is believed 60 seconds by default); what a person's directory groups gave lapses after this many days without a sign-in (7; `0` never) |
| `HENOSIS_AUTH=supabase` | sign-in through Supabase Auth, with `SUPABASE_URL` and `SUPABASE_ANON_KEY` (optional `SUPABASE_JWT_SECRET`); on a `shared` server `HENOSIS_AUTO_JOIN` (`org:team:project:role`) places a new sign-up (`docs/20_hosting.md`) |
| `HENOSIS_AUTH=accounts` | the server's own accounts: an email and a password, nothing outside. With it `HENOSIS_SIGNUP` (`open` or `closed`), `HENOSIS_TRUST_PROXY` (proxies in front), and `HENOSIS_SMTP_URL` with `HENOSIS_MAIL_FROM` to prove addresses (`docs/20_hosting.md`, "Built-in accounts") |
| `HENOSIS_VAPID_PUBLIC_KEY`, `HENOSIS_VAPID_PRIVATE_KEY`, `HENOSIS_VAPID_SUBJECT` | the key pair web push is signed with (`henosis vapid` prints one); with them people can turn on notifications per device. `HENOSIS_PUSH_HOSTS` adds push hosts beside the browsers' own (`docs/30_notifications.md`) |
| `HENOSIS_STANDBY=1`, `HENOSIS_LEASE_TTL` | `--standby`: wait while another server serves the database and take over when it is gone; the lease length in seconds, 3 to 300 (`docs/28_private_cloud.md`, "Standby") |
| `HENOSIS_MAX_TEAMS`, `HENOSIS_MAX_PROJECTS`, `HENOSIS_MAX_INVITES`, `HENOSIS_MAX_WORKSPACES_PER_PERSON`, `HENOSIS_MAX_CONNECTORS`, `HENOSIS_MAX_PERSONAL_CONNECTORS`, `HENOSIS_MAX_COUNCIL_MEMBERS` | the limits a company meets, each with a default (`docs/20_hosting.md`) |
| `HENOSIS_METRICS_TOKEN` | the operator's token for `GET /api/metrics` on a server of workspaces |
| `HENOSIS_PRICES_FILE` | `henosis serve` only: a JSON list of the operator's own model prices, looked at before the list prices (`docs/26_governance.md`, "Estimated cost") |
| `HENOSIS_DATABASE_URL` | the postgres store's connection string (`--store postgres`, or `HENOSIS_STORE=postgres` in the hosted function) |
| `HENOSIS_APP_URL` | where the web app is served, for links in Slack messages, PR comments and the digest |
| `HENOSIS_SMTP_URL`, `HENOSIS_MAIL_FROM` | where `henosis digest` sends through (`smtp://user:pass@host:587`) and as whom |
| `GITHUB_TOKEN` | the token `henosis github` posts with, when github.json carries none |

In oidc mode the server verifies every ID token against the provider and maps the token's
groups to teams and projects through `sso` in `orgs.json`; `docs/07_security_and_compliance.md`,
"Identity", has the shape.

### Workspaces and your own key

A server holds organisations in one of two ways. `shared` is the one-company server: identity
places people, and `orgs.json` and `users.json` say who is where. `workspaces` is the hosted
service: a signed-in person makes a workspace for their company (an org with a first team,
General, and a first project, Main) and is its admin. They invite people with a link that
works for 14 days, can be addressed to one email and can be withdrawn; admins change roles,
remove people, and add teams and projects. Every HTTP route and every websocket join checks
membership, and a workspace answers anyone outside it as if it did not exist.

Models are bring your own key. The hosted service has no provider key of its own. An admin
pastes the workspace's Anthropic API key in Settings, Workspace; the server checks it with
Anthropic, seals it with AES-256-GCM under a key derived from `HENOSIS_KEYS_SECRET` and the
workspace id, and never answers it again: the app shows the last four characters, who
connected it and when. From the next turn the workspace's session agents and its council's
member models run on that key, on the default model the admin picks, and Anthropic bills the
key's owner. A workspace without a key runs the scripted demo model and the app says so.
The flow end to end is in `docs/20_hosting.md`, "Workspaces and keys"; the isolation rules
and the key's lifecycle are in `docs/07_security_and_compliance.md`, "Tenancy and model keys".

## Commands

| Command | Purpose |
|---|---|
| `henosis serve [--port] [--dir] [--model scripted\|claude] [--token] [--store file\|postgres]` | host sessions over websockets; `--store postgres` keeps the logs in the database `HENOSIS_DATABASE_URL` names |
| `henosis migrate --from <dir>\|postgres --to <dir>\|postgres` | copy every log and document between a store folder and Postgres, verifying the head hash of each |
| `henosis demo [--dir]` | the offline multiplayer scenario; writes log, brief, report, narrative |
| `henosis join <session> --as <name> [--url] [--token] [--branch]` | terminal participant |
| `henosis replay <log.json> [--branch]` | fold a log and print the brief |
| `henosis verify <log.json>` | hash chain and replay determinism for every branch |
| `henosis report <log.json> [--chat <chat.json>]` | markdown report of every branch; a chat log reports its groups and councils, and `--chat` gives a session report its Council section |
| `henosis council <org> [<id>] [--dir]` | a council's rounds, plan with dissent, work and conclusion from the org's chat log; no id lists them |
| `henosis fleet <ledger.json>` | fleet brief from a project ledger |
| `henosis slack --config slack.json` | serve plus the Slack adapter in socket mode |
| `henosis github --config github.json` | serve plus the GitHub adapter: one comment per attached pull request, edited in place |
| `henosis digest [--out dir \| --smtp url] [--cadence weekly\|daily] [--to user]` | the leads' digests as `.eml` files, over SMTP, or printed |

## Repository map

```
packages/protocol   zod schemas: actors, roles, directives, tool calls, events, wire messages
packages/kernel     pure core: hash, log, arbitration, approvals, reducer, merge, brief, replay, Session
packages/runner     agent loop, tool registry, scripted model, Claude adapter
packages/fleet      project ledger: claims, lead directives, contentions, fleet brief, identity
packages/memory     organisation memory: attributed entries, conflicts, compaction, curator
packages/chat       groups and chats: a chained log per org where people and agents are members,
                    mentions, agent replies, read markers; the council's events, reducer and protocol
packages/server     websocket and HTTP server, project, session and chat hosts, notifications, persistence;
                    workspaces, invitations and the vault of the model keys workspaces bring
packages/slack      Slack adapter on an interface with an in-memory fake; Bolt socket mode;
                    the council as a thread with rating buttons
packages/email      the leads' digest and the invite as e-mail; mailer interface with a fake, .eml files and SMTP
packages/github     GitHub adapter: a pull request is a session, one comment edited in place; fake and REST clients
packages/cli        the henosis binary
apps/web            the product: React client that folds the same events as the server (PWA);
                    agents rail, team panel, groups and chats, command palette (⌘K), inbox,
                    approvals queue, memory browser, replay scrubber, branch compare, settings,
                    share, export, offline queue and reconnect-resume
apps/desktop        Tauri 2 shell around the web client: tray, native notifications, deep
                    links (henosis://), auto-update (docs/16_desktop_release.md)
apps/mobile         Capacitor shell around the web client with native push
api/                the hosted server: one Vercel Function (server.ts) in front of packages/server
Dockerfile, deploy/ the server and web front as container images, and a compose file with
                    Postgres, for a company that runs Henosis itself
design/             brand tokens, logo, static mockups of every surface
site/               the public landing page: one self-contained index.html with its card and
                    icon, served static
scripts/            e2e.sh and the scripted websocket clients it drives; vercel-build.sh, the
                    hosted build; live-check.mjs, which proves a deployment; perf.mjs and
                    perf-l7.mjs, the measurements; desktop-release-notes.mjs;
                    supabase-setup.sql
docs/               thesis, market, landscape, product spec, architecture, kernel design,
                    roadmap, security, business model, threat model, sources, open questions,
                    brand, fleet, memory, copy, desktop release, performance, editions,
                    council, hosting, the firewall and guard, skills, the work panel,
                    connectors, the desk, governance, benchmarks, private cloud, the
                    rubric scorecard, and notifications; docs/research/ holds the deep-tech memos
```

## Development

```bash
pnpm check     # lint (biome), typecheck, unit and integration tests (vitest), build, e2e
pnpm test      # kernel semantics, runner, fleet, memory, server, Slack, e-mail and GitHub adapters
```

Tests and e2e run offline. CI runs the same pipeline on every push.

## Status and licence

Phases 0 and 0.5 are complete and phase 0.75 is in progress; see `docs/06_roadmap.md`.
Licence not yet chosen; all rights reserved until the founder decides.
