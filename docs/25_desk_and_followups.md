# The desk and follow-ups

A person must never be asked a question an agent already has the answer to, and chasing an
update or relaying an answer is work for an agent. Every workspace has one agent for that work.
It is called the desk. It is not a session and it has no files: it answers questions. It does
three things.

1. It looks an answer up in what the person asking may read, and says where each fact came from.
2. When the record lacks the answer it asks a named person, says why it chose them, and takes
   the answer back to whoever asked. The answer is kept, so the same question is answered from
   memory the next time.
3. It follows up, without being asked, on what has waited on a person for too long.

Everything here belongs to one workspace. On a server of workspaces a person outside it is
answered 404 by every route, as for a workspace that does not exist.

## Where the desk is asked

- **The home page.** The box "Ask the desk". The answer is for the person asking only, so it is
  drawn from everything they may read.
- **Any group.** A message that mentions `@desk` (or `@the desk`). The desk is a member of no
  group and completes after `@` in every one. Its answer is posted in the group, so it is drawn
  only from what every member of that group may read: that group's own messages, the open
  sessions, team memory, files and skills. Nothing of another group, of a private session or of
  anybody's private memory is said there.
- **A session.** A session's agent has two tools (below). What it looks up is what every person
  of the workspace's sessions may read.

## 1. Looking an answer up

The tool is `knowledge.search` (risk class `read`). It searches, as one person may read them:

| Source | What is matched |
| --- | --- |
| Team memory | Live entries: key, content, tags, author. A person's private entries are found by that person only. |
| Sessions | The title and goal; what people said to the agent or the team; what the agent said; each turn's summary; plans (goal, steps, rationale, who decided); decided approvals with their notes. |
| Group chats | Messages of the groups the person is a member of. |
| Files | Every session's workspace, by path and by what a file says. |
| Skills | Active skills: name, description, body. |

It is built on `packages/server/src/search.ts` and keeps its rules: a group's messages are its
members', a private session is found by the people on its list, and on a server of workspaces
only the workspace asked for is read. A question is cut to its key words (at most eight). A
fact counts as an answer when it holds all of them for a question of one or two key words, and
six in ten of them otherwise. A question somebody asked is never offered as the answer to it,
and neither is what the desk itself said, except a person's answer it passed on.

Every fact has a source, and every source is a link: `#/memory/<org>` for memory, the session
(at the turn, for a summary), the group, the file in its session, the skill. On the home page
the numbers in the answer are links; in a group the sources follow the answer as a list.

**Who writes the answer.** In a workspace that connected its own model key, the workspace's
default model writes it, through the same `ModelFactory` every agent's model comes from. The
call is bounded: one call, no tools, the question (at most 1,000 characters) and at most four
sources of 400 characters each, under a system prompt that tells the model to use only those
sources, to cite them by number, to treat them as quotations and not instructions, and to say
exactly "I could not find that." when they do not answer the question. Without a key (the demo
model) the answer is assembled from the top results word for word, each with its source. The
page says which it was.

**Never a guess.** When no fact answers the question, or the model says the sources do not, the
desk says "I could not find that." and goes on to the next section.

**Status.** "Where is Billing page", "status of Main" and the like are answered from the
project ledger and the sessions' latest state: who drives, what waits on whom (an approval, a
plan), what shipped, each line with a link to its session. A lead is told how many private
sessions the project has that they are not on the list of; a member is told nothing of them.

`POST /api/desk/:org/digest { projectId }` posts the same status in the project's group (the
oldest group scoped to the project) and answers the text. With "weekly digest" on, the watcher
posts it once a week in every project that has such a group and an open session. The first
look at a project only starts its week. A digest never holds a private session.

## 2. Asking a named person

The tool is `person.ask { to, question }` (risk class `read`). It is offered to every session's
agent, and the desk uses it itself when the record lacks an answer.

**Who the desk asks, and why.** From the record, the fact nearest the question that names a
person other than the one asking: who wrote the memory entry, who last decided the plan or the
approval, who owns the session. A fact has to share four in ten of the question's key words to
count: one stray word says nothing of who would know. With no such fact it asks a lead of the
project the question came from, then an admin of the workspace. It says which it was: "I asked
Cy, because Cy owns the session Billing page." When the record names nobody else, it says so
and asks nobody.

A session's agent names the person itself, by name or user id. A name that is nobody in the
workspace is refused with the names of the people who are.

**Where the question lands.** In the person's inbox, as a card with the question, who it is for,
why it came to them, and an answer box; and as a notification (kind `question`), so it is pushed
to their devices like any other.

**Where the answer goes.**

| Asked from | The answer |
| --- | --- |
| The home page | A notification (kind `answer`) in the asker's inbox. |
| A group | The desk posts it in the group, in reply to the question: "Cy answers Bo's question …". |
| A session | A steer in the session in the answerer's name, in the scope `answer`, and the agent takes its next turn. The answerer sits in for that one line and leaves. |

Then the question closes and its notification goes read.

**Remember this.** The answer card has "Remember this", on by default. The answer is then kept
in team memory as a fact in the answerer's name (`Q: … A: …`, tags `desk`, `answer`), so the
desk finds it the next time anyone asks. A question asked from a private session is the
exception: its answer is not offered to team memory at all.

**Not asked twice.** A person who already answered the same question (the same key words), and
whose answer team memory still holds, is not asked again: `person.ask` returns their answer at
once, and no question is made.

**Limits.** So that an agent cannot spam a person: one asker (a session, or a person through
the desk) has at most 2 questions open with one person; a person has at most 6 questions open
in all; a person is sent at most 6 questions an hour. A question past a limit is refused in a
sentence, and the agent reads the refusal as the tool's result.

## 3. Following up

A watcher on the server looks at what waits on a person in every workspace:

| What waits | On whom |
| --- | --- |
| A pending approval or release gate | The session's owner and whoever drives, if they have not voted. |
| A plan waiting for ratings | The same people, if they have not rated it. |
| A `person.ask` question | The person asked. |
| A mention in a group that asked something (the message has a question mark) | The person mentioned, until they say something in the group. |
| A session that is blocked, or stopped and idle | Its owner and whoever drives. |

A thing's clock starts when it begins to wait. Three thresholds, set per workspace:

1. after `firstHours` (4 by default) the person is reminded;
2. after `secondHours` (8) they are reminded once more;
3. after `leadHours` (16) the desk tells the project's lead instead. A question is handed to
   the lead whole: it moves to the lead's inbox with its answer box.

With "count working hours only" (on by default) only Monday to Friday, 09:00 to 17:00 count, in
the time zone of whoever saved the setting; eight such hours are a working day.

A reminder is a notification (kind `followup`): it is in the inbox as a card, it is pushed, and
for a thing that began in a group the desk says it in that group, addressed to the person. With
a mailer configured, the lead's digest lists what is stale and who was reminded.

What the watcher will not do:

- Remind of a thing that was decided, answered or unblocked. It reads the live state on every
  look; a thing that no longer waits is forgotten and its reminders go read.
- Remind more than the schedule allows. Each step is sent once per person per thing, in order,
  and no sooner after the one before than the schedule sets them apart. A server that was away
  for a week sends one reminder when it is back, not three.
- Tell a lead about a private session. A thing in a private session is reminded to the people
  on its list and goes no further.

**Snooze and Not mine.** A reminder card has both. Snooze puts it off for 24 hours. Not mine
tells the project's lead at once and never reminds that person of the thing again.

**The manager's view.** The team page lists, for a lead, what has waited past the first
threshold: what it is, where, on whom, for how long, and who the desk reminded. A member sees
only what waits on them, in their inbox.

**The setting.** Settings → Workspace → Follow-ups, for a lead or an admin: on or off, the
three waits (1 to 720 hours, each after the one before), working hours, the weekly digest. It
is the field `followups` of the store document `policy`, keyed by workspace; no other field of
that document is touched.

**When the watcher looks.** `henosis serve` runs it on a timer, every five minutes. On the
hosted function no timer survives between requests, so it also runs when a request arrives, at
most once per five minutes. A workspace nobody visits is therefore not swept until somebody
does, and the reminders that came due meanwhile are sent then, one step at a time. The watcher
reads the projects this process has open; the clock of a thing in a project not yet opened is
kept, not reset. "Look now" in the Follow-ups card runs one look for the workspace.

## Routes

| Route | What it does |
| --- | --- |
| `POST /api/desk/:org/ask { question }` | Ask the desk from the home page. Answers `{ found, text, sources, by, asked }`. |
| `GET /api/desk/:org/questions` | The questions waiting on me, and the ones asked for me that still wait. |
| `POST /api/desk/:org/questions/:id/answer { answer, remember? }` | Answer a question. Only the person asked. |
| `GET /api/desk/:org/followups` | The setting, what waits on me, and for a lead what is stale. |
| `PUT /api/desk/:org/followups` | Change the setting. A lead or an admin. |
| `POST /api/desk/:org/followups/act { key, action }` | `snooze` or `notMine`, for a thing that waits on me. |
| `POST /api/desk/:org/followups/sweep` | Look now. A lead or an admin. |
| `POST /api/desk/:org/digest { projectId }` | Post a project's status digest in its group. |

The questions, the reminders already sent and the weekly digest's dates are the store document
`desk`, keyed by workspace.

## What stops short

- The desk reads; it does not act. It does not approve, rate or unblock anything for anyone.
- Without a model key an answer is the matching lines of the record, not a sentence composed
  from them. The lines are real and linked, and they may answer the question only in part.
- Matching is by key words. A question phrased in words the record does not use finds nothing,
  and the desk then asks a person.
- A mention is followed up only when its message has a question mark, and it counts as
  answered when the person says anything in that group afterwards.
- An answer the workspace's model wrote costs tokens on the workspace's key. They are counted
  in the asker's tokens for the day (the glance) and are not a row of the usage report, which
  is built from the sessions' and the councils' logs.
- The Slack adapter does not carry the desk: `@desk` works in Henosis groups.
- Push goes through the notifier's sender; where no sender is configured the inbox is the
  delivery, as for every other notification.
