# Performance

What the web client costs to open and to keep up with a running agent, measured, and what
this pass changed. Everything here comes from `node scripts/perf.mjs` run against a production
build; re-run it after any change to `apps/web` and update the tables.

## What changed

- **Event rendering is memoised.** `blocksOf` (the function that turns the log into stream
  rows) now folds only the events that arrived since the last render: it takes its previous
  result back as a carry (`BlockFold`) and walks the tail. Rows already built keep their
  identity; a row whose tool steps change is replaced, not mutated. Each row is a
  `memo` component (`BlockRow`, `StepLine`), and approval notices compare by value because
  the kernel clones the whole state on every event. `useIncrementalFold` in
  `apps/web/src/incremental.ts` is the generic hook; it falls back to a full fold whenever
  the list it is given is not an extension of the last one (branch switch, reconnect).
- **The rail stays out of the stream's renders.** `Sidebar` is memoised and `Shell` hands it
  a stable close handler, so a stream event no longer redraws every agent card.
- **Views load on demand.** `apps/web/src/views/lazy.ts` wraps the session, project and team
  views in `React.lazy`; `App` shows the shell with an empty column while a chunk is on its
  way, and warms all three chunks once the page is idle. Home stays in the entry chunk because
  it is the first thing a new browser renders.
- **Vendor code is split.** `vite.config.ts` puts React in one chunk and zod in another, so a
  deploy that touches only app code leaves 67 kB (gzip) of React in the browser and service
  worker caches, and so zod (12 kB gzip, only the kernel and the fleet reducer need it) is off
  the first paint.

## Method

`scripts/perf.mjs` reads `apps/web/dist` and prints three tables:

1. **Bundle.** Every chunk with raw, gzip and brotli sizes, and whether the first paint waits
   on it (reachable from the entry through static imports, modulepreloads and stylesheets).
2. **Time to interactive.** Headless Chromium (Playwright's, or `PW_CHROMIUM`) opens the built
   app from a local static server that gzips like a real host. Each run is a fresh browser
   context with the service worker blocked and third-party requests (the Google Fonts import)
   cut, so the numbers are about this app's network and JavaScript, not a cache or a font
   host. Two scenarios: the home page with no identity, and a deep link into a session with no
   Henosis server behind it. Two profiles: unthrottled, and Lighthouse's "fast 3G" with a 4x
   slower CPU. *View ready* is the moment the view's own content is in the DOM; *interactive*
   is the view being ready and the main thread then having no long task (>50 ms) for 500 ms.
   Median of 7 cold runs.
3. **Live events on a long session.** A stub websocket server answers the join with a
   200-turn session (1,404 events: a goal, then text and two tool calls per turn), waits for
   the composer to appear, and streams 40 more events one at a time, 150 ms apart. Per-event
   time is from the websocket message arriving to the DOM changing for it, which covers the
   fold, the render and the commit. Median of 3 runs, unthrottled and at 4x CPU.

Before is the tree at the start of this pass; after is this pass. Same machine, same
Chromium 141, runs back to back.

## Numbers

### Bundle

| | before | after |
|---|---:|---:|
| chunks | 1 js + 1 css | 7 js + 1 css |
| first paint waits on | 377.0 kB raw / 109.7 kB gzip (2 files) | 259.5 kB raw / 80.3 kB gzip (3 files) |
| loaded on demand | – | 120.5 kB raw / 34.0 kB gzip (5 files) |
| all | 377.0 kB raw / 109.7 kB gzip | 380.0 kB raw / 114.3 kB gzip |

After, by chunk:

| chunk | raw | gzip | brotli | on first paint |
|---|---:|---:|---:|---|
| react | 216.5 kB | 67.3 kB | 58.0 kB | yes |
| index (app shell, Home, rail) | 22.8 kB | 8.2 kB | 7.3 kB | yes |
| index.css | 20.2 kB | 4.8 kB | 4.2 kB | yes |
| zod | 54.0 kB | 12.4 kB | 11.0 kB | lazy |
| SessionView | 26.1 kB | 7.9 kB | 7.1 kB | lazy |
| client (kernel + websocket client) | 17.4 kB | 6.3 kB | 5.5 kB | lazy |
| Project (fleet reducer) | 16.6 kB | 5.2 kB | 4.7 kB | lazy |
| Team | 6.6 kB | 2.2 kB | 2.0 kB | lazy |

### Time to interactive (median of 7 cold runs)

| profile | scenario | | DOMContentLoaded | first render | view ready | interactive | long tasks | transfer |
|---|---|---|---:|---:|---:|---:|---:|---:|
| local | home | before | 82 ms | 95 ms | 95 ms | 95 ms | 0 | 110.3 kB |
| | | after | 64 ms | 75 ms | 75 ms | **75 ms** | 0 | 81.2 kB |
| local | session deep link | before | 78 ms | 91 ms | 91 ms | 91 ms | 0 | 110.3 kB |
| | | after | 63 ms | 76 ms | 119 ms | **119 ms** | 0 | 117.0 kB |
| fast 3G, 4x CPU | home | before | 1044 ms | 1095 ms | 1095 ms | 1104 ms | 1 (127 ms) | 110.3 kB |
| | | after | 860 ms | 912 ms | 912 ms | **912 ms** | 1 (89 ms) | 81.2 kB |
| fast 3G, 4x CPU | session deep link | before | 1052 ms | 1101 ms | 1101 ms | 1101 ms | 1 (131 ms) | 110.3 kB |
| | | after | 873 ms | 938 ms | 1348 ms | **1348 ms** | 2 (161 ms) | 117.0 kB |

### Live events on a 200-turn session (median of 3 runs)

| profile | | snapshot folded and shown | per event (median) | per event (p95) | all 40 live events |
|---|---|---:|---:|---:|---:|
| local | before | 622 ms | 6 ms | 10 ms | 283 ms |
| | after | 628 ms | **3 ms** | **4 ms** | **102 ms** |
| 4x CPU | before | 2830 ms | 27 ms | 46 ms | 1187 ms |
| | after | 3061 ms | **11 ms** | **21 ms** | **481 ms** |

### The bundle since then

The tables above are the measurement of that pass and are kept as it was. The app has grown
since: the approvals queue, the inbox, groups and chats, the memory browser, search,
settings, the share sheet and the charts each load as their own chunk, and the stylesheet
carries the vibrant theme. `node scripts/perf.mjs --no-browser` on 20 October 2026:

| chunk | raw | gzip | on first paint |
|---|---:|---:|---|
| react | 216.5 kB | 67.3 kB | yes |
| index (app shell, Home, rail, overlays) | 200.4 kB | 67.0 kB | yes |
| index.css | 169.1 kB | 31.5 kB | yes |
| zod | 54.0 kB | 12.4 kB | yes |
| SessionView | 74.1 kB | 22.2 kB | lazy |
| ChatView | 30.4 kB | 8.7 kB | lazy |
| Project | 20.5 kB | 6.5 kB | lazy |
| Memory | 19.7 kB | 5.7 kB | lazy |
| Team | 15.0 kB | 4.5 kB | lazy |
| Approvals | 14.9 kB | 4.7 kB | lazy |
| Settings | 14.0 kB | 4.4 kB | lazy |
| Inbox, Search, viz, ShareSheet | 30.0 kB | 10.6 kB | lazy |

First paint waits on four files, 178 kB gzip; the entry chunk and the stylesheet are where
the growth is, and zod is back on the first paint. The time-to-interactive and live-event
runs were not repeated; re-run the full script before quoting them for this build.

## Reading the numbers

- The first paint carries 27% fewer gzipped bytes and is interactive about 20 ms sooner on a
  fast machine and about 190 ms sooner on a slow phone. The shell appears earlier in every
  scenario (*first render*).
- Keeping up with a running agent costs half what it did: on a 200-turn session each new
  event takes 3 ms instead of 6 locally and 11 ms instead of 27 on a slow CPU, and the p95
  came down more than the median because the old path re-rendered every row on every event.
  The gain grows with the length of the session; the old cost was linear in it.
- A **cold deep link** into a session (a notification opened in a browser that has never
  loaded Henosis) now waits one extra round trip for the session chunk: +28 ms locally, +250 ms
  on fast 3G. Three things make this the right trade: the view chunks are fetched as soon as
  the page is idle, so a navigation inside the app never waits; the service worker caches
  `/assets/` cache-first, so the second deep link is instant; and the chunk hashes are stable
  across deploys that do not touch them, so React and zod stay cached from one release to the
  next.
- Folding the snapshot itself is unchanged, about 620 ms locally and 3 s at 4x CPU for 1,404
  events, and it is the one long task on the way in. That cost is in the kernel, not the
  client; see below.

## Follow-ups, in order of payoff

1. **The reducer clones the state on every event.** `reduce` in `packages/kernel/src/state.ts`
   starts with `structuredClone(prev)`, so folding a snapshot is quadratic in the number of
   turns, and every live event clones the workspace and the turn list before touching a few
   fields. A copy-on-write reducer, or cloning only the records an event writes, would cut the
   snapshot fold by an order of magnitude and would also give React stable references to
   compare, which would let `ApprovalNotice` drop its by-value comparator. This is a kernel
   change with determinism tests behind it, so it was left out of a client pass.
2. **One HTTP request per event.** `SessionView` refetches `/api/projects/:id/sessions` whenever
   `state.seq` changes, to keep the Team pill fresh. It is off the main thread, but on a busy
   session it is a request every few hundred milliseconds; keying the fetch on the events
   that change crews and people, or on a coarse interval, would be enough.
3. **The font import is render-blocking.** `tokens.css` starts with `@import` of the Google
   Fonts stylesheet, so the first paint waits one round trip to that host before any of the
   app's own CSS applies (the harness cuts it, real browsers do not). A `<link rel="preload">`
   or moving the import to a `<link>` in `index.html` lets the fonts load alongside the app.
   `tokens.css` is copied verbatim from `design/`, so the change belongs there.
4. **Step output is sliced on open.** `StepLine` splits a tool's output on every open; long
   outputs could be trimmed once in `blocksOf`.

## Re-running

```bash
pnpm build
node scripts/perf.mjs                      # bundle, time to interactive, live events
node scripts/perf.mjs --no-browser         # bundle only, no Chromium needed
PW_CHROMIUM=/path/to/chrome node scripts/perf.mjs --runs 9 --json perf.json
```

The script is read-only against `apps/web/dist`, serves it on an ephemeral port, and needs no
Henosis server: the stub websocket inside it plays the long session.

## The server at size

What the server costs to start and to answer a first page when the store is large, and what
changed so that it no longer loads everything. The web client's numbers are above; these are
the server's.

### What changed

- **A project opens from its own ledger.** The ledger names the project's sessions. Opening a
  project used to read every session log in the store, for every project, to find its own.
- **A session is hosted when it is needed.** Opening a project hosts only its live sessions
  (working, or waiting on a person). A session at rest is hosted when someone reads or writes
  it and its host is closed again after ten minutes at rest with nobody attached
  (`sessionIdleMs`). Before, every session ever made stayed in memory.
- **The glance and the lists read summaries.** Each project has a small summary (how many
  sessions, how many open, how many live, and a card for each live session), kept current as
  events arrive and stored one document per workspace (`rail.<org>`). `GET /api/glance` and
  `GET /api/rail` read only those, so the first page opens no project. Before, the first
  glance opened every project of the person.
- **After a start the live sessions come back by themselves.** A few seconds after the
  first request the server begins to open, one project a second, the projects whose summary
  lists a live session: first those where an agent was in the middle of a turn, then those
  where a session waits on a person. A turn resumed this way does not ask again for the
  approval it was already waiting on.
- **A list row is small.** A row of `GET /api/projects/:id/sessions` no longer carries the
  briefs the session was given (4 kB each); they are read with the one row
  (`.../sessions/:s/row`). `?limit=` and `?before=` read the list by page.
- **Fan-out is written once.** An event that goes to many sockets is serialised once. A join
  is told in one presence message, not two, and a client that asks for it
  (`join` with `presence: "delta"`) is sent who changed instead of the whole list.
- **A blocked turn waits** and a finished session holds no files: see
  `13_fleet_collaboration.md`.

### Numbers

One workspace of 1,000 people, 200 projects and 10,000 finished sessions on the folder store
(265 MB; the customer-profile run's seed), `henosis serve` with `HENOSIS_TENANCY=workspaces`,
4 cores, a quiet machine. "Before" is the build this pass started from.

| | Before | After |
| --- | --- | --- |
| Start to first answer | 4.4 s | 4.8 s |
| Memory after start | 121 MB | 121 MB |
| First glance after a start | not answered in 300 s; the work behind it took 498 s | 0.35 s |
| Projects and sessions opened by the first glance | 200 and 10,000 | 0 and 0 |
| Memory after the first glance | 1,790 MB | 199 MB |
| Glance, warm (median) | 34 ms | 1.3 ms |
| `GET /api/rail` for 200 projects | no such route | 6 ms, 326 kB |
| Sessions list of the busiest project (240 sessions) | 450 kB | 188 kB; a page of 50 is 39 kB |
| Every project's sessions list, 200 requests | 18.8 MB | 7.9 MB |
| Memory with every project open | 2,110 MB | 290 to 410 MB |

What these do not show:

- **Opening a project still folds its ledger**, and the first project opened folds the team
  memory. On this store that is 3 s for the busiest ledger and 11 s for the memory. Asking for
  every project's list right after a start, as the web rail still does, took 81 s the first
  time (it was part of the 498 s before). That cost is the ledger and memory reducers', which
  copy their state on every event; it is not touched here.
- **Start time is the chat fold**, for the same reason, and is unchanged.
- **Reads that walk every session got slower**: `GET /api/usage` went from 0.28 s to 1.2 s
  on this store, because a session at rest is now read from the store instead of from memory.
  Search, the audit trail and the export read the store the same way.
- **A store from before summaries were kept** is summarised on its first glance by one pass
  over each ledger (0.35 s for the 200 here), and its left-over claims are released a few
  hundred at a look.

The same build on three working days of a 250-person company (150 projects, 1,598
sessions, 191 approvals waiting; the customer-profile run's folder store), on a busy machine:
start to first answer 129 s, which is the chat fold; then `/api/me` 7 ms, the first glance
0.35 s with no project opened, `GET /api/rail` 4 ms and 219 kB. In the customer-profile run
the first glance on that store came 268 to 544 s after the server was stopped. The first
project opened afterwards still waited more than 300 s, on the team memory fold.

A blocked plan-first turn, with the scripted model (goal "Build a billing page and deploy it.
Read https://example.com/spec first", plan rated 5, the read refused):

| | Before | After |
| --- | --- | --- |
| Turns | 200 | 1 |
| Model calls | 401 | 3 |
| Tokens | 1,429,067 | 5,336 |
| Events written | 1,212 | 18 |

Presence in one session of 22 people: an arrival used to send every client the whole list
twice (2.5 kB each time; 34 kB each time with 300 people). It now sends the list once, and a
client that asked for changes is sent 0.16 kB whatever the size of the room.

### What is not done

- The chat, the memory and the ledger are still folded whole and sent whole on a plain
  subscribe. A windowed ledger subscription exists (`project.subscribe` with `tail`), and the
  memory feed takes `?limit=`; the chat snapshot and `GET /api/usage` are not paged.
- The chat directory (`GET /api/chat/:org/directory`) still opens every project of the
  workspace to list its agents.
- The benchmark watcher still looks at every session of the workspace; a session at rest is
  read from the store once per start for it.
- The idle times are options of `HenosisServer` (`sessionIdleMs`, `claimIdleMs`); `henosis
  serve` has no flag for them yet.

## The web app at size

The same three testers found the web app unusable at size even where the server answered: a
rail that asked every project for its sessions every 8 seconds and drew every session ever
made, pages that built a list row for every person, session and memory entry, and a Settings
page 58 screens tall.

### What changed

- **The rail is one request.** `apps/web/src/rail.ts` reads `GET /api/rail` once for all the
  person's projects: when the rail mounts, every 30 seconds while the tab is on screen, when
  the tab wakes, and when something in the app says the fleet changed. A hidden tab asks
  nothing. No page asks a project for its whole list of sessions any more.
- **The rail draws a screen, not a company.** Up to 24 projects, every project is listed with
  its latest sessions, as before. Past that, only the projects with something of the reader's
  or something live are drawn (twelve at most, five cards each), under their team's name, the
  reader's own first; every other project is behind "N more projects", which opens to a page
  of names by team with a filter. The session on screen draws its own card from what its page
  knows (who is here, who drives, what it spends).
- **One definition for each count.** The Agents heading says "12 working, 3 waiting on you":
  the first is the server's live count less the sessions that wait on a person, the second is
  the glance's needs-you figure. The home page says the same two and "N open across M
  projects". The Approvals row carries the approvals the reader can still vote on. A project's
  lede says "3 live of 240 sessions" from the server's own counts. A figure past 99 on the
  manager's page is said with what it counts ("3 approvals, 1 plan, 5,962 contentions").
- **Lists are read and drawn by page** (`apps/web/src/paged.ts`, `views/ListTools.tsx`). A
  project's board shows the live sessions and the newest 30 (`?limit`, `?phase=live`), and
  "Show 30 older" fetches the page before (`?before`), added below what is on screen. The
  project's ledger is subscribed with `tail: 200`. The memory page reads the latest 100
  entries; a workspace with more gets its scope and search answered by the server and an
  older page on request (`memoryFeed.ts`). The new-group sheet lists the first 30 people and
  agents that match what is typed. Contentions, members and the manager's cards show a page
  with "show more".
- **A session reads little of its project.** The session page asks for its project's latest
  50 sessions when its people or its turn change, not the whole list on every event, and
  joins with `presence: "delta"`.
- **Settings folds.** Each section folds and a sticky index names them all. People,
  invitations, projects and team agents show ten (agents five) at a time with a filter. In a
  workspace of more than 25 people the Network, Connectors, Follow-ups, Spend limits and Data
  cards are closed until asked for, and are not loaded until then.
- **A busy server gets one line.** A 503 with `Retry-After` (the server is loading, or its
  database is away) puts one sentence at the top ("The server is starting up. Trying again in
  3 seconds."). A read waits and asks again by itself; a write is not sent twice and fails
  with the same sentence (`apps/web/src/busy.ts`).
- **The turn scrubber fits at any length.** It draws as many marks as its track has room
  for, always the first turn, the one in view and now; every turn is still one arrow key
  away, and Page Up and Page Down move ten.

### Numbers

The F10 tester's S folder store (1,000 people, 200 projects, 10,000 sessions), a warm server,
Chromium at 1440 by 900, signed in as an admin. "Usable" is sign-in or navigation until no
request has been in flight for a second, on a quiet machine; the same pages took two to four
times as long while other work held every core.

| | Before | After |
|---|---|---|
| Home: usable | 10.6 s | 0.2 s |
| Home: requests, JSON | 608, 23.7 MB | 9, 0.4 MB |
| Home: DOM nodes | 111,764 | 332 |
| One idle tab, requests a minute | 1,576 (61.7 MB) | 20 (0.7 MB) |
| Project page: usable | 11.0 s, the project already open | 2.3 s, opening the project |
| Project page: requests, JSON | 650, 28.5 MB | 18, 0.8 MB |
| Project page: DOM nodes | 117,470 | 1,139 |
| Settings: usable | 10.7 s | 0.3 s |
| Settings: DOM nodes, height | 133,691, 165,955 px | 1,402, 10,525 px |
| Memory: DOM nodes | 146,330 | 1,140 |
| New group: DOM nodes | 113,533 | 1,123 |
| Manager's page: usable, requests, DOM nodes | 11.6 s, 1,260, 119,826 | 3.2 s, 74, 2,149 |

On the mid tester's store, the 200-turn session's scrubber ended 666 px past the page on a
desktop and 64 px past it on a phone; it now ends at the track's edge on both (51 marks at
1280 px, 26 at 390 px).

### What is not done

- The idle tab's 20 requests a minute are the rail (2), the inbox, the glance and the chat's
  unread counts (6 each). The last three still poll every 10 seconds. The rail's answer is
  326 kB at this size, since it lists eight sessions at rest for every project.
- The members, the directory, the usage report, the audit page's person filter and the
  manager's page were whole lists here; "Lists at the size of a company" below is what they
  are now.

## Lists at the size of a company

The answers that were whole lists are pages now, filtered on the server, and answered from
what is already summarised.

### What changed

- **`GET /api/workspaces/:org/members`** answers a page (50 unless `limit` asks, 200 at
  most) with `q` (name, address, id) and `role`, and says how many people there are and how
  many matched. A change to a member is answered with the page the person was looking at.
  Settings asks for ten at a time and sends what is typed to the server. An admin's answer
  carries the invitations that are still open (at most `HENOSIS_MAX_INVITES`), no longer the
  used and withdrawn ones.
- **`GET /api/chat/:org/directory`** answers a page of people, of agents and of member models
  (50 each unless `limit` asks), filtered by `q`, with totals. It opens no project: the
  agents are the sessions each project's summary lists (the live ones and the latest eight
  at rest), with what each is on and what it has spent kept in the summary. `ids` and
  `sessions` name the people and agents the page must be able to name whatever page they are
  on (the members of the groups on screen). The new-group sheet asks the server for what is
  typed. A session that has been at rest for long is not offered by the directory; it is on
  its project's page.
- **`GET /api/teams/:team/board`** is the manager's page in one request: each project of the
  team with its live sessions and its latest twenty (`recent`, 100 at most), the people its
  ledger names and what is contended.
- **`GET /api/usage`** sends its two long lists a page at a time (`sessions`, `people`: 100
  unless asked, 500 at most) with `sessionsTotal`, `usersTotal` and `turnsCounted`; the
  totals, the projects, the providers and the forecast are still over everything in scope.
  It reads only the ledgers and logs in scope (a report on one project used to read every
  log on the server), and what a session at rest added is kept in memory once counted, so a
  second report reads no log. The memory is the process's: the first report after a start
  reads each log in scope once.
- **The audit trail** (`GET /api/governance/:org/audit`) is picked a page at a time out of
  the stream of rows, without building and sorting the whole trail. The recorded rows
  (`audit-rows.<workspace>.<n>`, documents of 500) are no longer all in memory: a server
  counts them from the names of the documents and the length of the last, reads the
  documents a question needs, and keeps 16 of them (8,000 rows) at the most. An export walks
  the trail a page of 10,000 rows at a time. The person filter is a name typed and looked up
  among the workspace's members; the project filter lists the workspace's projects. A page
  that would begin past the first 20,000 rows is refused with a sentence that says to narrow
  the filter or export.

### Numbers

One workspace of 1,000 people, 200 projects in ten teams, 10,000 finished sessions (one
turn of the scripted model each) and 20,000 recorded audit rows on the folder store (455 MB),
made and measured with `scripts/lists-at-size.mjs`. "Before" is commit 21dfe2a. Each route
was asked once after a start (cold) and five more times (warm, the median); the machine was
doing other work, so two runs of each build are given as a range.

| | Before | After |
| --- | --- | --- |
| Members, as a member reads them | 76 kB (all 1,000), 3 to 5 ms | 3.9 kB (50 of 1,000), 2 to 5 ms |
| Members, a name typed | 76 kB (the filter was the page's) | 0.2 kB, 1 to 3 ms |
| Directory | 2,461 kB; 860 to 1,890 ms cold, 51 to 112 ms warm; opened all 200 projects (memory 144 to 351 MB) | 29 kB; 21 to 59 ms cold, 6 to 10 ms warm; opened none (memory 118 to 122 MB) |
| Directory, a name typed | 2,461 kB | 0.4 kB, 5 to 12 ms |
| Manager's page, a team of 20 projects | 60 requests, 1,757 kB, 67 to 94 ms with every project already open | 1 request, 600 kB, 8 to 12 ms |
| Usage of the workspace | 2,347 kB; 943 to 1,421 ms cold, 789 to 1,504 ms warm; memory to 1,407 MB | 188 kB; 1,778 to 3,034 ms cold, 85 to 178 ms warm; memory to 440 MB |
| Usage of one project | 673 to 1,539 ms (every log on the server was read) | 2 to 5 ms |
| Audit, first page | 112 kB; 2,182 to 2,732 ms cold, 117 to 159 ms warm | 78 kB; 1,998 to 3,397 ms cold, 207 to 417 ms warm |
| Audit export, CSV (30,000 rows, 6.5 MB) | 193 to 325 ms | 1,378 to 2,327 ms |
| Memory after start | 139 to 140 MB | 102 to 114 MB |
| Memory after all of the above | 1,608 to 1,712 MB | 1,236 to 1,283 MB |

Three of these got slower, on purpose or as a cost:

- The first usage report after a start folds the 200 ledgers and reads the 10,000 logs once
  (before, the directory had already paid for opening every project). Every report after it
  is about a tenth of what it was.
- An audit page on the folder store reads the documents of recorded rows from disk as it
  walks them, since only 16 are kept. On Postgres the documents are already in the mirror's
  memory and that cost is not there.
- An export makes one pass over the trail for every 10,000 rows it sends, in exchange for
  holding one page at a time.

### What is not done

- The memory after an audit question was still large (1.2 GB here): the rows derived from
  the 10,000 session logs were computed once per session and kept. They are bounded now; see
  "A server of workspaces, an idle tab and the audit trail" below.
- The usage report's `byProject` still lists every project, and the spend view lists every
  project that spent this month.
- A project with more than 500 sessions shows a budget only on the 500 that spent the most.

**A second round** paged what the first left whole (`packages/server/test/pagedMore.test.ts`,
the last flow of `apps/web/test/lists.spec.ts`). Measured with the same script on a store of
1,000 people, 200 projects and 2,000 sessions, the build before against this one:

| What is asked | Before | After |
| --- | --- | --- |
| A workspace's members, read by an admin (the answer carried every open invitation) | 185.3 kB | 5.7 kB |
| The open invitations, a page of ten (`GET .../invites?state=open&limit=10`) | 181.5 kB | 1.9 kB |
| The spend limits, as the card reads them (`GET .../spend?limit=10`; a row per member before) | 172.5 kB | 36.0 kB |
| The usage of the workspace (`byProvider` named every person under each provider) | 183.8 kB | 76.5 kB |
| The audit trail's first page (its filter was offered all 200 projects) | 77.7 kB | 69.4 kB |
| The audit trail, one person's rows | 15.0 kB | 6.7 kB |
| A project for the trail's filter, found by name (`GET .../audit/projects?q=`) | no such route | 0.1 kB |
| A member model for the convene sheet, found by name (`GET .../directory?q=&limit=12`) | the sheet drew the first 50 and could not find the rest | 1.4 kB |

The times did not move (2 to 5 ms warm for each). What is left of the spend answer is its
200 projects, each with a month's use.
- Every team and project of every workspace was still one document (`orgs`), and every
  person one (`users`), and the three polls of an idle tab were as they were. Both are
  changed in the section below.

## A server of workspaces, an idle tab and the audit trail

Three things the lists work left as they were, measured and changed here.

### What changed

- **A document per workspace.** On a server of workspaces (`HENOSIS_TENANCY=workspaces`)
  every team and project used to be one `orgs` document, every person one `users` document
  and every invitation one `invites` document: one workspace's change wrote all of it, and a
  second process read all of it again. Now each workspace has its own: `org.<workspace>` (its
  teams and projects), `people.<workspace>.<0-f>` (its people, sixteen documents by the hash
  of the person's id) and `invites.<workspace>`. A change writes the one or two documents it
  touches, and a second process reads those and brings its registry up to date from them
  alone (`OrgRegistry.reload(changed)`). The store is moved the first time a server of
  workspaces starts on the old shape (`20_hosting.md`, "A document per workspace"). A
  one-organisation server keeps `orgs.json` and `users.json` whole, as they are edited by hand.
- **No polls for what waits on you.** A tab asked for the inbox, the glance and the unread
  chat every ten seconds each. Now each socket a tab holds (a session, a project, a chat) asks
  once to be told (`{"type":"you"}`), and the server answers with three figures and a mark
  for each (`{"type":"you","inbox":n,"glance":n,"chat":n,"marks":{...}}`), again when one
  of them changes for that person: to that person's sockets only, at most once a second. The
  tab reads a list again only when its mark moved. The notifier says when an inbox changed,
  a project's summary when the glance may have, the chat log when a group's unread did. A tab
  that holds no socket asks `GET /api/you` for the same figures every 15 seconds. The glance
  is also read once a minute while agents run, for their count and the day's tokens, which
  are not part of what waits on a person.
- **The audit trail keeps a few rows, not every session's.** The rows derived from a
  session's log were kept for every session once computed. Now a few figures are kept per
  session (how many rows, between which times, asked by whom, of which kinds) and the rows of
  the sessions read last, 2,000 rows at the most. A page takes the sessions the latest first
  and derives the rows of a session only when one of them can be on the page or when the
  figures cannot say how many of its rows match; every other session is counted from its
  figures. The folder store no longer keeps in memory every log it was asked to read, only
  the ones it writes and the sixteen read last.
- **One event on a long session copies less.** The kernel's `reduce` copied a session's
  whole state for every live event (the server for each event it appends, the browser for
  each it is sent). The finished turns, the notes and the checkpoints only grow at the end
  and are never changed once there; they are now shared with the state before: not copied
  at all for an event that adds to none of them, copied as a list of the same entries for
  one that does. The rest of the state (people, directives, approvals, plans, the open
  turn) is still copied whole for each event.

### Numbers

**The registry.** 200 workspaces and 20,000 people (100 in each) on the Postgres store
(pg-mem), with two processes: the first makes the change, the second reads what changed and
brings its registry up to date. `node scripts/registry-at-size.mjs`, median of five. "Before"
is commit f549fc0.

| | Before | After |
| --- | --- | --- |
| A member joins: written | 2 documents, 3,985 kB | 2 documents, 5.6 kB |
| A member joins: the call, then until stored | 35 ms, 294 ms | 1.5 ms, 4.3 ms |
| A member joins: read again by a second process | 2 documents, 3,985 kB; 92 ms to read, 97 ms to take in | 2 documents, 5.6 kB; 8 ms, 0.8 ms |
| A team is added: written | 1 document, 106 kB | 1 document, 0.7 kB |
| A team is added: read again by a second process | 106 kB; 2 ms to read, 98 ms to take in | 0.7 kB; 6 ms, 0.6 ms |
| A person is made a team's lead: written | 1 document, 3,481 kB | 1 document, 1.8 kB |
| A person is made a team's lead: until stored | 28 ms, 223 ms | 0.1 ms, 1.3 ms |
| Documents of the registry | 3 | 3,598 |

The move itself, once: 3,598 documents (4.2 MB) written in 8.9 s on pg-mem, which is slower
than a database at writing many small rows. A second process asks for the versions of all
3,598 documents to find the two that changed, which is the 5 to 8 ms in the table.

**An idle tab.** One signed-in tab on a server of workspaces, nothing happening, requests in
60 seconds counted in Chromium (`node scripts/idle-tab.mjs`).

| | Before | After |
| --- | --- | --- |
| A session open (the tab holds a socket) | 20: inbox 6, glance 6, unread chat 6, rail 2 | 2: rail 2 |
| The inbox page (no socket) | 20: the same | 6: `/api/you` 4, rail 2 |

A mention from another person is on screen in the idle tab within about a second (the
browser flow asserts under 9), where a poll took up to 10.

**Memory after an audit question.** The store of "Lists at the size of a company" (10,000
sessions, 20,000 recorded rows, 455 MB on disk). What the server still holds after a
collection (`node --expose-gc scripts/audit-heap.mjs`), and the process's memory as
`scripts/lists-at-size.mjs measure` reports it:

| | Before | After |
| --- | --- | --- |
| Heap at start | 27 MB | 28 MB |
| Heap after a first page, one person's rows, a later page and an export | 179 MB | 49 MB |
| Process memory after the audit questions alone (`--only audit`) | 898 MB | 524 MB |
| Process memory after every route of the lists measure | 1,265 MB | 811 MB |
| First page, cold then again | 1.6 s, 130 ms | 1.6 s, 127 ms |
| One person's rows | 120 ms | 117 ms |
| A page 19,000 rows in | 545 ms | 1,304 ms |
| Export of 30,006 rows, a page of 10,000 at a time | 1.0 s | 2.2 s |

The process's memory is larger than what is kept because Node gives memory back slowly; the
heap after a collection is what the server holds. Two things got slower, as the cost of not
keeping the rows: a page far into the trail and an export derive the rows of the sessions
they pass again (here, all 10,000 for the page 19,000 rows in). A first page, a filtered
page and the count are as fast as they were.

**One event on a long session.** A session of 32,003 events (4,500 turns of two tool calls
each) with 500 people in it, a state of 3.3 MB as JSON. `reduce` of one more event, median
of 30 (`node scripts/reduce-at-size.mjs`):

| | Before | After |
| --- | --- | --- |
| A note | 12.1 ms | 0.46 ms |
| A turn starts | 12.0 ms | 0.43 ms |
| A tool is asked for | 10.9 ms | 0.46 ms |
| A person joins | 11.2 ms | 0.53 ms |

### What is not done

- `reduce` is not yet the copy-on-write the chat, the memory and the ledger have
  (`packages/kernel/src/draft.ts`): what is left of the cost is the copy of everything but
  the turns, the notes and the checkpoints, and it grows with the people, the directives
  and the plans of a session.
- A second process asked for the version of every document to find the ones that changed.
  It now asks for the documents written since its last look
  (`packages/server/test/storeChanged.test.ts`: of 300 documents with three changed, a look
  reads the three rows that say so and the three documents; with nothing changed it reads
  no document row). Every five minutes it still asks for every version.
- The folder store kept a copy of every log it had written for as long as the process
  lived. It drops the copy when the session's host is closed as idle
  (`packages/server/test/storeReads.test.ts`).
- The first audit question after a start still reads every session's log once, to make the
  figures kept of it. They are in memory only and are made again after a restart.
- A filter by destination, or two of person, kind, action and "changed" at once, is counted
  from the rows of every session that can match, not from the figures.
- The agents at work and the day's tokens in the glance are as old as its last reading: up
  to a minute while agents run.
- The folder store keeps every log it has written since it started. A session that is let
  go is not dropped from it.
