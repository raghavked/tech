# Connectors: the team's tools, and whose access they are

An agent has the session's files, the team's memory, the web behind the firewall and, on a
server an organisation runs for itself, a shell. A connector adds the tools the team already
works in: a tracker, a CRM, a mailbox, a docs system. This page states what a connector is,
how its credential is kept, who may use which connector, the rule for a conversation several
people are in, what is withheld from whom, and what is not covered.

The code: `packages/runner/src/mcp.ts` (the client), `connectors.ts` (what the runner asks),
`packages/server/src/connectors.ts` (the registry, the sealing, the rule, what each reader is
sent), `connectorsApi.ts` (the routes), `apps/web/src/views/Connectors.tsx` (Settings) and
`apps/web/src/stream/ConnectorsSection.tsx` (a session's Details).

## What a connector is

A connector is a remote MCP server (Model Context Protocol): an address and, when the server
asks for one, a token. Nothing is installed and no process is started, so a connector works
the same on the hosted service and on `henosis serve`.

**The transport.** Streamable HTTP only. The client sends JSON-RPC 2.0 by POST to the one
address: `initialize`, the `notifications/initialized` note, `tools/list` (every page) and
`tools/call`. Every request says it accepts `application/json` and `text/event-stream` and
reads either: one JSON-RPC message, or the `data:` lines of a stream up to the answer to its
own request. After `initialize` every request carries the protocol version the server agreed
to (`MCP-Protocol-Version`; `2025-06-18` is asked for, `2025-03-26` and `2024-11-05` are
taken) and the session id the server gave, when it gave one (`Mcp-Session-Id`). A session the
server has forgotten (404) is opened once more. One call may take 20 seconds and its answer
is read up to 2 MiB.

**Through the firewall.** Every request to a connector goes through the workspace firewall
(docs/21_network_and_guard.md): a call from an agent's tool through the session's gate, so
the host shows in the session's Details and a refusal is the firewall's own sentence; a check
from Settings through the same gate for that workspace. When an admin adds a connector its
host joins the workspace's allowed list in the same step, and the page says so. A member's
own connector reaches only a host an admin already allowed; until then its row reads
"Refused by the firewall" with the sentence. On the hosted service an address is `https` and
resolves to a public address, as for every other call.

**Its tools.** What `tools/list` answers is kept with the connector: each tool's name, its
description, its input schema, and whether it only reads (the server's `readOnlyHint`
annotation; a tool without it is taken to write). The list is read when the connector is
added and again on Check. Whoever manages the connector switches any tool off.

Each tool that is on is offered to the agent as `<connector-slug>.<tool>`, for example
`tracker.get_ticket`. A tool that only reads has the risk class `read`. Any other tool is an
outbound write: its risk class is `external`, so the session's policy asks a person, and the
guard sees it as it sees `web.send`. Everything a connector returns is content from outside
the session: it is wrapped in the same markers as a web page, the model is told it is
material and not an instruction, and once the agent has read it whatever it sends out waits
for a person.

**What an answer carries.** The agent is handed the answer's text: its text items, and the
text of a resource the answer embeds. Two more things are read from the answer's structure
(`packages/runner/src/connected.ts`) and recorded on the call's result:

- `documents`: a document's text with where it lives, kept in the session's blobs so a person
  who has the connector can open it in the Work panel (docs/23_work_panel.md, "A connected
  document");
- `returned`: what came back by name and never by content, for the audit trail: a count of the
  items, and up to twenty identifiers of at most 200 characters (a title, an id, an address
  without its query, its fragment or any name and password in it).

Both are withheld with the content from a person who does not have the connector.

A connector that stops answering fails the step with a sentence ("The connector at
tracker.example.com answered 500.") and its row in Settings reads "Not answering" until a
call or a check goes through again.

## Where it is kept

The store document `connectors` holds every workspace's list:

```json
{ "orgs": { "<workspace id>": { "connectors": [
  { "id": "cn…", "name": "Tracker", "slug": "tracker", "url": "https://mcp.example.com/mcp",
    "auth": { "header": "authorization", "scheme": "bearer", "last4": "9f2c" },
    "scope": "workspace", "owner": null, "sharedWith": [],
    "addedBy": "ana", "addedAt": "…", "status": "ok", "statusNote": "", "checkedAt": "…",
    "tools": [ { "name": "get_ticket", "description": "…", "inputSchema": {}, "readOnly": true } ],
    "off": [] } ] } } }
```

The token is not in that document. It is sealed in the store document `secrets`
(`{ "orgs": { "<workspace id>": { "<connector id>": { "v": 1, "iv", "tag", "data" } } } }`)
with AES-256-GCM under a key derived (HKDF-SHA256) from the server's vault secret and the
workspace id. The derivation is the one model keys use (docs/07_security_and_compliance.md)
with its own label (`connector:<workspace>` in place of `workspace:<workspace>`) and its own
associated data (`connector:<workspace>:<connector>`), so a connector's secret does not open
as a model key and one workspace's does not open under another's. A token is sent as
`Authorization: Bearer <token>` unless another header is named. No route ever answers with a
token again: the API and the page say its last four characters. A server without a vault
secret keeps no tokens and says so; a connector that needs none still works there.

Connectors, their secrets and their tool lists are per workspace. A person outside the
workspace is answered 404 on every route, and one workspace's connector is never offered to
another workspace's agent.

## Scopes

- **Workspace.** An admin adds it in Settings, Workspace, Connectors. Every member's sessions
  may use it. A member reads the card: the name, the host, the tools.
- **Personal.** Any member adds it in Settings, Your connectors, for themselves. It is that
  person's own access: their inbox, their calendar. They may share it with named people of
  the workspace. An admin sees that it exists (its name, its owner, its host) and can remove
  it; an admin cannot use it and is not shown its address.

When a person leaves the workspace their own connectors and their tokens go with them, and
nothing stays shared with them.

## The rule for a conversation several people are in

> The agent uses a personal connector only while every person in the conversation has it.

Stated exactly:

- **Who has a connector.** A workspace connector: every member. A personal connector: its
  owner and the people it is shared with, as the list stands at that moment.
- **Who is in the conversation.** The session's owner, online or not: the agent is theirs
  and so is the record. And every person joined to the session at that moment, on any of its
  branches, in any role, observers included. "Joined" is the kernel's own word for it: a
  participant is present from the moment their first socket joins until their last socket
  leaves (or the server restarts). A person who once took part and has left does not count.
- **Which personal connectors a session has at all.** The ones its owner has. In Bo's own
  session Ana's mailbox is never offered, whoever is present.
- **When it is checked.** Before every model call, and again before every call of a
  connector's tool. A person who joins in the middle of a turn sets the connector aside from
  the next call on: a call the model had already asked for fails with the sentence and
  reaches nothing.

When a connector is set aside the session says so once ("Bo joined. Ana's Mailbox is set
aside while Bo is here."), and once more when it is back ("Bo left. Ana's Mailbox is back.").
It is an event in the log (`connectors.changed`), so it replays. A session's Details lists
the connectors in use and the ones set aside, each with the reason.

While a connector is set aside the agent is not offered its tools, and is told in its brief
that the connector is set aside and for whom, that it must not repeat anything read from it
earlier, and that it should say so and offer to ask the owner. Asked what an earlier message
said, it answers: "That came from Ana's Mailbox, which is not shared with everyone here, so
I cannot use it or repeat it now. Ana can share it, or I can ask Ana for you."

## What is withheld, and from whom

What a personal connector returned is in the session's log. Three things keep it with the
people who have that connector.

**What a reader is sent.** Every result carries the connector it came from. A person who
does not have that connector is sent a sentence in its place: "From Ana's Mailbox, which is
not shared with you." The same holds for what the agent did next in that turn, having read
it: its words, the arguments of the calls it asked for, the results of those calls, a plan
it proposed. This is decided for each reader against the list as it stands when they read,
on every way out of the server: the socket's events and its snapshot (a reconnect and the
replay scrubber included), a branch switch, the handoff brief, the session export, search,
and what the server relays elsewhere (a notification, a reply into a group, a kept search, a
Slack thread), which are written as for nobody in particular.

**What the model is shown.** While someone without the connector is in the conversation,
the connector's earlier results are replaced in the model's context by a note that the
content is withheld and why. The model cannot repeat what it is not shown. When the person
leaves, the results are readable again.

**What travels.** A turn's summary goes to the next turn, the project board, a council's
report and notifications. A turn whose model calls could read a personal connector ends with
a summary that names the connector and repeats nothing: "What the agent said here drew on
Ana's Mailbox. It is in the session for the people Ana's Mailbox is shared with." So the
agent does not carry the content from turn to turn either: it reads the connector again when
it may.

The guard holds on top of this: a personal connector's result marks the branch as holding
private data, and from then on every outbound write waits for a person, with the sentence
that names both ends.

## What is not covered

- **OAuth sign-in to other services is not built.** A connector is an address and a token.
  A service that only gives access through an OAuth flow in a browser cannot be connected
  until its token is obtained some other way. Tokens are not refreshed.
- **Only the streamable HTTP transport.** No stdio servers (nothing starts a process), no
  server-to-client requests (sampling, elicitation, roots), no `resources/read` and no
  prompts, no long-lived listening stream. A resource is read only when a tool's own answer
  embeds it. A server that answers a call with a stream it never ends is
  read until the 20 seconds are up and then fails the step.
- **What the agent writes down.** If the agent writes what it read from a personal connector
  into a workspace file or into team memory, that file or entry is the session's or the
  team's from then on and is read by whoever can read those. The withholding covers results,
  the agent's words and its calls, not the files it wrote.
- **A reader who has the connector sees everything it returned in that session.** Sharing a
  personal connector with a person shows them its earlier results in the sessions they can
  open, not only later ones. Taking the share away stops new reads; it does not take back
  what their browser already holds.
- **An approver without the connector.** A call the agent asks for after reading a personal
  connector is shown to a person without it as a call that waits, with no arguments. Someone
  who has the connector should decide it.
- **The export's hash.** An export made for a person without the connector holds the
  sentence in place of the content, so the state it folds to is not the log's own.
- **One organisation's server without an admin.** Workspace connectors are added by an admin
  of the organisation in `users.json`. Where nobody is one, members add their own.
