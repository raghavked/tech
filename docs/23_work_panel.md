# The Work panel: the work beside the agent

A session used to be a stream of what was said and done ("Wrote PLAN.md"). The Work panel puts
the work itself next to that stream: the files, what changed in them, a document as a document
and a web page running. It is in the session view (`apps/web/src/work/WorkPanel.tsx`), opened
with the **Work** button in the top row.

## What is shown

**Files.** The workspace as a tree, at the branch and the point the person is looking at. Each
file names who wrote it last (a person, or "Ana's agent") and in which turn. A file opens as:

- **Source**: its lines, numbered, in mono. No syntax colouring. A file past 5,000 lines shows
  the first 5,000 and says so.
- **Document** (`.md`, `.markdown`, `.mdx`): rendered, in the serif, at a reading measure:
  headings, paragraphs, lists (nested, with task boxes), tables, code blocks, quotes, links.
- **Preview** (`.html`, `.htm`): the page running in a sandboxed frame. See below.

**Changes.** What changed, for the whole session or for one turn, grouped by file: a unified
line diff with both line numbers, added lines on the ok tint with `+`, removed lines on the
danger tint with `−`, and what caused the change: the plan step it was written under ("Step 1
of 2: Write docs/guide.md"), the direction the turn started from ("From Bo's direction: …"),
"Edited by hand" for a person's own write, or the branch it was united from. A "Wrote X" line
in the stream has a button that opens that change.

The panel follows the replay scrubber and the branch picker without any code of its own for
either: it is drawn from the same folded state and the same events the stream is.

## Where it comes from in the log

Nothing new is recorded for the panel to exist. The workspace is state folded from the
hash-chained log: `workspace.changed` and `branch.merged` carry `path -> blob hash`, and
`SessionState.workspace` is the tree. `packages/kernel/src/work.ts` reads the same events:

- `workHistory(events)`: every change to every file, oldest first, with the author (from
  `participant.joined`), the turn (`agent.turn.started`), the plan step that was running
  (`plan.step.started` / `completed`) and the direction the turn started from
  (`directive.submitted`). A file's "before" is the hash the previous change left.
- `lastWrites`, `netChanges`: the last writer per path, and a span folded to its net effect.
- `lineDiff(before, after)` in `packages/kernel/src/diff.ts`: Myers' algorithm over lines,
  after the common head and tail are set aside. A file past 4,000 lines, or two versions more
  than 1,500 edits apart, is not diffed and the view says so with the two line counts.

The browser already holds the log, so it knows every hash. What it lacks is content, and that
is the one thing asked of the server:

    GET /api/projects/:project/sessions/:session/blobs?h=<hash>,<hash>

It answers content by hash, only for hashes that session's own log names (a hash learned
elsewhere opens nothing), at most 32 hashes and about 2 MB an answer, naming the rest in
`more`. A hash never means anything else, so the client keeps what it has read.

## The document, and steering by passage

Every block of a rendered document carries the lines of the file it came from. Selecting text
(or walking the blocks with the arrow keys, Shift to extend, Enter for the actions) names a
passage as exact lines, and two actions appear:

- **Ask about this** and **Change this** put a quoted reference in the composer, with the cursor
  after it:

      Change docs/guide.md, lines 12 to 13:
      > the passage
      > as it stands

  It is plain text (`passageRef` / `parsePassageRef` in the kernel), so any model reads it. The
  direction lands on the file's own scope, not on the goal, so the goal stays the goal; the
  composer's scope goes back to `goal` once it is sent.

When the agent rewrites the file the document updates as the event arrives. The blocks that
hold a line the reader has not seen are marked, with a line saying how many changed, by whom
and in which turn. They stay marked until **Mark read** is pressed, or until the person leaves
that version having had every marked block on screen. "Read" is remembered per person in the
browser (`localStorage`), as the hash of the version last read.

The Markdown reader (`apps/web/src/work/markdown.ts`) parses to a tree and the view builds
React elements from it: no HTML string is made. Raw HTML in a document is shown as text. A link
keeps its address only if it is `http`, `https`, `mailto` or a path inside the workspace;
`javascript:`, `data:` and the rest are dropped and the words stay. Images are never loaded;
they read as their alt text. Not covered, and read as plain text: setext headings, indented
code, reference links, footnotes.

## A person's write, and claims

A person edits a file in the panel (**Edit**, then **Save**). The edit goes over the session
socket as a new client message:

    { "type": "write", "path": "docs/guide.md", "content": "…", "base": "<hash it started from>" }

and is recorded as the same `workspace.changed` the agent's write records, with the person as
the actor, on the branch they are on. The event schema did not change. The rules:

- **Who.** A participant at contributor or above (`Session.edit` in the kernel). An observer
  reads and is refused; so is anyone not in the session.
- **Which version.** `base` is the hash the edit started from. If the file has moved on (the
  agent rewrote it, someone else saved) the write is refused and the text stays in the editor;
  the person chooses to edit over the new version or to drop the edit. Nothing is merged
  silently.
- **Where.** The project's claims, exactly as for the agent (`SessionHost.humanWrite` asks the
  same guard): a path another session holds is refused and the refusal is logged
  (`workspace.blocked`); an unclaimed path is claimed for the session when the project claims on
  write.
- **How much.** 120,000 characters and a path of 240 at most, relative, no `.` or `..` parts.

A person's edit does not start an agent turn. The scripted demo model reads a document before
it changes it, so a person's edit is kept.

## The preview's sandbox

`apps/web/src/work/preview.ts` builds one `srcdoc` string: the HTML file with the stylesheets
and scripts it names by a relative path read from the workspace and set inline. Then:

- the frame is `sandbox="allow-scripts"` and nothing else: no same origin, so it has an opaque
  origin and cannot read the app, its cookies or its storage; no forms, popups, top navigation
  or downloads;
- a Content-Security-Policy is the first thing in the document: `default-src 'none'`, inline
  style and script, `data:` images and fonts. No fetch, socket, remote image, script or frame;
- a first script stops clicks on links and form submits, so the frame stays on its page.

What was not inlined (a file the workspace lacks, anything named on the network) is listed
under "Not loaded". The view says **Static preview** and what that means.

One thing it does not stop: a page's own script can still navigate its own frame to another
address (`location = …`), which sends one request there. The frame holds nothing but the page
it was given, so nothing of the session leaves with it, and the view puts the frame away when
it sees a second load. There is no server, so a page that needs one will not work.

## Every artifact has its session

- **The project page** has a Work section: every file of every session's main branch, with its
  kind, the session it is in, who wrote it last and in which turn, and how long ago. **Open**
  goes to the session with the panel on that file. **Resume** goes there with the cursor in the
  composer and a one-line recap under the top row ("Left at turn 3, idle · … · 1 thing still
  open"), from `resumeFacts`, the first facts of the handoff brief; **Read the brief** opens
  the brief itself. Read from `GET /api/projects/:project/work`.
- **Search** has a Files kind: a file is found by its path or by a line it says, and opens in
  its session. `from:` reads the last writer.
- **The stable link** is the session's route with the file: `#/p/<project>/s/<session>?file=<path>`,
  with `&view=changes` for its diff and `&resume=1` for the recap. The address bar follows the
  panel, so what is on screen can be pasted into a chat or a pull request.
- **GitHub.** The pull request comment (`packages/github`) lists the files the session changed,
  with line counts and who wrote each, linked to that change in the panel.

"How long ago" is the time this server first stored that version (the blob file's own time).
The log keeps a logical clock and no wall clock, so where the server cannot say, the row says
"time not kept" and the turn is still there.

## Layout

Beside the stream when the window has room for a stream of at least 460 px and a panel of at
least 380 px (`workLayout` in `apps/web/src/work/model.ts`), at a little under half the width;
open or closed is remembered per person. Below that it is a sheet over the stream, and on a
phone a sheet of the full height: focus moves in, Escape closes it, focus goes back. Where the
stream, the panel and the Team | Details drawer cannot all fit (under about 1,680 px), the
drawer takes the room while it is open and the panel comes back when it closes.

## Who can read what

Files are read through the session. Both routes sit under `/api/projects/:project`, which a
server of workspaces answers only to a person in that project's workspace: to anyone else, and
to a person in no workspace, the project does not exist (404), with the hash in hand or
without. A session is read through its own project; the same session id under another project
is not found. A write needs a joined socket, and a join to another workspace's session is
refused. `packages/server/test/work.test.ts` holds the probes.

## Limits, said plainly

- **Hosted function.** Blobs live under `HENOSIS_DIR`, which on the hosted function is `/tmp`
  and does not outlive an instance (docs/20_hosting.md). The log, and so the tree, the authors,
  the turns and the causes, is in Postgres and survives; a file's content does not survive a
  cold start there, and the panel says "This server no longer holds this version". A session
  can still be resumed months later; its files can be read months later on a self-hosted
  server, not yet on the hosted one. A `blobs` table is the fix.
- **Text only.** The workspace holds text. Images and other binary files are not shown.
- **No syntax colouring**, and no comments or suggestions on a document: a passage is steered
  through the composer, or edited directly.
- **One writer at a time per file.** Two people editing one document at once do not merge: the
  second save is refused and keeps its text.
- **The project list and search read main.** A file that exists only on another branch is
  reached from its session, on that branch.
