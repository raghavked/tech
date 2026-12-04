# Governance: the audit trail, spend limits, export, retention and legal hold

Governance is being able to answer four questions about any session a year later: which agent
ran, who asked it to, what data it touched, and what it changed. A company also needs to cap
what its agents spend, to take out what its team created, and to decide how long it is kept.
This document says how Henosis does each, and where it stops short.

Everything here belongs to one workspace. On a server of workspaces a person outside it is
answered 404 by every route, as for a workspace that does not exist.

## The four questions

| Question | Where it is answered |
| --- | --- |
| Which agent ran | The row's agent (its name in the session, the member model's name in a council, the desk, the skill writer, the guard screen), the provider whose API answered and the model id. From `agent.turn.started` and `agent.model.completed` in the session log, `council.said` in the chat log. |
| Who asked | The people whose directions the turn started from: the authors of the directives given since the turn before (a lead's project directive counts as the lead's), else whoever gave the direction still in force. For a council, the person who convened it. For the desk, the asker. |
| What it touched | Files read, web hosts reached, connectors read, skills read, and how many times it looked in memory. Names and counts. Never what a file says or what a tool returned. |
| What it changed | Files written or deleted with the lines added and removed, commands run, what was sent out and to which host, connector or person, memory entries written (by kind and key), plan steps done. What was held for approval, and who approved or denied it. |

Each row also carries its **log position**: the branch, the first and last event of the turn
by number, and those two events' ids. An event's id is the SHA-256 of the event, and each
event names the one before it, so the position can be checked against the chain. The **Verify**
action has the server hash a session's log again, every event on every branch
(`ChainLog.verify()` in the kernel), and say whether it is intact; if it is not, it names the
branch, the event and what is wrong. "Verify all" does the same for every session in the
query and says how many logs hold.

## The audit trail

`GET /api/governance/:org/audit`, and the page `#/audit/:org`, linked from Settings,
Workspace, Data and from a session's Details.

One row per agent run:

- a turn of a session's agent, on any branch;
- a council member's answer (one row per answer, the chair's plan included);
- a desk answer;
- a skill draft;
- a guard screen (the workspace's model asked whether a call should wait for a person);
- and the acts that are not runs but belong in the record: a workspace export, a deleted
  session, a change to the spend limits or to retention, and an admin's acts (see "An admin's
  acts" below).

Nothing in a row is a new source of truth about what an agent did. The rows of sessions and
councils are folded from the hash-chained logs each time they are asked for
(`packages/server/src/audit.ts`). The store holds only what a log does not: the document
`audit` (the clock) and the documents `audit-rows.<workspace>.<n>` (the rows below):

- **When.** A log's own clock is logical, so the server writes down the wall-clock time of
  every turn's start and every council answer as it happens. A run from before the server did
  this has no time: it is listed after the runs that have one, says "Before times were kept",
  and is passed over by a filter on dates.
- **Runs and acts with no log of their own.** A desk answer, a skill draft, a guard screen,
  an export, a delete, a settings change, an admin's act.
- **Rows of deleted sessions**, with their content fields emptied (see Retention).

**These rows are added to and never dropped.** There is no cap. They are kept 500 to a
document, in the order they were recorded, so one more row rewrites one small document and
no old one. (Before, a workspace kept its newest 20,000 in one document and the oldest were
dropped without a word. A store from then is read as it is: its rows move into the new
documents the first time the server starts.) One row is completed after it is first written:
a desk answer's, within two minutes, when the desk adds what it read. After that no row is
rewritten. The rows are held in memory, as every document of the store is; a workspace with
millions of them needs the memory for it.

### An admin's acts

Who changed what in the workspace is in the trail, as rows of kind `admin` (and `policy` for
limits and retention, `export` and `delete` as before). A row names who did it, when, a short
word for the act in `outcome`, and one sentence in `note`:

| `outcome` | When |
| --- | --- |
| `workspace made`, `workspace renamed` | a workspace is made or renamed |
| `member joined`, `member removed`, `member left` | an invitation is accepted; a person is removed or leaves |
| `role changed` | a person is made an admin or a member |
| `team changed` | a person is placed in a team, made its lead, or taken out |
| `team added`, `project added` | a team or a project is added |
| `invitation made`, `invitation withdrawn` | never the link or its token |
| `key connected`, `key disconnected`, `default provider set`, `model changed` | never the key or its last characters |
| `network policy set`, `guard set`, `host allowed`, `host removed` | the firewall's settings |
| `provider code set` | code at the provider was turned on or off (docs/21_network_and_guard.md) |
| `connector added`, `connector changed`, `connector removed` | never a token; a personal connector is not named |
| `spend limits set`, `retention set` | kind `policy` |
| `hold placed`, `hold lifted` | with the reason given |
| `trail exported` | the audit trail was downloaded as CSV or JSON |
| `session taken over` | an admin took over a leaver's private session |
| `admin granted` | whoever runs the server made a person an admin from the command line |
| `directory mapping set` | the single sign-on mapping of a one-organisation server changed |

An act is a change, so `changed=1` lists it, and `agent=admin` lists these rows alone. They
have no project, so a lead, who reads the projects they lead, does not read them: they are
the admins'. A sign-in is not a row, and neither is a read.

### The row's fields

| Field | What it holds |
| --- | --- |
| `at` | When the run started, in ms. Null for a run from before times were kept. |
| `kind` | `turn`, `council`, `desk`, `skill-draft`, `guard`, `export`, `delete`, `policy`. |
| `agent`, `provider`, `model` | Which agent, whose API, which model id. |
| `askedBy` | The people who asked, by id and name. |
| `spender` | Whose spend the tokens count as: a session's owner, a member model's owner (the convener for a shared team agent), the desk's asker. |
| `projectId`, `sessionId`, `title`, `branch`, `turn` | Where it ran. |
| `outcome` | How it ended: a turn's reason (`done`, `blocked`, `error` and so on), a council's round. |
| `touched` | `files`, `hosts`, `connectors`, `skills`: names. `counts.memoryRead`: how many lookups. |
| `changed` | `files` (path, lines added, lines removed, deleted), `commands`, `sends` (tool and destination), `memory` (kind and key), `planSteps` (titles). |
| `returned` | What each connector call gave back, by name: `connector`, `tool`, `count`, `ids`. See below. Absent when no call returned anything. |
| `refused` | Hosts the workspace firewall refused. A refused host is not in `touched` or `sends`. |
| `approvals` | The call that waited, whether it was approved or denied, and who voted. |
| `tools` | Every tool called, by name, with how many times. |
| `counts` | The numbers behind `touched` and `changed`; they stay when the names are withheld. |
| `usage`, `tokens` | Input, output and cache tokens; `tokens` is input plus output. |
| `proof` | `branch`, `firstSeq`, `lastSeq`, `firstId`, `lastId`. |
| `destinations` | Every host and connector the run reached, sent to or was refused. |
| `withheld`, `deleted` | See below. |

### Who reads it, and what is withheld

- A **workspace admin** reads the whole workspace.
- A **lead** reads the rows of the projects they lead (a team lead or manager, a project
  lead), and nothing that has no project.
- **Nobody else.** A member who is neither is answered 403.
- On a one-organisation server that was given no `users.json` there are no roles at all;
  whoever uses it is treated as its admin, as the first person in owns a session there.

**Private sessions.** A reader who is not on a private session's list sees that a run
happened, when, who asked, on which provider and model, how many tokens, its place in the log
and where it went (hosts and connectors). The session's title, file names, commands, skill
names, memory keys, plan steps and tool names are withheld; the counts remain. This is what a
lead already learns of a private session elsewhere in the product: that it exists and what it
spends. An admin who is on the list reads the row whole.

**Personal connectors.** A row names a connector ("Ana's Mailbox"). What a connector returned
is never in a row, for anyone.

**What a connector returned, by name.** For each call of a connector a row keeps how many items
came back and the identifiers the answer carried: a title, an id, a resource's address. Never
the content. An address is kept without its query, its fragment and any name and password in
it, since a signed link carries a credential there. A call keeps twenty identifiers of 200
characters at most and a row keeps twenty calls; the counts say the rest. The identifiers come
from the answer's own structure (`packages/runner/src/connected.ts`): an answer that is only
prose has a count and no names. The detail of a row lists them under "What connectors
returned", and the export has them in `connector_returned`.

For a personal connector a row keeps the count and no identifiers: the title of a document a
person's own connector returned is not an admin's to read. A reader a private session's row is
withheld from gets neither, and neither does a row of a deleted session.

**Desk answers** record how many sources were read, not their titles: the desk answers from
what the asker may read, and an admin may not read all of it.

### Filters, paging, export

`from`, `to` (a date or a time), `person` (who asked), `agent` (a kind of run or an agent's
name), `project`, `session`, `action` (`read`, `write`, `command`, `web`, `send`,
`connector`, `memory`, `skill`, `plan`, `approval`), `dest` (part of a host's or a connector's
name) and `changed=1` (only runs that changed something). `limit` (50, at most 200) and
`offset` page through it. `audit.csv` and `audit.json` are the whole query as a file, sent as
a stream, 500 rows at a time; a CSV cell that would read as a formula is written as text. With
`limit` (at most 10,000) and `offset` either is one page of the query instead, and the
response says where the next begins: `x-henosis-total` is how many rows the query has and
`x-henosis-next` is the next `offset`, empty on the last page. A program that takes the trail
out reads page after page until it is empty. Each export is itself a row.

### What the trail does not hold

- What a person did by hand in a session. A person's own edit of a file is in the session log
  under their name; the trail is of agent runs and of an admin's acts.
- Sign-ins and reads. Who opened which session is in that session's log as a join.
- An anchor outside the store. A session's log is a hash chain anybody can recompute, but it
  is not signed with a key held elsewhere, and the wall-clock times are kept beside the chain,
  not in it. Someone who can write the database can rewrite a log and its hashes together.
- Which memory entries a lookup returned. It holds how many lookups a turn made.
- The rows or the text a connector returned. It holds how many items and their names, where the
  answer named them. A connector that answers in prose leaves a count and nothing else.
- Who triggered a guard screen. The screen is the workspace's, and its row names no person.
- A time for runs from before times were kept.

## Spend limits

Spend is counted in tokens, input and output together, which is what the product already
counts. Cache reads and writes are not counted, as they are not counted against a budget.
Beside the tokens the pages show an estimated cost where the model's price is known (see
"Estimated cost"). A limit is typed in tokens, in dollars of that estimated cost, or both
(see "Limits in money").

An admin sets, in Settings, Workspace (`policy.spend[<org>]` in the store):

- a limit for the **workspace**, per day and per month;
- a default limit for **each person**, per day and per month, and a limit of a person's own
  that replaces the default;
- a limit per **provider**, per day and per month;
- a limit per **team**, per day and per month: every session in the team's projects counts
  against it together;
- a limit per **project**, per day and per month.

The first three are on the card "Spend limits", the last two on "Limits by team and project".
Each card saves its own part and leaves the other's as it is.

Days and months are UTC.

**No limit is set until an admin sets one.** A new workspace has none, and while it has none
no model call is refused for spend. The card says so in those words, and suggests a place to
start: two million tokens a month for each person in the workspace, and never under five
million, as a limit for the workspace, with one button to set it. When a workspace connects
a model key and has no limit, its admins get one notification that says the same. The
suggestion is only that; nothing is set for anyone.

**A request that is not limits is refused.** `PUT /api/governance/:org/spend` takes
`workspace`, `person`, `people`, `providers`, `teams` and `projects` in tokens, the same six
under `money` in dollars, and `tokensToo`. A key it does not know is refused with a sentence
that names it ('"departments" is not a spend limit. A request can set workspace, person,
people, providers, teams and projects in tokens, the same under money in dollars, and
tokensToo.'), and nothing of that request is kept. (Before, an unknown key was dropped and
the answer was 200.) A limit holds `day` and `month` and nothing else. A team or a project
that is not this workspace's is refused by id.

**The people are a page.** An admin's `GET` answers `people` a page at a time
(`?q=&limit=&offset=`, 25 unless asked, 200 at most), the heaviest spenders of the month
first, with `peopleTotal`, `peopleMatched`, `peopleOffset` and `peopleNext`. The people at
or near a limit of theirs come beside the page whatever page they are on (`watch`, the first
50, and `watchTotal`), and so do the people with a money limit of their own (`moneyPeople`).
`people` in a `PUT` still replaces every person's limit; `peopleChanges` sets or lifts the
limits of the people it names and leaves everybody else's, which is what the Settings card
sends, since it shows one page. A request that carries both is refused.

**Where it is enforced.** Every model call of a workspace passes one place
(`WorkspaceModel.complete` in `packages/server/src/models.ts`): a session's turns, a council's
answers, the desk, a skill draft and the guard screen. Before a call, the person the work is
attributed to, the workspace, the provider and, for work in a project, the project and its
team are checked against their limits. Over a limit, the call is not made:

- a **session** turn ends as an error with the sentence, which the stream shows as a stopped
  turn: "Ana has reached today's limit of 2M tokens. An admin can raise it in Settings,
  Workspace." For a team it reads "The Payments team has reached today's limit of 2M tokens."
  and for a project "The project API has reached today's limit of 2M tokens." No further turn
  starts by itself, also when a plan is approved and unfinished; the session waits for a
  person to say something.
- a **council** whose members are all refused ends with the sentence as its reason. A member
  that is refused while others answer says "No answer" with the sentence.
- the **desk** answers from the record without the model; a **skill draft** is assembled
  without the model; a **guard screen** that cannot ask the model asks a person instead.

The check is made before each call, so one call that starts under a limit can end over it by
its own size. Nothing is retried in a loop.

**Who is told.** The first time a person, a team, a project or the workspace passes 80% of a
limit in a period, and the first time a call is refused at a limit, the people it concerns
get one notification each: the person for their own limit, the team's leads for a team's or
one of its projects', and the workspace's admins for all of them. Once per period and limit,
however many calls are refused.

**Where the totals come from.** Running counters per workspace, person, provider, team and
project for the current day and month, held in memory. They are rebuilt from the audit rows
of the month the first time they are needed after a start, so they are the logs' own numbers.
A session that was deleted still counts, because its rows stay. A council's answers, the desk
and a guard screen have no project, so they count against the workspace and the person and
against no team.

**Who sees what.** An admin sees every person, provider and team against their limits, and
every project that has a limit or has spent this month. A person sees their own use against
their own limit in Settings, with its estimated cost, and whether the workspace has a limit
at all. The team page lists who is near (80% and up) or at a limit, for an admin.

### Estimated cost

Where the price of the model a call ran on is known, its tokens are also shown as dollars:
beside the workspace's use, each person's, each provider's, each team's and each project's.
The page says "estimate" every time, and it is one:

- The prices are the providers' published list prices, in one file
  (`packages/server/src/prices.ts`), each row with the day it was read. The page says the
  oldest of the days it used.
- A list row prices the model it names and a dated snapshot of it, nothing else: a model
  whose name only begins the same way (a tier above, a later version) is another price and
  has none here until it has its own row.
- A model no row matches has no price. Its tokens are shown without a cost, and the page
  says how many tokens that was. The scripted demo model and a custom endpoint have none.
- Input, output, cache reads and cache writes are priced at the row's rates, a cache read at
  a tenth of input and a cache write at input and a quarter where the row gives neither.
- It is not a bill. A contract, a discount, a batch price or a price changed since the row's
  day all make the invoice differ.

Whoever runs the server can put their own rows first, for a custom endpoint or a negotiated
price: `HENOSIS_PRICES_FILE` names a JSON list of
`{ "provider", "model", "input", "output", "cacheRead"?, "cacheWrite"?, "asOf"? }`, dollars per
million tokens, where `model` is the start of a model id. The card says what a million tokens
cost at this month's blended rate.

**Code the provider ran.** Where a workspace lets its agents run code in the model provider's
sandbox, the tokens of such a call are counted like any other. The provider's own count of
executions is kept beside them (`codeRuns`) and shown in the usage report. The provider bills
sandbox time itself and reports no cost for an execution, so no limit and no estimate here
includes it.

### Limits in money

An admin can type any of the limits above in US dollars, for a day or a month, on the card
"Limits in money": for the workspace, for every person, for one person, a provider, a team
or a project. A money limit stands beside the token limit of the same scope or in place of
it; each is checked by itself, and the first one reached stops the call.

- **It is held against the estimate.** The figure a money limit is compared with is the
  estimated cost at list price described above, counted per day and month as tokens are.
  The card says "estimated" beside every limit, and so does the sentence a stopped turn
  shows: "The workspace has reached this month's limit of $500, by estimated cost at list
  price. An admin can raise it in Settings, Workspace." The 80% notice and the notice at the
  limit say the same. It is not the provider's bill: a contract price, a discount or a price
  changed since the row's day make the invoice differ, in either direction. Where your prices
  differ from the list, give your own in `HENOSIS_PRICES_FILE` and the limits follow those.
- **A model with no known price counts by tokens only.** Its tokens cost nothing by estimate,
  so a money limit does not hold them: a workspace that runs only such a model never reaches
  a limit typed in money. That is the scripted demo model, a custom endpoint, and any model
  newer than the price list, until whoever runs the server gives a price. The card lists
  which models those were this month, with their tokens, under "Not held by a money limit".
  Once a money limit is reached by the models that do have a price, every call in that scope
  stops, whatever it runs on.
- **An admin can require a token limit as well.** With "Require a token limit beside every
  money limit" on (`tokensToo`), a money limit is refused where no token limit stands for
  the same scope and period, and so is taking such a token limit away; the refusal names the
  scope. A person's own money limit is covered by their own token limit or by the one every
  person has. Turning the rule on is refused while a money limit lacks one.

In the store the money limits are `policy.spend[<org>].money`, shaped as the token limits
are, with amounts in dollars to the cent. A request that names some money limits leaves the
others as they are, and the cards that save token limits leave the money limits alone. A
member reads the money limit that is their own; other people's, the teams' and the
projects' are the admins' to read.

What this does not do: it does not read a provider's billing, it does not convert
currencies, and it does not stop a call that is already running when the limit is crossed
(the check is made before each call, as for tokens).

A session's and a project's token budgets are unchanged and still soft: their meters turn
amber and red and nothing stops. The limits here are the ones that stop a call.

## The workspace export

`GET /api/governance/:org/export.zip`, the button "Export workspace" in Settings, Workspace,
Data. For admins. A member exports their own sessions one at a time, from the session, as
before.

The archive is a **zip**, written as a stream with no library: every entry is stored (not
compressed) with its CRC-32, and past 65,535 entries or 4 GiB the zip64 records are written.
It opens with any unzip. It is never assembled in memory: each entry is read and sent before
the next.

```
README.txt                                  what this is, how it is laid out, what was left out
workspace.json                              the workspace, its teams and projects
people.json                                 who is in it and their roles
policy.json                                 network policy, guard, follow-ups, spend limits, retention
connectors.json                             connectors, without their tokens
projects/<project>/ledger.json              a project's ledger
sessions/<project>/<session>/log.json       a session's log, every branch, as stored
sessions/<project>/<session>/export.md      the same session as the readable export
sessions/<project>/<session>/files/<branch>/<path>   the files of each branch as they stand
sessions/withheld.json                      private sessions that are not in this archive
chat/log.json                               groups, messages and councils
memory/log.json                             team memory
skills/bundle.json                          the skills as the open bundle
skills/<name>/SKILL.md                      each skill as a SKILL.md
skills/skills.json                          the skills with their history and uses
benchmarks.json                             the benchmarks document, when the store has one
audit/audit.csv, audit/audit.json           the audit trail
```

**Reading it without Henosis.** A log is JSON:
`{ version, branches: [{ name, parent, forkPoint, createdSeq }], events: { <branch>: [event] } }`.
An event is `{ id, prev, seq, branch, ts, actor, kind, payload }`. `id` is the SHA-256 of the
event without its id, as canonical JSON (keys sorted, no spaces); `prev` is the id of the
event before it on the branch. A branch that was forked continues from its `forkPoint` in
its parent. `ts` is a logical clock, not a time of day; `audit/audit.csv` has the times.
`kind` says what happened (`directive.submitted`, `agent.model.completed`,
`agent.tool.requested`, `workspace.changed`, `approval.voted` and so on) and `payload` holds
it. A file in `workspace.changed` is named by the SHA-256 of its content; the content of each
branch's files as they stand is under `files/`.

**What is never in it.** Model keys, connector tokens, invitation tokens. `connectors.json`
is each connector as its settings card shows it.

**What is left out, and said.** The archive holds what the admin who exports may read. What
the product keeps for particular people stays theirs:

- a private session the admin is not on the list of is named in `sessions/withheld.json` and
  not included; its owner exports it from the session;
- the chat log leaves out groups the admin is not a member of and private council
  instructions;
- team memory leaves out other people's private entries;
- what a personal connector returned is taken out of a session's log, and that session's
  files are then not included.

A log that had something taken out no longer verifies link by link, and the README names each
one. Every other log is byte for byte what the store holds.

On a server of workspaces `benchmarks.json` is this workspace's part of the document
(`orgs.<org>`, or `<field>.<org>` for each field); a document that is not keyed by workspace
is left out there, and said. A one-organisation server includes it as it is.

The export is itself a row of the audit trail: who exported, when, how many sessions.

**Import is out of scope.** An archive is for reading and for keeping; nothing reads one back
into a workspace. Skills can be imported from `skills/bundle.json` on the Skills page, as
before.

## Retention

Off until a workspace sets it. In Settings, Workspace, Data an admin sets "Delete sessions
after N days without an event" (`policy.retention[<org>] = { days }`, 1 to 3650, or empty to
keep everything). The card says in a sentence what will be deleted and when the next sweep
runs.

**The clock.** A session's time runs from its last event, and opening a session is an event.
The server writes that time down as events happen. A session it has never clocked (one from
before this existed) is clocked from the moment retention is set, never from a guess.

**The sweep.** A timer on a server that keeps running; on the hosted function, where no timer
lives between requests, the sweep rides a request. Either way each workspace is looked at
once an hour at most.

**What is exempt.** A session with an approval still open, a plan still waiting for ratings,
or a turn in progress is kept until that is settled, and the card says how many. A session
under a legal hold is kept until the hold is lifted (below).

**What a delete removes.** The session's log from the store (`deleteLog`, on the folder store
and on Postgres), its files, its open host and every socket in it, and the notifications that
point at it. Search reads the logs, so it no longer finds it.

**What stays.**

- The **audit trail** keeps a row for every run of the session, with the title, file names,
  commands, memory keys, plan steps, hosts and tool names emptied, the counts kept, and a mark:
  "deleted under retention on <date>" or "deleted by <admin> on <date>". The black box still
  says a run happened, who asked, on what, for how many tokens, and where in the log it was.
  The delete is a row of its own.
- **Usage** keeps its totals: the project's ledger holds the session's last report, and the
  spend counters read the kept rows.
- The **project's ledger** keeps the session's line: its title, its owner, that it is closed,
  and the briefs it recorded. The ledger is a hash chain of its own and is not rewritten.

An admin can also **delete one session now** from the session's Details, by typing its id.
It is refused while the agent is working in it. That too is a row, with the admin's name.

**What retention does not cover.** Chats, councils and team memory are not swept in this
pass. Skills are kept until someone retires them. The project ledger keeps a deleted
session's title. Copies outside the store (a database backup, an export somebody downloaded)
are whoever holds them's to delete.

## Legal hold

An admin can place a hold on the whole workspace or on one project, in Settings, Workspace,
Legal hold (`policy.hold[<org>]`). While a hold stands, nothing under it is deleted:

- the retention sweep passes over every session under it, however old, and the Data card says
  how many sessions past their time a hold is keeping;
- an admin's own "delete one session now" is refused: "This session is under a legal hold on
  its project. Nothing under a hold is deleted; an admin lifts the hold first, in Settings,
  Workspace."

A hold on the workspace holds every project of it. A hold on a project holds that project's
sessions and no other's. Retention and deletes are the only things in the product that remove
a workspace's content, so these two are what a hold has to stop; chats, councils, team memory
and the audit trail are never deleted by either, with or without a hold.

Placing a hold needs a reason, a few words that name the matter or the request it answers.
Placing and lifting are rows of the audit trail, with who, when and the reason. A member is
told that a hold exists, since it is their sessions it keeps, and not who placed it or why.
Only an admin places or lifts one.

**Where it stops short.** A hold is a flag the server respects. It does not make the store
write-once: someone with access to the database or the folder can still delete there, and a
backup's own retention is whoever runs it's to set. There is no hold on one person or one
session; the smallest thing held is a project. A hold does not stop a person being removed
from the workspace, and it does not stop an admin opening a private session to nobody (their
sessions stay as they were, held).

## A lifetime for what waits

An approval nobody votes on and a plan nobody rates wait for ever. A workspace can give them
a lifetime instead (Settings, Workspace, Data, "What waits on people"). It is off unless an
admin turns it on. On with no number is 72 hours; an admin can set any whole number of hours
from 1 to 8,760 (`packages/server/src/lifetime.ts`).

When a request has waited its lifetime:

- **The log says so.** The session's log gets `approval.expired` or `plan.expired`, written
  by `system`, with the request's id and the hours it had. The fold ends the request as not
  approved: an approval is `denied` and a plan `rejected`, each with `expired` (the event's
  seq and the hours) so every reader can tell time from a person's refusal. Nothing is
  approved by default. A vote or a rating that arrives after it is refused, as for any
  request that is over.
- **The session is told in a sentence.** The agent's step comes back refused with "This
  approval request expired after 72 hours with no answer. Nothing was approved. Asking again
  starts a new request." A plan carries the same sentence as its note ("This plan expired
  after 72 hours with no answer. It was not approved. Proposing a plan again starts a new
  one."), which the agent reads at its next turn. Asking again is a new request with a new
  id and a lifetime of its own.
- **The people it waited on are told once.** Everyone whose inbox still held the request
  unread gets one item ("Bo's agent's request expired after 72 hours with no answer.") and
  the request's own item goes read. The new item is news: `waitsOn` is false for it, so
  nothing is sent to a closed app for it.

The log's clock is logical, so the server keeps when each request began on the wall clock,
with the setting, in a document per workspace (`lifetime.<workspace>`). A request that
already waits when the lifetime is turned on, or that is older than the build that added
this, is counted from the first look after that, never from a guess. The server looks every
half minute at the sessions that are open; a session with a request waiting stays open, and
is opened again after a restart, so a request is not missed while the server is up.

What it is not: a lifetime does not approve, retry or escalate anything; a handoff offered
and a question the desk asked do not expire; the lifetime is the workspace's, not a
project's or a session's; and while the server is down nothing expires (the clock is read
when it is back, so a request older than its lifetime by then expires at the first look).
Setting it is an admin's act and a row of the trail (`lifetime set`).

## Routes

```
GET  /api/governance/:org                    what the caller may do here
GET  /api/governance/:org/audit              a page of the trail
GET  /api/governance/:org/audit/projects     the projects the reader may filter by, by page and by name
GET  /api/governance/:org/audit.csv          the whole query as CSV; with limit and offset, a page
GET  /api/governance/:org/audit.json         the whole query as JSON; with limit and offset, a page
GET  /api/governance/:org/verify?session=    hash one session's log again
GET  /api/governance/:org/verify?all=1       the same for every session in the query
GET  /api/governance/:org/spend              the limits and this period's use; the people by page
PUT  /api/governance/:org/spend              set the limits (admin)
GET  /api/governance/:org/retention          the setting and the next sweep
PUT  /api/governance/:org/retention          { days } (admin)
GET  /api/governance/:org/hold               the holds on the workspace and its projects
PUT  /api/governance/:org/hold               { project?, on, reason } (admin)
GET  /api/governance/:org/export.zip         the workspace archive (admin)
POST /api/governance/:org/sessions/:id/delete   { confirm: <id> } (admin)
GET  /api/governance/:org/lifetime           { lifetime: { hours }, canManage, defaultHours }
PUT  /api/governance/:org/lifetime           { hours } or { on } (admin); null or false for none
```

Outside the workspace, 404 on every one. Inside it: the trail, its exports and verify are
403 for anyone who is neither an admin nor a lead; the export and every change are 403 for
anyone who is not an admin; a person reads their own spend, the retention setting and
whether a hold exists as a member.
