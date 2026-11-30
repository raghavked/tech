# Governance: the audit trail, spend limits, export and retention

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
- and three kinds of act that are not runs but belong in the record: a workspace export, a
  deleted session, and a change to the spend limits or to retention.

Nothing in a row is a new source of truth about what an agent did. The rows of sessions and
councils are folded from the hash-chained logs each time they are asked for
(`packages/server/src/audit.ts`). Two store documents hold only what a log does not, `audit`
(the clock) and `audit-rows` (the rows below):

- **When.** A log's own clock is logical, so the server writes down the wall-clock time of
  every turn's start and every council answer as it happens. A run from before the server did
  this has no time: it is listed after the runs that have one, says "Before times were kept",
  and is passed over by a filter on dates.
- **Runs with no log of their own.** A desk answer, a skill draft, a guard screen, an export,
  a delete, a settings change. A workspace keeps the last 20,000 of these.
- **Rows of deleted sessions**, with their content fields emptied (see Retention).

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

**Desk answers** record how many sources were read, not their titles: the desk answers from
what the asker may read, and an admin may not read all of it.

### Filters, paging, export

`from`, `to` (a date or a time), `person` (who asked), `agent` (a kind of run or an agent's
name), `project`, `session`, `action` (`read`, `write`, `command`, `web`, `send`,
`connector`, `memory`, `skill`, `plan`, `approval`), `dest` (part of a host's or a connector's
name) and `changed=1` (only runs that changed something). `limit` (50, at most 200) and
`offset` page through it. `audit.csv` and `audit.json` are the whole query as a file; a CSV
cell that would read as a formula is written as text.

### What the trail does not hold

- What a person did by hand. A person's own edit of a file is in the session log under their
  name; the trail is of agent runs.
- Which memory entries a lookup returned. It holds how many lookups a turn made.
- Who triggered a guard screen. The screen is the workspace's, and its row names no person.
- A time for runs from before times were kept.

## Spend limits

Spend is counted in tokens, input and output together, which is what the product already
counts. Cache reads and writes are not counted, as they are not counted against a budget.
There are no prices.

An admin sets, in Settings, Workspace, Spend limits (`policy.spend[<org>]` in the store):

- a limit for the **workspace**, per day and per month;
- a default limit for **each person**, per day and per month, and a limit of a person's own
  that replaces the default;
- a limit per **provider**, per day and per month.

Days and months are UTC.

**Where it is enforced.** Every model call of a workspace passes one place
(`WorkspaceModel.complete` in `packages/server/src/models.ts`): a session's turns, a council's
answers, the desk, a skill draft and the guard screen. Before a call, the person the work is
attributed to, the workspace and the provider are checked against their limits. Over a limit,
the call is not made:

- a **session** turn ends as an error with the sentence, which the stream shows as a stopped
  turn: "Ana has reached today's limit of 2M tokens. An admin can raise it in Settings,
  Workspace." No further turn starts by itself, also when a plan is approved and unfinished;
  the session waits for a person to say something.
- a **council** whose members are all refused ends with the sentence as its reason. A member
  that is refused while others answer says "No answer" with the sentence.
- the **desk** answers from the record without the model; a **skill draft** is assembled
  without the model; a **guard screen** that cannot ask the model asks a person instead.

The check is made before each call, so one call that starts under a limit can end over it by
its own size. Nothing is retried in a loop.

**Who is told.** The first time a person or the workspace passes 80% of a limit in a period,
and the first time a call is refused at a limit, the person and the workspace's admins get
one notification each. Once per period and limit, however many calls are refused.

**Where the totals come from.** Running counters per workspace, person and provider for the
current day and month, held in memory. They are rebuilt from the audit rows of the month the
first time they are needed after a start, so they are the logs' own numbers. A session that
was deleted still counts, because its rows stay.

**Who sees what.** An admin sees every person and provider against their limits. A person
sees their own use against their own limit in Settings. The team page lists who is near
(80% and up) or at a limit, for an admin.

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
or a turn in progress is kept until that is settled, and the card says how many. There is no
pin.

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

## Routes

```
GET  /api/governance/:org                    what the caller may do here
GET  /api/governance/:org/audit              a page of the trail
GET  /api/governance/:org/audit.csv          the whole query as CSV
GET  /api/governance/:org/audit.json         the whole query as JSON
GET  /api/governance/:org/verify?session=    hash one session's log again
GET  /api/governance/:org/verify?all=1       the same for every session in the query
GET  /api/governance/:org/spend              the limits and this period's use
PUT  /api/governance/:org/spend              set the limits (admin)
GET  /api/governance/:org/retention          the setting and the next sweep
PUT  /api/governance/:org/retention          { days } (admin)
GET  /api/governance/:org/export.zip         the workspace archive (admin)
POST /api/governance/:org/sessions/:id/delete   { confirm: <id> } (admin)
```

Outside the workspace, 404 on every one. Inside it: the trail, its exports and verify are
403 for anyone who is neither an admin nor a lead; the export and every change are 403 for
anyone who is not an admin; a person reads their own spend and the retention setting as a
member.
