# Changelog

Henosis is one product with one version number: the web client, the server, the CLI and the
desktop and mobile shells all move together. This file is the source of release notes.

## Convention

- Keep a section `## Unreleased` at the top and write every user-visible change under it as
  it lands, in the voice of the product (calm, specific; "Approvals show who has voted", not
  "refactor approval state").
- Group entries under `### Added`, `### Changed`, `### Fixed` and `### Security`; leave a
  heading out when it has nothing under it. Name the surface in brackets when the change is
  not everywhere: `[desktop]`, `[web]`, `[cli]`, `[slack]`, `[server]`.
- To release, rename `## Unreleased` to `## <version> — <YYYY-MM-DD>`, bump `version` in
  `apps/desktop/src-tauri/tauri.conf.json` and `apps/desktop/src-tauri/Cargo.toml` to the same
  number, and start a fresh `## Unreleased` above it.
- A desktop release is cut by pushing the tag `desktop-v<version>`. The release workflow
  reads this file: the `## <version>` section becomes the GitHub release body, and the build
  refuses to start when the section is missing or the shell's versions disagree with the tag
  (`node scripts/desktop-release-notes.mjs <version> --check` runs the same check locally).
- Pre-releases carry a hyphen (`0.3.0-beta.1`) and are marked as such on GitHub; installed
  shells ignore them until the draft is published.

Versions follow semver: a change to the wire protocol that an older shell cannot fold is at
least a minor bump; a fix is a patch. The pipeline itself is in `docs/16_desktop_release.md`.

## Unreleased

### Added

- An admin can let a workspace's agents run code in the model provider's own sandbox, so a
  hosted workspace has code execution without a process on our server. Anthropic only, off
  by default, audited; each run is in the session with its code and output, and its output
  is untrusted to the guard. Tested against a stand-in, never against the provider. The
  provider bills sandbox time itself, so no limit or estimate here includes it.
- A document an agent read through a connector opens read-only in the Work panel for the
  people who have that connector, with its source link and a passage to ask about. It is a
  copy of what the connector returned, not the document's own editor.
- The audit trail and its export name what each connector call returned: a count and
  identifiers, never content, and a count only for a personal connector.
- An agent is handed the text of a resource a connector's answer embeds.
- Directory sync (SCIM 2.0). An identity provider adds, changes and removes people and
  groups with a provisioning token an admin makes in Settings (shown once, stored hashed,
  audited); a person it deactivates is taken out at once. Tested against stand-ins with the
  request shapes Okta and Microsoft Entra ID document, not against the live services
  (`docs/07_security_and_compliance.md`).
- Company sign-in can be ended early: OpenID Connect back-channel logout, and token
  introspection with `HENOSIS_OIDC_CLIENT_SECRET`. What a person's directory groups gave
  lapses after `HENOSIS_OIDC_ABSENT_DAYS` (7) without a valid sign-in.
- The secret that seals model keys can come from a file or a command
  (`HENOSIS_KEYS_SECRET_FILE`, `HENOSIS_KEYS_SECRET_COMMAND`), and `henosis keys rotate`
  changes it without downtime while `HENOSIS_KEYS_SECRET_PREVIOUS` still opens what the old
  one sealed. `/api/health` says what is still sealed under the previous secret.
- Spend limits can be typed in dollars, beside or instead of tokens, held against the
  estimated cost at list price. A model with no known price is held by tokens only, and the
  card says which those are.
- A workspace can give an approval or a plan nobody answers a lifetime (off by default, 72
  hours when turned on). When it passes the log says so, nothing is approved, and the agent
  and the people it waited on are told once.

- A person is reached when the app is closed. Web push goes to the devices they turn on in
  Settings, Notifications, with no outside service of ours (`henosis vapid`,
  `HENOSIS_VAPID_*`). Only things that wait on that person are sent, one notice per thing,
  withdrawn when it is answered elsewhere; quiet hours hold notices and end with one
  summary. With a mailer and `HENOSIS_APP_URL` the same things are mailed to a proven
  address when no device was reached, with a one-click stop link
  (`docs/30_notifications.md`).
- A second server can run as a standby and takes over when the first is gone, in the length
  of the lease plus the time to read the database: `henosis serve --standby`, the compose
  profile `standby`, `GET /api/ready`, `HENOSIS_LEASE_TTL` (`docs/28_private_cloud.md`,
  "Standby"). A turn that was running when a server stopped carries on, and says in its
  session what is run again.
- [server] `henosis migrate` copies file contents as well as logs and documents.
- Several model providers on a workspace's own keys: Anthropic, OpenAI, Google and any
  OpenAI-compatible endpoint, each connected in Settings, with a workspace default and a
  provider per agent. A council can seat agents on different providers at one table
  (`docs/20_hosting.md`, `docs/19_council.md`).
- Agents read the web through a firewall. A workspace allows hosts by name; nothing is
  reachable until an admin allows it, a member can ask and the admin allows from the notice.
  A guard holds an outbound write for a person once the session has read private or
  untrusted content, and says why (`docs/21_network_and_guard.md`).
- Skills. A correction that ended well is drafted as a skill from the session; a lead keeps
  it, or the workspace keeps drafts without asking; the next session follows it
  (`docs/22_skills.md`).
- [web] The work panel beside the conversation: the files a session wrote, their diffs
  version to version, documents to read, steer by passage and edit, and a static preview of
  a page the agent built. Every artifact leads back to its session (`docs/23_work_panel.md`).
- Connectors: remote MCP servers for the workspace or for one person, their secrets sealed
  like model keys. In a shared conversation an agent uses a personal connector only while
  every person present has it, and says so when it holds back (`docs/24_connectors.md`).
- The desk: one agent per workspace that answers from memory and past sessions, asks a named
  person when it lacks something and waits for them, and raises threads that went stale.
  Private sessions: private before they exist, and no session at all to anyone off their
  list (`docs/25_desk_and_followups.md`).
- Governance: an audit trail of which agents ran, who asked, what they reached and what they
  changed, with export; spend limits that stop a turn with a sentence; a workspace export
  with sessions, memory, skills and benchmarks; retention set by the admin
  (`docs/26_governance.md`).
- Benchmarks from real work: finished sessions are proposed as benchmarks, an admin keeps or
  dismisses each, kept ones run across the models the workspace has connected and the score
  is kept over time (`docs/27_benchmarks.md`).
- [server] Built-in accounts. `HENOSIS_AUTH=accounts` signs people in with an email and a
  password and no outside service: sessions that end where the person says, limits on every
  door, and an address that counts only once a mailed code proved it. The hosted product
  signs people in this way now. `henosis account reset <email>` gives an operator a one-time
  link when no mailer is set (`docs/20_hosting.md`, "Built-in accounts").
- Run it on your own machines: a server image, a web front image and a compose file with
  Postgres, with a guide to settings, TLS, backups, upgrades and what is not there yet
  (`Dockerfile`, `deploy/`, `docs/28_private_cloud.md`).
- Teams and leads on a server of workspaces. An admin, or a team's lead for their own team,
  places people in a team; a team with members is worked in by them and read by everyone
  else; a team nobody was placed in stays open to all. Settings has the card, with a filter
  and pages.
- Spend limits per team and per project beside the ones per person and workspace, and an
  estimated cost beside tokens where the model's list price is known, said as an estimate
  with the date of the price.
- A legal hold on a workspace or a project stops retention and deletion under it until it
  is lifted. Placing one needs a reason, and both acts are in the audit trail.
- Admin acts are in the audit trail: roles, teams, invitations, keys, network policy,
  connectors, holds, exports and takeovers. The trail is no longer cut at 20,000 rows.
- Settings asks a workspace of three with one admin to name a second.
  `henosis workspace admin <workspace> <email or user id>` lets an operator grant admin, and
  an admin can take over the private sessions of someone who was removed.
- [server] `GET /api/metrics` in Prometheus text (admin on a one-organisation server, behind
  `HENOSIS_METRICS_TOKEN` on a server of workspaces), and an `x-request-id` on every
  response and in the log lines of that request.
- [server] The limits a company meets are settings with higher defaults: teams, projects,
  open invitations, workspaces per person, connectors, council members
  (`HENOSIS_MAX_*`, `docs/20_hosting.md`). Every refusal says the limit and what to do.
- [server] `GET /api/rail`: one answer for the sidebar. Session lists, the project ledger
  and the memory feed are read by page.
- [web] A server that is starting up or whose database is away gets one plain line with
  when the app will try again, and reads retry by themselves.
- A scorecard against the Multiplayer AI rubric, marked by ourselves and said so
  (`docs/29_rubric_scorecard.md`).
- Henosis: the product is one team of people and agents; the two-arcs mark; the merge verb
  is "unite" and the driver token is "the baton".
- Token usage counted on every model call and summed per turn, session, project and person;
  a meter in the session top bar with a budget bar; `GET /api/usage`.
- Plan first: a session proposes its plan with token estimates before it may write; the team
  rates it one to five; approvals carry ratings and a release gate waits for the consumers of
  the code to rate a push or a deploy.
- Groups and chats with people and agents as members; @mentioning an agent reaches its
  session and its reply lands back in the group.
- The manager's view: stat tiles, tokens by project, person and agent, tokens over turns, a
  roster of people and agents, crews.
- The council: a team's own models deliberate on one task in a group. Each answers alone,
  they discuss, a chair writes the plan with an owner per step, people rate it, the work is
  assigned to the members' agents, and their reports and the dissent land in the same room.
  The server runs the rounds and resumes every council from the log after a restart. [web]
  Convene from any group; the council room draws the council as a table over its rounds, the
  models on a ring with their people beside them and every word an arc to the chair's plan in
  the centre, and one model can be instructed in private. [slack] `/henosis council <group>
  <task>` convenes one, every round posts into its thread, and the plan carries rating
  buttons. [cli] `henosis council <org> [<id>]` prints a council from the chat log, and
  `henosis report` gains a Council section.
- [web] A release gate and a plan are rated on a dial: five named stops ("4 of 5, Good") on a
  rim that carries the rule's bar as a notch and the team's average as a needle. Arrows move,
  Space picks, 1 to 5 pick at once, a click picks a word and a drag turns the hand; the
  reading beside it says what your rating does to the gate. The same dial stands small on the
  plan card, in the queue and in the inbox. It replaces the stars.
- [web] The composer shows who drives as a baton on a lane, and a handoff as the baton
  passing to the person offered, with Take the baton and Decline beside it. The lane folds
  away while one person is alone.
- [web] Token spend is drawn as a ring against its budget: in the session's breakdown and
  Usage block, on the project's spend card and board rows, and on the manager's Budget tile.
  The ring marks 80 percent, and past the budget it is a second lap and a word, never only a
  colour.
- [web] The landing page carries a card for shared links, and a theme chosen on it is the
  theme the app opens in.
- [web] The vibrant theme with motion (loaders, the arcs closing when something joins, cards
  rising, a granted approval drawing its check) and a team look leads can set.
- [web] Tokens v6 from the design wave: one dark status triplet, a lifted hand in dark,
  selection and status ink tokens, one motion guard.
- [server] Two surfaces outside the window. `henosis digest` sends every lead the team
  sentence with the week's figures, what needs them, the tokens, the plans and the release
  gates, and who joined, as an e-mail (`.eml` files, SMTP, or printed; counted since the
  previous digest). `henosis github` keeps one comment per attached pull request and edits it
  in place as the session moves: the plan with estimate and actual, ratings as rows, the
  gate with every voice, the tokens, the replay hash. Both run offline against fakes in CI.

- [desktop] Auto-update: the shell checks a signed manifest after launch and every six
  hours, downloads a newer build quietly, and shows one "Restart to update" row in the
  sidebar; it never relaunches on its own.
- [desktop] A release workflow that builds, signs and notarizes macOS, Windows and Linux
  bundles on a `desktop-v*` tag and attaches them to a draft GitHub release.
- [desktop] The window and the tray from the design wave: 1280 × 840, the navy rail from the
  very top edge with the traffic lights set into it on macOS and a 36 px titlebar with the
  mark, "Henosis" and the caption buttons on Windows; the session's title row drags the
  window and its buttons do not. The tray lists what awaits you by name (who · verb · what ·
  age, five per section then "and N more… in the queue", Mentions only when there are any),
  Quick open with the last five sessions and rooms, Pause notifications with a moon on the
  icon, Open Henosis from anywhere (⌥⇧H / Ctrl+Shift+H) and Quit; the badge counts approvals
  and handoffs only. Closing hides to the tray, and the composer's hint says so in the
  platform's keys.
- [desktop] The first run's fourth step teaches the tray by showing the menu as it is, with
  the three tray states as tiles and "Already waits for you" naming the first click's target.
- [web] Breakpoints written once (1180 the rail folds, 960 the topbar drops words not facts,
  720 the drawer overlays behind a scrim, 480 the phone) with 40 px of hysteresis at the
  moving edges, so a resize never flaps the rail; `[` and `]` pin the choice. The collapsed
  rail's hover card never covers the live message.
- [server] Every notification carries the one grammar (`who`, `verb`, `what`), a `tag` that
  replaces an earlier notice, the client's `route` and its `age` in seconds; mentions ride in
  the same inbox for the tray and never badge.
- [server] Workspaces. With `HENOSIS_TENANCY=workspaces` (the default for the hosted function
  under Supabase sign-in) a signed-in person makes a workspace for their company, with a
  first team, General, and a first project, Main, and is its admin. Admins invite people by
  link (14 days, optionally for one email address and one use, withdrawable), change roles,
  remove people, and add teams and projects. `henosis serve` stays `shared`, the one-company
  server.
- [server] Bring your own key. An admin connects the workspace's Anthropic API key; it is
  checked with Anthropic without spending a token, sealed, and from the next turn the
  workspace's session agents and its council's member models run on it. The admin picks the
  default model from what the key can use. A workspace without a key runs the scripted demo
  model; disconnecting the key returns it there. Usage is billed by Anthropic to the key's
  owner. On `henosis serve` the org admin in `users.json` connects a key the same way.
- [server] `HENOSIS_KEYS_SECRET` seals the keys. Unset with a folder store, `henosis serve`
  keeps a random secret beside the store in `keys.secret`.
- [server] `GET /api/health` reports `tenancy` and `keys` (whether workspaces can connect a
  key here).
- [web] The first run asks a person who is in no workspace to make one. Settings, Workspace
  holds the model key (connect, check, replace, disconnect, the default model), the people
  and their roles, the invitations and the projects. An invitation link opens "Join Acme?"
  at `#/join/<token>` and joins on one press.
- [web] A workspace on the demo model says so in one line under the top row, with "Connect
  your key" for an admin. A key Anthropic refused reads "Refused by Anthropic" in Settings,
  and the turn it stopped ends with a sentence saying an admin can replace it.

### Changed

- [server] Open invitations, the audit filter's projects, the usage report's people per
  provider, the convene sheet's models and the people of the spend limits are paged and
  filtered on the server. At 1,000 people the members answer an admin reads went from
  185 kB to 5.7 kB. The members answer no longer carries every open invitation, and the
  default spend answer carries 25 people.
- [server] A server of workspaces keeps its shared team agents per workspace (`agents.<ws>`),
  moved on the first start as the registry was.
- [server] On Postgres a second process reads only the documents written since its last
  look (`docs.seq`, `docs_head`), and an idle server takes in a key rotation or an admin
  grant within seconds. The folder store lets go of a closed session's log.
- [web] The stream says when an approval or a plan expired.
- `deploy/compose.yaml` can take the sealing secret from a file as a compose secret;
  `HENOSIS_KEYS_SECRET_REQUIRED` keeps the server from starting with none.
- [server] A server of workspaces keeps a document per workspace for its teams and
  projects, its people and its invitations, so one workspace's change no longer rewrites
  everyone's. A store in the old shape is moved on its first start; an older build started
  on a moved store sees no workspaces, so take a backup before upgrading
  (`docs/20_hosting.md`). At 200 workspaces and 20,000 people a member joining wrote 3,985 kB
  before and 5.6 kB after. One organisation keeps `orgs.json` and `users.json` whole.
- [web] An idle tab no longer polls the inbox, the glance and the unread chat: the server
  says so on the socket the tab holds (`you`), and a tab without one asks `GET /api/you`
  every 15 seconds. A tab with a session open made 20 requests a minute idle and now makes 2.
- [server] The audit trail keeps a bounded number of derived rows, and the folder store no
  longer keeps every log it reads: memory after the audit questions on a 10,000-session
  store went from 898 MB to 524 MB. A page deep in the trail and an export take about twice
  as long, because rows are derived again.
- [kernel] One event on a long session no longer copies its finished turns, notes and
  checkpoints: 12 ms to 0.5 ms per event at 32,000 events.

- [server] The members, the chat directory, the usage report and the audit trail are
  answered by page and filtered on the server; a manager's page is one request. Recorded
  audit rows are read as needed, and an export walks the trail a page at a time.
- [server] An open socket asks whether the server is there, so a frozen server is noticed
  in five to ten seconds. Retention does not count a join or a leave as activity. The
  `slack` and `github` commands answer their port at once, like `serve`.
- A person whose session a spend limit stops is told, and so is a person put on a private
  session's list.
- [web] Someone who only reads a project (it is another team's) is not offered a session to
  start there; the page says who can add them to the team.
- [web] One type family. The interface is set in Hanken Grotesk, with IBM Plex Mono for
  code, commands, paths and keys only. No serif, no italics, no letter-spaced capitals;
  numbers line up in tables. Fonts are served with the app. Colours are unchanged.
- [server] A server answers its port at once and says it is still loading (503 with
  `Retry-After`) until its store is read. A first page opens no project and no session:
  sessions are hosted when someone needs them and closed after ten minutes at rest.
- [server] An event is acknowledged only once the database has it.
- [server] A session that comes to rest lets go of its files, a claim ends after an hour of
  silence, and a blocked agent waits for what it is blocked on and takes no model turn
  meanwhile.
- [server] With the Postgres store, file contents, inboxes, saved searches and usage days
  are kept in the database, not on the server's disk.
- [server] A new deployment takes over the database from the old one in seconds, without a
  "try again" window.
- [web] The sidebar is one request on a slow beat, grouped by team, and draws a screen's
  worth. Long lists are drawn by page. Settings folds into sections with an index, a filter
  and pages. Counts say what they count.
- [web] New session opens on screen with the caret in its title, on a phone too. The key
  form links to where a key is made. A hosted workspace is not shown server commands.
- [web] After a short restart the app is back within a few seconds, not at the end of a
  fifteen-second wait.
- [server] The hosted function has no provider key of its own and no longer reads
  `ANTHROPIC_API_KEY`. A workspace's work runs on the key that workspace connected.
  `henosis serve --model claude` with the operator's own key works as before.
- [server] `HENOSIS_OFFLINE=1` blocks every provider call, workspace keys included; `0`,
  `false` and `no` mean off.
- [server] `HENOSIS_AUTO_JOIN` applies only to a `shared` server. On a server of workspaces a
  new sign-up is placed nowhere and makes or joins a workspace.
- [server] On a server of workspaces `GET /api/health` lists no sessions and no projects, and
  every route but `/api/auth` and health needs a signed-in person.
- [server] One instance serves a database at a time: it takes the store's lease before it
  loads anything, a second instance answers "try again" until the first is gone, and the
  documents (orgs, users, agents, invitations, keys) are read again before a write.

### Security

- A browser's push keys are sealed in the store, and `henosis keys rotate` seals rows kept
  before this. Signing out ends that device's notices. A mail's stop link survives a change
  of the sealing secret while the previous one is given.
- [server] A push subscription can name only a browser push service's host
  (`HENOSIS_PUSH_HOSTS` adds an operator's own), checked when it is saved and again when it
  is dialled, so nobody makes the server call an address of their choosing.
- [server] Every write to the database checks that this server still holds the lease, so a
  server that was frozen and woke after another took over writes nothing.
- [server] Where people sign in, nothing is read before they have. A one-organisation
  server with company sign-in answered reads (transcripts, files, search, memory, the
  directory, usage) to a request with no token; every route and socket now requires a
  signed-in person in oidc, Supabase and accounts modes, whatever the tenancy.
- [server] A socket opened with a token that has since expired is told and closed within a
  minute.
- [server] An unknown key in a spend-limit request is refused by name; nothing of the
  request is kept.
- [server] A workspace is invisible from outside. Every HTTP route and every websocket join
  and subscription checks membership; anyone outside is answered 404, as if the workspace did
  not exist; a session id that lives in another project is refused.
- [server] A model key is sealed with AES-256-GCM under a key derived with HKDF-SHA256 from
  `HENOSIS_KEYS_SECRET` and the workspace id, with the workspace id and provider bound in as
  associated data. No route answers the key again: the API shows its last four characters,
  who connected it and when. The server logs who connected or disconnected a key, never the
  key. Rotating the secret means every workspace connects its key again.
- [server] An invitation token is shown once and stored as a hash. Only an admin connects,
  replaces or disconnects the key, invites, changes roles or removes people; a workspace
  keeps at least one admin.
- [server] A group is read by its own people. A subscriber is sent the groups they are in
  and nothing of the others; a council's private word reaches its author, the model's owner
  and the chair's owner only; the HTTP state, the councils, search and kept searches follow
  the same rule. Nobody adds themself to a group of a team or a project.
- [server] On a server of workspaces an agent runs no command on the server's machine: the
  shell tool is not there. `henosis serve` for one organisation keeps it, with none of the
  server's environment passed to the command and no path outside the workspace's copy.
- [server] A group's scope is a team or a project of its own workspace, and a council never
  opens a project outside it. A kept search hears only what its keeper may read. People
  search answers the people of the searched workspace. A widget's vote answers the same for
  any project the person is not in. A workspace's shared agent ids are its own.
- [server] Taking a person out of a workspace reaches the sockets they have open, takes them
  out of its groups, and clears what their inbox and kept searches held of it; the open link
  they joined by does not bring them back. An admin made a member stops leading at once.
- [server] An invitation for an address is for a person whose sign-in proved the address;
  an anonymous sign-in is refused.
- [server] One process serves a database at a time (a lease), and the store never replaces
  what another writer stored: a session id one workspace holds cannot be taken over through
  another instance.
- [server] Every request body is read to a fixed size and a malformed one is answered 400;
  websocket frames, kept searches, push subscriptions, teams, projects, open invitations,
  council members and rounds, and writes per person all have a ceiling.

### Fixed

- The directory mapping's `userIdClaim` and `groupsClaim` take effect. They were stored and
  never read, so the user id was always `sub`. A change holds from the next sign-in, and
  changing `userIdClaim` on a live server gives everyone a new id.
- After a back-channel logout taken by one server, the first request at another was still
  answered. It is refused now.
- A money limit of $100 or more kept its cents in the store and showed rounded.
- The browser flows run in the full Chromium build in CI. Playwright's default headless
  shell has no notifications in it, so the flows for notices while the app is closed had
  failed in CI since they were added while passing locally.

- A new session is made with the plan-first setting and the token budget its creator chose,
  however busy the server is. The page could reach a busy server before the session was
  made, and the session was then made with defaults and the budget lost.
- [server] A workspace's history no longer slows it down. Three reducers copied their
  whole state for every event; a restart on fourteen months of a small company's use took
  13 minutes and now takes under 13 seconds on the same data.
- [server] Concurrent writes of one document on the Postgres store are no longer lost (a
  hundred people joining by invitation at once all join), and a database that goes away no
  longer ends the process: the server answers 503 and is back when the database is.
- [web] A 200-turn session's turn scrubber fits its track at any length.
- The hosted checks know the built-in accounts mode.
- [web] The landing page keeps one side gutter from 390 to 1440 px wide, its header never
  wraps, and on a phone the section links sit in a row under it. Its buttons go where they
  say: the repository, the quickstart, the editions. Its figures show the dial, the gate's
  tally and the council's table as the app draws them, its dark theme is the app's, and its
  Team edition says what is built and what is owed.
- [server] A plain kill (`Ctrl+C`, `SIGTERM`) ends the server: every client is told and
  reconnects, the process exits, and the port is free for the next one.
- [server] Acting from a toast no longer says a person joined the circle a second time, and
  the agent joins once, as the session is made, as "Ana's agent".
- [server] Keep and Retract work for every signed-in person the one-org server treats as a
  member.
- [server] The project board shows a waiting session as it is now (its tokens, its pending
  approval, its plan), not as it was at the end of its last turn.
- [server] A finished notice reads "Ana's agent finished plan, module, tests complete." A
  run the team refused is a "stopped" notice, never a finished one, and a council's step
  that was refused reports blocked.
- [server] Council sessions are titled with the task cut at a word, and a step's directive is
  the step itself; a notice names the session that holds a path by its title.
- [server] Usage shows a workspace's admin everyone's sessions; `owner=` filters by person.
- [server] The one-org server asks for its shared token before it names members' addresses
  or the key; addresses are for members and the key's last characters for admins.
- [server] Workspace errors are sentences.
- [cli] `henosis --help` lists `--host`, `HENOSIS_TENANCY` and `HENOSIS_KEYS_SECRET`.

## 0.1.0 — 2026-10-02

### Added

- Session as a hash-chained, branchable log with intent arbitration, approvals with quorum,
  fork and merge, and handoff with a computed brief.
- Fleet: claims on shared ground, lead directives, cross-session contentions, crews, the
  agents rail and team chat.
- Organisation memory with attribution, conflicts and compaction.
- Surfaces: web client, CLI, Slack adapter, desktop shell with a tray, mobile shell with push.
