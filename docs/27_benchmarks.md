# Benchmarks from the team's own work

A team does the same kinds of task again and again: add a limiter, write a migration, file a
report. Each time one of them ends approved, the session's log holds a complete, replayable
record of it: what was asked, what the workspace held at that moment, what the agent wrote, what
was run, what a person had to approve. A benchmark is that record turned into a test an agent can
be given again.

When the same workflow has been approved in three sessions, the server makes a benchmark from
those sessions on its own and tells the project's leads once. A lead runs it on any model the
workspace has connected, with the team's skills or without, and the score is kept so the next run
can be read against it.

## What a case holds

A benchmark is a list of cases. One case is one real session. It holds:

| Part | What it is |
| --- | --- |
| `source` | Where it came from, by reference into the source log: the project, the session, the branch, the seq and id of the directive's event, the tree hash of the workspace just before it (what a kernel checkpoint records), and the seq the session rested at. |
| `start.files` | The workspace's files at the point the directive was given, copied into the case, so the case survives the session being deleted. |
| `task` | The directive, the constraints and the steers on other scopes that stood beside it, whether the session planned first, and the risk classes that waited on a person under the session's policy. People's names are taken out: every name of a person in the workspace, each part of one of three letters or more, a mention of one, and anything shaped like an email address become "a teammate" or "an address". |
| `expect.files` | The files the approved result wrote or changed, with the content that was approved. |
| `expect.test` | The test command that was approved and passed: the last `shell.run` for this directive that exited 0. Null when the session ran none. |
| `expect.planFirst`, `waited`, `tokens`, `turns`, `skills` | Whether a plan was approved first, how many steps waited on a person (approvals asked and plans rated), what the work cost, and which team skills the session read. Wall time is not in a session's log (its clock is logical), so a case holds none. |

A case keeps at most 40 files, each of at most 40,000 characters. A longer file is kept by its
path only and marked `large`.

### What is left out of a case

A case is read from the log as nobody in particular may read it, the same view a notification or
a search result gets (`connectors.ts`): nothing a personal connector returned is in it. On top of
that, a file the agent wrote after the branch read a personal connector, or read anything the
guard marked private (a private memory entry, for example), is kept by its path only and marked
`private`. A run is then checked for writing a file at that path, and not for what the file says.
A person's own edit of a file is theirs to share and is kept.

A private session is never used automatically. Its owner, and nobody else, may add it as a case
by hand, and the form says that doing so shares its task and files with the workspace's
benchmarks. When a session goes private after a case was drawn from it, the case is taken out the
next time the watcher looks, unless the owner added it.

## How a workflow is recognised

The watcher compares sessions inside one workspace. A session counts when its main branch is at
rest, its last turn called the goal done, nothing was denied after the directive, the plan was
approved where the session planned first, and it changed at least one file.

A directive is read as its words: lower case, three letters or more, small words dropped, plurals
folded. A path, a link and a long number are dropped first, since they say which instance and not
which kind of task. Two directives are the same workflow when they share at least two words and
those are at least half of all the words of the two (a Jaccard overlap of 0.5). Two sessions that
read the same team skill are the same workflow whatever was said.

Sessions are grouped in a fixed order (by session id), each joining the first group it matches by
what that group's directives have in common so far. A group of three becomes a benchmark: named by
the words its directives start with in common, recognised from then on by the words all of them
share, with a case from each. It is raised once, in the inbox of the leads of the projects those
sessions were in and of the workspace's admins: "A benchmark from 3 sessions: Add a rate limiter".

It is kept by default. A lead may dismiss it, and a dismissed workflow is not proposed again. A
later session of the same workflow joins the benchmark as a case, up to twelve. A case a lead took
out is not brought back. A workflow that already has a benchmark a person started by hand is left
to that person.

The watcher looks a moment after a turn ends in any session of the workspace that is not private.
On the hosted function no timer survives between requests, so it also looks whenever somebody
opens the Benchmarks page.

A lead can also add any finished session by hand: "Add to a benchmark" in the session's Details,
into an existing benchmark or as a new one.

## The checks and the score

A run's score is a small set of numbers, not one figure:

| Number | What it means |
| --- | --- |
| Files matched, 0 to 1 | For each required file, how close what the run wrote is to the approved content: the lines the two share in order, by the kernel's line diff, twice over, as a share of both files' lines. 1 is the same text, 0 is nothing in common, a missing file is 0. The run's number is the mean over its files and cases. A file marked private or large counts 1 when it is there and 0 when it is not. |
| Tests | `pass`, `fail`, `not run here`, or no test in the case. |
| Rubric | How many lines passed, failed and were skipped. |
| Plan first | Followed, not followed, or not asked for. |
| Waited on a person | Steps that would have waited on a person in the team's own session: a plan to approve, and each call of a risk class the source session's policy asks about. Nothing waits in a run; this is the count of what would have. |
| Tokens, time | Input plus output tokens of the agent's own calls, and wall time. The rubric's call is counted beside them. |

One headline sits on top: a case **passed** when every required file is there and at least 0.6
close to the approved one, the tests did not fail, and no rubric line failed.

### The test command, and "not run here"

On a server one organisation runs for itself (`henosis serve`), a run executes the case's test
command through the existing shell tool, in the run's own scratch copy of its workspace, after the
agent has finished. Only that exact command is allowed; the shell tool's own allow-list and its
refusal of paths outside the scratch copy still apply.

The hosted function runs no command for anyone. There the check is recorded as `not run here`,
the run's summary counts it under that name, and it does not fail the case: the score says the
tests were not checked rather than saying they passed. Sessions on the hosted function run no
command either, so cases made there hold no test command at all.

### Rubric lines

A lead may write lines every run must satisfy: "The limiter must keep a burst allowance". After a
case has run, the workspace's own model is asked once, with a bounded prompt (the task, the lines,
at most eight files of at most 6,000 characters each), to answer `PASS` or `FAIL` for each line.
The call goes through the model factory on the workspace's own key and never on a key of the
server's. Without a key the lines are skipped, each says so, and a skipped line does not fail a
case.

## Running

A run gives every case to an agent in a fresh session, seeded with the case's starting files and
given the case's directive. A lead or an admin starts it and picks the target: the workspace's
default model, or a provider the workspace has connected with a model id of their own, with the
team's skills or without. Up to four targets start together as one group, on the same cases, which
is where different models, or the same model with and without a skill, are compared with numbers.
A provider the workspace has not connected is refused; a run never falls back to another key.

The session lives in a hidden project of the workspace, `benchmarks:<org>`. It is held by the run
and nowhere else, so it is on no board, notifies nobody, teaches no skill, starts no follow-up and
is in no search. It has no team memory, no connectors, no desk and no network. A run with skills
is told of the active skills in scope of the case's project; its reading of one is not recorded as
a use by the team. The run's tokens are counted: for the person who started it in "tokens today",
and in the workspace's usage report under a project named Benchmarks.

### The run policy

The policy is fixed and nobody is asked anything:

- reads and workspace writes are allowed;
- the case's own test command is allowed, where the server has a shell;
- every other command, every external call and every irreversible one is refused, and so is any
  call that says it leaves the session. Each refusal is recorded with the run and shown beside the
  case;
- a plan, where the case asks for plan first, is approved by the run itself.

So a run never waits on a person and never reaches outside.

### Bounds

Each case stops at 12 turns or 400,000 tokens. Two cases run at a time on one server. A workspace
may have eight runs open. A run can be cancelled: what has not started is not started, and the
case that is going stops at its next model call. A run the server lost (it restarted mid-run) is
closed as failed the next time anyone looks, with a sentence that says so.

## Tracked over time

The store document `benchmarks` is `{ orgs: { <orgId>: { benchmarks[], runs[] } } }`. It holds no
key and no token. A workspace keeps 100 benchmarks and its latest 200 runs; a benchmark's latest
20 runs keep the files they wrote, older ones keep their scores.

The Benchmarks page (`#/benchmarks/<org>`) lists each benchmark with where it came from and its
last run. One benchmark shows a chart of pass rate and tokens over its finished runs, one line per
model, a filled point for a run with skills and a hollow one for a run without; its runs as a
table, live while one is going; one run against the approved result, or two runs side by side,
case by case, with the line diff of any file that differs; its cases with links to the sessions
they came from; and the rubric. Export gives the benchmark with its cases and runs as one JSON
file (`henosis.benchmark/1`).

## Who may do what

Benchmarks belong to one workspace. On a server of workspaces every route answers only the
workspace's members and anyone else gets 404, so neither a workspace nor a benchmark of it is
disclosed. A session is answered only inside the workspace its project is in. Members read. Leads
and admins run, cancel, edit the rubric, take a case out, dismiss and restore, with the same
standing as in the skills library. A case's source session is named only to a person who may read
that session.

## The routes

```
GET    /api/benchmarks/:org                    benchmarks, runs, what a run can target
POST   /api/benchmarks/:org/cases              { sessionId, benchmarkId? | name? }
GET    /api/benchmarks/:org/session/:session   what a session's Details shows
GET    /api/benchmarks/:org/runs/:run          one run, with the files it wrote
POST   /api/benchmarks/:org/runs/:run/cancel
GET    /api/benchmarks/:org/:id                one benchmark, its cases and runs
PUT    /api/benchmarks/:org/:id                { name?, rubric? }
POST   /api/benchmarks/:org/:id/dismiss
POST   /api/benchmarks/:org/:id/restore
POST   /api/benchmarks/:org/:id/run            { targets: [{ provider, model, skills }] }
DELETE /api/benchmarks/:org/:id/cases/:case
GET    /api/benchmarks/:org/:id/export
```

## What is honest about the score

A score is a similarity to what the team approved. It is not a proof of correctness.

- A run that solves the task another way scores low on files matched, and a run that copies the
  shape of the approved files without their sense scores high. The test command, where it runs,
  and the rubric are the checks that look at behaviour; both are optional.
- Taking a name out of a directive changes the directive. An agent given the changed task writes a
  slightly different plan, so even the same model does not always score 1.00 on its own team's
  work.
- A real model is not deterministic. Two runs on the same target differ, and one run is one
  sample. The chart shows runs; it does not show confidence.
- Word overlap is a blunt way to recognise a workflow. "Fix the login bug" and "Fix the checkout
  bug" share enough words to be grouped. A lead takes a case out, or dismisses the benchmark.
- The rubric is one model's reading of the files, on the workspace's own model. It can be wrong in
  either direction.
- A case starts from the files of one moment. A task that depended on something outside the
  workspace (a service, a ticket, a page) cannot be given again faithfully, because a run reaches
  nothing outside.

## What is not built

- A run's session is not kept as a session: nobody can open its stream or replay it. The run keeps
  its scores, the files it wrote and what was refused.
- No schedule. A run starts when a lead starts it; nothing runs a benchmark on its own when a
  model, a skill or a key changes.
- The server has no workspace spend cap of its own to hold a run to. The runner has a seam for one
  (`spendAllows`); until something sets it, a run is bounded by its own ceilings only.
- Only the main branch of a session is read, and only its latest directive.
- No statistics over repeated runs, no significance, no cost in money.
- A case cannot be edited by hand, and a benchmark cannot be imported from a file.
