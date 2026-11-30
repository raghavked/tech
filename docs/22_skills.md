# Team skills

Team memory keeps facts: what the organisation believes, who said so, in which session. A skill
keeps how to do a task. It is a saved recipe that every agent in the workspace can use: a name, a
paragraph that says when it applies, and a body of instructions in Markdown.

Skills come from what worked. When a person corrects an agent and the work then goes well, the
server drafts a skill from that stretch of the session. A lead keeps it, and from the next turn
every agent in the workspace is told of it. A prompt that worked first time can be saved the same
way, for the others to start from.

## The shape

A workspace's skills are one entry of the store document `skills`. Each skill holds:

| Field | What it is |
| --- | --- |
| `id` | `sk_` and twelve hex characters. |
| `name` | Lower case, digits and hyphens, at most 64 characters. Agents call it by this, and it is the folder name in an export. Two live skills in a workspace never share a name: the second gets `-2`. |
| `description` | One paragraph: when to use it. This is all an agent is told before it reads the body. |
| `body` | The instructions, in Markdown, at most 40,000 characters. |
| `kind` | `recipe`, a skill agents follow, or `prompt`, a starting prompt people pick in the composer. A prompt is never told to an agent. |
| `scope` | The whole workspace (`projectId` null) or one project. |
| `status` | `proposed`, `active` or `retired`. |
| who and when | `createdBy`, `keptBy`, `retiredBy`, each with a name and a time. A draft from a session is created by `capture`; one kept without a person is kept by `auto`. |
| `origin` | Where it came from: written by hand, a session, a saved prompt, or an import. For a session: the project, the session, the branch, the turn the span ended on, the directive, each correction (who, what they did, what they said, at which turn), whether the draft was written by a model or assembled, and the spans of the log it was drawn from. |
| `history` | One entry per edit: who, when, a note, and the name, description and body it replaced. The last 50 are kept. |
| `uses`, `useCount` | Every reading by an agent: the project, session, branch, turn and agent, and when. The last 100 are kept; the count is of all of them. |

A workspace keeps at most 500 skills.

## How an agent uses one

At the start of a turn the runner asks the workspace's library for the active recipes in scope:
the workspace's, and those of the session's own project, the project's first and then the most
used. Their names and descriptions go to the model in its system prompt, after the cached part,
one line each, at most 24 skills and 4,000 characters. Bodies are not sent.

The agent has one tool for the rest: `skill.read {name}`, of risk `read`, so it runs before a
plan is approved and never waits at a gate. It answers the skill's description and body, and the
reading is recorded as a use. The tool is offered only while there is a skill to read. In the
stream the call is one small line, "Used the skill rate-limiter-api", and the name opens the
skill.

The scripted demo model uses a skill deterministically, so the loop can be shown offline. It
compares the words of the directive with each skill's name and description (words of three
letters or more, common words dropped, plurals folded). A skill matches when they share two
words and half of the smaller word set, or when the directive holds two words of the skill's
name and six tenths of it. When one matches, the model reads it once in a turn that plans or
writes, and follows it: the skill's first step joins the plan as its own step, the plan file
lists the skill's steps, the file the skill names in backticks is written, and the closing
summary says which skill was followed.

## Capture from what worked

The server watches each session for a correction that ended well. The signals are events the
log already holds:

| Signal | In the log |
| --- | --- |
| A plan corrected | A plan sent back for revision, rejected, or rated under the plan's bar, and a plan for the same goal approved afterwards. |
| A step corrected | A step or gate denied, or rated under the gate's bar, and the same call (the same tool on the same path, command or environment) granted afterwards. |
| A steer mid-turn | A person steering or constraining while a turn is in flight, or with an interrupt, after which a turn ends done. A steer between turns is direction, not a correction, and drafts nothing. |
| An ask | A person saying "remember how to do this", "make this a skill", "save this as a skill" or "turn this into a skill", to the agent or to the team. |

A span has ended well when the session is at rest (no turn in flight, nothing waiting on a vote
or a rating) and its last turn ended done with the goal called complete and nothing denied in
it. An ask needs only the rest. The server looks a moment after a turn ends or a person speaks,
so a runner that starts its next turn at once is not interrupted.

Then one skill is drafted per directive, from every ready span of it:

- In a workspace that runs on its own model key, the workspace's own model writes it. The call
  goes through the model factory on the workspace's key, with a bounded question: the directive,
  what was corrected, the plan that passed, how it ended and the file names, each cut to a
  length. People's names are not in it. The answer must be a `SKILL.md`; anything else is
  discarded. A key of the server's is never used for this.
- Without a workspace key (the demo, a self-hosted server on its owner's key, a server with
  provider calls switched off) the draft is assembled from the same pieces with no model: what
  people told the agent becomes the steps, in their own words, then the plan that passed, what
  was corrected, and how it ended.

The draft is saved as `proposed`. The session shows it as a card, "A skill from this session:
rate-limiter-api", with what it was drawn from and Keep, Edit and Dismiss. It is raised once to
the project's leads in the inbox: the leads and admins in the project's ledger, and the
workspace's admins. Keeping or dismissing it settles that item for everyone.

Two rules keep the library from filling with repeats:

- Nothing is drafted twice from one span. Each span has a key (the plan sent back, the approval
  denied, the steer, the ask) and the workspace remembers the keys it has looked at.
- Nothing is drafted where a recipe that is active or proposed already covers the directive:
  two shared words and six tenths of the smaller word set, compared with the skill's name,
  description and own directive.

### Keeping

Keeping a draft makes it active: it is told to every agent in scope from its next turn, in any
session of the workspace. Dismissing a draft retires it; it stays readable under Retired and can
be restored.

A workspace has one setting, "Keep drafts automatically". It is off unless an admin turns it
on. It is off by default because a draft is written from one session by a model, or assembled
by rule, and once active it steers every agent in the workspace. A person reading it first is
the check that it says what the team meant, that it carries nothing that should not be shared,
and that one session's correction is worth being everyone's rule. With the setting on, a draft
is active at once, the session says so, and the leads are still told.

## Learning from a good prompt

When a goal was approved at the first attempt with a high rating and nobody corrected anything,
the session offers "Save this prompt". The rule: the session is at rest and the work is done;
there is at most one plan for the goal and it was approved; every gate asked since was granted
with no deny; the ratings given average 4 or more; and nobody steered or constrained after the
goal was set. Saving keeps the directive as a skill of kind `prompt`. The composer then shows a
Prompts chip that lists the saved prompts in scope; picking one puts its words in the field, to
be read and changed before they are sent.

## Who may do what

Skills belong to one workspace. A person outside it reads and writes none of it: on a server of
workspaces every route answers them as it answers for a workspace that does not exist, a
session is answered only inside the workspace its project is in, and an agent is handed the
library of its own workspace and no other, so a skill cannot be listed to, or read out to, an
agent elsewhere, even when a model asks for it by name.

| | Member | Lead or admin | Admin |
| --- | --- | --- | --- |
| Read the library, one skill, an export | yes | yes | yes |
| Write a skill by hand, import | as a proposal | active at once | active at once |
| Save a prompt | as a proposal | active at once | active at once |
| Keep, edit, retire, restore | no | yes | yes |
| Keep drafts automatically | no | no | yes |

A lead is an admin of the workspace, a lead or manager of one of its teams, or a lead or admin
of one of its projects. On a self-hosted one-org server a rank in a project's own ledger counts
too, a person users.json does not know is a member on trust, and where there is no users.json at
all everyone is taken on trust as a lead, as the first person in owns a session there.

## The routes

All under `/api/skills/:org`; writes need the shared token in dev mode, as everywhere.

| Route | What it does |
| --- | --- |
| `GET /` | The skills (without earlier bodies and uses), the setting, and what the caller may do. |
| `POST /` | Write one by hand: `{ name, description, body, kind?, projectId? }`. |
| `PUT /settings` | `{ autoKeep }`. |
| `GET /export` | The bundle. |
| `POST /import` | `{ bundle }` or `{ markdown }`. |
| `GET /session/:session` | What a session shows: its drafts, the prompt it may offer, the saved prompts in scope. |
| `POST /session/:session/prompt` | Keep the session's directive as a prompt. |
| `GET /:skill` | One skill, by id or name, with its history and uses. |
| `PUT /:skill` | Edit: a new version. |
| `POST /:skill/keep`, `/retire`, `/restore` | Change its status. |
| `GET /:skill/SKILL.md` | The skill in the open format, as a download. |

## The export format

A skill downloads as a `SKILL.md`, the open format other tools read: YAML front matter with
`name` and `description`, then the body.

```
---
name: rate-limiter-api
description: Use this for a rate limiter on an API.
---

1. Write `docs/limits.md` with the limits and how to change them.
```

The whole library exports as one JSON bundle with one entry per skill that is not retired:

```json
{
  "format": "henosis.skills",
  "version": 1,
  "exportedAt": "2026-11-30T10:00:00.000Z",
  "workspace": { "id": "acme", "name": "Acme" },
  "skills": [
    {
      "name": "rate-limiter-api",
      "description": "Use this for a rate limiter on an API.",
      "body": "1. Write `docs/limits.md` ...",
      "kind": "recipe",
      "status": "active",
      "scope": "workspace",
      "version": 2,
      "file": "rate-limiter-api/SKILL.md",
      "markdown": "---\nname: rate-limiter-api\n..."
    }
  ]
}
```

Writing each entry's `markdown` to its `file` gives a folder of skills in the open format.
Import takes a bundle or one `SKILL.md` (plain, quoted and block front matter values are read;
other keys are ignored). What a file says of status, scope or origin is not taken on trust:
every import is for the whole workspace, active when a lead or admin imports it and proposed
otherwise, and its origin says it was imported.

## What is honest about this

- Capture drafts; by default a person keeps. Nothing a session produced steers another agent
  until a lead has kept it, unless an admin chose otherwise.
- The signals are the ones listed. A correction made only in chat, a steer between turns, or a
  problem nobody marked in the log is not seen, and no skill is drafted from it.
- Whether a skill covers a directive, and whether the demo model uses one, is word overlap. It
  is cheap and explainable, and it misses a paraphrase that shares no words. A real model decides
  for itself from the names and descriptions it is told.
- A draft assembled without a model is the team's own words laid out, not a rewritten lesson.
  It is as good as the notes people left with their corrections. A plan sent back with no note
  yields a draft that records the plan that passed and little else.
- A draft written by a model costs tokens on the workspace's key. The cost is recorded on the
  skill; it is not in any session's token meter or in the usage report.
- Use counts are readings, one per turn that read the skill. They do not say the skill helped.
- A skill's body is told to agents as instructions. Leads should read an imported skill before
  keeping it as they would read a script before running it.
