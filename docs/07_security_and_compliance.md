# Security, authority and compliance notes

## What the kernel guarantees

- **Attribution.** Every directive, vote, resolution, handoff and role change is an event
  signed by its actor id and chained by hash. "Who told the agent to do that" is a lookup.
- **Authorisation before the model.** Observers cannot steer; resume and cancel need the
  driver or an owner; merges and contention resolutions need the driver or an owner; roles
  are granted only by owners (drivers may grant up to driver). The checks live in one place,
  `Session`, and the reducer independently shadows under-ranked directives on replay.
- **Approvals bound to content.** An approval id is derived from the hash of the exact tool
  call; votes reference that id. Only humans vote; a deny by any eligible voter wins.
  Quorum rules require distinct voters at or above a role; a release gate adds ratings.
- **Replayable audit.** `henosis verify` checks every branch's chain and that replay from a
  snapshot equals full replay. `henosis report` renders the full who-did-what table.

## Identity

Who an actor is decides every rank check above, so the server answers it in one place,
`packages/server/src/auth.ts`, in one of four modes picked by configuration: `dev`, `oidc`,
`supabase` and `accounts`. `GET /api/auth` tells a client which mode it is in and, under
single sign-on, where to send the person.

**Modes.**

- `dev` (Starter, the default): an optional shared token (`--token` or `HENOSIS_TOKEN`) that
  every websocket `join` must carry, and a client-asserted user id that `users.json` may or
  may not know. Nothing is proven; a person the file does not know is first-in-owns in a
  session and sees every project. This is what the tests, the demo and `pnpm e2e` run.
- `oidc` (Team edition): `HENOSIS_OIDC_ISSUER` and `HENOSIS_OIDC_CLIENT_ID` (optionally
  `HENOSIS_OIDC_AUDIENCE`) name the organisation's OpenID Connect provider. The web app runs
  the authorization code flow with PKCE in the browser (`apps/web/src/auth.ts`): the person
  leaves for the provider, comes back with a code, and the browser exchanges it for an ID
  token directly with the provider; the Henosis server never sees the code or a client
  secret (there is none; the client is public). The ID token rides on every websocket
  `join`, `project.subscribe` and `chat.subscribe` (a `token` field, or the socket's
  `Authorization` header / `?token=`) and on every HTTP request as `Authorization: Bearer`.
  The server verifies it with `jose` against the provider's discovery document and JWKS:
  signature, issuer, audience (the client id unless `HENOSIS_OIDC_AUDIENCE` says otherwise)
  and expiry. The token is kept in memory and sessionStorage, never localStorage; a minute
  before it expires the app refreshes it through the provider when a refresh token was
  issued, otherwise the person signs in again and lands where they were.
- `supabase` (the hosted deployment, `20_hosting.md`): `HENOSIS_AUTH=supabase` with
  `SUPABASE_URL` and `SUPABASE_ANON_KEY`. Supabase Auth signs the person in with an emailed
  one-time code (or the magic link in the same mail) through supabase-js in the browser; the
  access token it issues rides on every `join` and request as the ID token does under oidc,
  and the server verifies it with `jose` against the project's JWKS (`<url>/auth/v1/
  .well-known/jwks.json`, ES256; issuer `<url>/auth/v1`, audience `authenticated`), or
  against `SUPABASE_JWT_SECRET` for a project still signing HS256. The user id is `sub`, the
  name `user_metadata.full_name`, then `name`, then the email. On a server of workspaces
  (the hosted default, "Tenancy and model keys" below) a person the server does not know is
  placed nowhere: they make a workspace or open an invitation. On a `shared` server such a
  person is placed by `HENOSIS_AUTO_JOIN` (`org:team:project:role`, default
  `default:default:default:contributor`; the org, team and project are created on first
  use), so a new sign-up lands in a working team.
- `accounts` (built-in accounts, `20_hosting.md`): `HENOSIS_AUTH=accounts`. The server keeps
  people itself, with no outside service: an email and a password (scrypt, a salt per
  account) give a session token, 32 random bytes of which only the SHA-256 is stored, good
  for thirty days from its last use. The token rides on every `join` and request as the
  other modes' tokens do. The user id is the account's own opaque id. An address counts as
  proven only after a mailed code was entered, so without a mailer nobody's is.

**Claims.** The user id is the token's `sub` (stable, opaque) or, when `orgs.json` sets
`sso.userIdClaim: "email"`, its `email` (readable, but a provider may let it change). The
groups are read from the claim `sso.groupsClaim` names (`groups` when it names none). Both
are read from the mapping as it stands when a token is verified, so a change made through
`PUT /api/sso` holds from the next token with no restart, and `GET /api/auth` tells the web
app which claim names the person (`userIdClaim`, when it is not `sub`) so the id it asserts
is the one the server reads. Changing `userIdClaim` on a server people already use gives
every person a new id: their memberships in `users.json` are under the old one. The
display name is `name`, then `preferred_username`, then `email`; `users.json` wins for a
person it knows. In oidc mode a user id the client asserts beside the token (`userId`,
`actor.id`, `?user=`) must equal the token's, or the request is refused with
`unauthorized: the user id does not match the token`; an assertion without a token is
refused too. A request with neither is refused as well (`401`, `unauthorized: sign in first`)
wherever people sign in: oidc, Supabase and built-in accounts, on a one-organisation server
as on a server of workspaces. Three things answer without a token: `GET /api/auth` (how to
sign in), the health route, which then lists no sessions and no projects, and the built-in
accounts' own sign-up and sign-in routes. A socket nobody signed gets the same refusal to
`join`, `project.subscribe` and `chat.subscribe`. Only the dev mode, which has no sign-in,
answers a request that names nobody. The actor recorded in the session log is the verified
id, by the server's hand.

**Mapping.** Membership comes from the directory's groups through an `sso` block in
`orgs.json`, merged with `users.json`:

```json
{
  "sso": {
    "name": "Okta",
    "groupsClaim": "groups",
    "orgs": { "acme-everyone": "northwind", "acme-admins": { "orgId": "northwind", "role": "admin" } },
    "teams": { "acme-payments": "payments", "acme-payments-leads": { "teamId": "payments", "role": "lead" } },
    "projects": { "acme-onboarding": "onboarding" }
  },
  "orgs": [ ... ]
}
```

A plain id grants `member`; the object form carries a role (`admin` for an org, `lead` or
`manager` for a team, a project role for a project). Where the file and the directory name
the same org, team or project, `users.json` wins, so a lead can still raise someone by hand.
A person neither names is an observer everywhere until a lead adds them (`/api/me` lists no
projects for them, and the sign-in step says so). The merged user is recomputed on every
verified request, so a group change reaches the next join; session roles then derive exactly
as in dev mode (`deriveSessionRole` in `packages/fleet/src/identity.ts`). Lead rank has no
directory counterpart, which is why the mapping carries roles: the convention is the
customer's (`<org>-<team>-leads`), not ours.

**People are kept across a restart.** In oidc mode the server writes down who each verified
token named: the person's name, their address when the provider proved it, and the
memberships their groups gave them (store documents `sso-users.<xx>`, 256 small documents
keyed by a hash of the person's id, each written only when something about one of its people
changed). After a restart the member lists, the pickers and a lead's standing are there
before anyone signs in again. What is kept is what the directory said, never the merged
person: it is merged with `users.json` as that file stands at the start, so a role an admin
changed since is not undone. A person who has left the directory stays listed, with the
memberships of their last sign-in, until the mapping changes or SCIM arrives: nothing tells
the server between sign-ins that somebody is gone.

**Setting the mapping.** An admin of the organisation reads and sets the `sso` block over
HTTP, in place of editing `orgs.json` by hand (which on Postgres is a row nobody can edit):

```
GET /api/sso                the mapping, or null
PUT /api/sso  { "sso": { ... } }   set it; { "sso": null } removes it
```

Only an admin of an organisation on the server may (403 for anyone else, a team lead
included); in dev mode with no `users.json` it is the owner's, behind the shared token. Under
real sign-in nobody is an admin on trust, so the first admin comes from `users.json` or from
a mapping written by hand once. Every id the mapping names must exist: "Group acme-growth
maps to grwth, which is not a team here." A field the mapping does not have is refused by
name. When the mapping changes, what the old one gave the people it placed is dropped at
once, and each is placed again by their next request. The change is a row of the audit trail.
A server of workspaces has no directory mapping (409): each workspace invites its own people
and places them in its teams.

**A sign-in that ends closes its sockets.** A socket is verified when it joins. Every thirty
seconds the server verifies each open socket's token again (`ServerOptions.socketRecheckMs`),
so a socket whose ID token has expired, or whose built-in account session was ended or timed
out, is told `unauthorized: the token has expired` and closed within a minute. The web
client does not re-dial on that message: it asks the person to sign in. Verification is
local (the provider's keys are cached), and a provider that cannot be reached closes nothing.
A token says only when it expires. What ends a sign-in sooner is in "Revocation" below.

**Revocation** (`packages/server/src/revocation.ts`, under `oidc`). A provider has two ways to
say that a sign-in ended before its token did, and the server takes both.

- *Back-channel logout* (OpenID Connect Back-Channel Logout 1.0). Register
  `https://<your host>/api/auth/backchannel-logout` as the client's back-channel logout URI
  at the provider. The provider posts `logout_token=<a signed token>` there
  (`application/x-www-form-urlencoded`). The server verifies it as it verifies an ID token
  (the provider's key, the issuer, this client as audience) and checks that it is a logout
  token: it carries the logout event, no nonce, a `jti`, a time of issue no older than ten
  minutes, and a `sub`, a `sid`, or both. With a `sid` the tokens of that one session are
  refused from then on; without one, every token of that person issued up to the logout.
  Every open socket is checked again at once, so the ones the logout covers are told
  `unauthorized: your sign-in was ended by <provider>; sign in again` and closed within the
  second, not at the next thirty-second round. The route answers 200 with nothing, 400 with
  `error` and `error_description` for a token that is not a valid logout token, and does not
  exist (404) on a server that signs nobody in through a provider. The logouts are kept
  thirty days in the store document `oidc-revocations`, so a restart and a standby refuse
  the same tokens. A logout by `sid` reaches only tokens that carry a `sid`: ask the
  provider to put it in ID tokens (`backchannel_logout_session_supported`).
- *Token introspection* (RFC 7662). When the provider's discovery document names an
  `introspection_endpoint` and the operator sets `HENOSIS_OIDC_CLIENT_SECRET`, the
  thirty-second check of an open socket also asks the provider whether the token is still
  active, with the client id and that secret as HTTP Basic credentials. An answer is believed
  for sixty seconds (`HENOSIS_OIDC_INTROSPECT_SECONDS`, ten at least), so several sockets of
  one sign-in ask once. `active: false` closes the sockets with the same sentence and the
  token is refused on every route until it would have expired. A provider that cannot be
  reached, or that refuses the question, ends nothing, and the log says so once a minute.
  The secret stays on the server: the browser still signs in as a public client with PKCE.
  The cost is one request to the provider per open sign-in per minute; at ten thousand
  people that is about 170 a second, so check the provider's rate limit before turning it on.
  Without the secret, or with a provider that has no introspection endpoint (Microsoft Entra
  ID has none), a token is believed until it expires: keep ID tokens short.

**A person the directory took out of a group.** Directory groups reach the server on the
token. A person taken out of a group is out of what the group gave them at their next
request with a token that no longer carries it; nothing waits for the mapping to change.
A person who is removed from the provider altogether never shows another token, and a token
that merely expired does not say whether its person left. So the server keeps the day each
person last showed a valid token (documents `sso-seen.<xx>`) and, once an hour, takes back
what directory groups gave anyone who has shown none for seven days
(`HENOSIS_OIDC_ABSENT_DAYS`; `0` turns the rule off). They are no longer listed in those
teams and projects, a row of the audit trail says why, and when they sign in again their
groups are read afresh. What `users.json` or an admin's hand gave them is not touched. A
company that needs a leaver gone the same minute uses directory sync, below.

**Directory sync (SCIM 2.0)** (`packages/server/src/scim.ts`, `scimApi.ts`). The mapping
above is pull: memberships are read off the token at sign-in. Directory sync is push: the
company's identity provider creates, changes and deactivates people and groups between
sign-ins, over SCIM 2.0 (RFC 7643, RFC 7644). It works for a workspace on a server of
workspaces and for the organisation of a one-organisation server, and it needs a real way to
sign in (`oidc`, `supabase` or `accounts`); a server in `dev` mode offers none.

*Setting it up.* An admin opens Settings, Workspace, "Directory sync" and makes a
provisioning token. The token is shown once; only its SHA-256 is kept (document
`scim-head.<workspace>`), and making or revoking one is a row of the audit trail. A
workspace keeps five live tokens at most, so one can be replaced without a gap. The identity
provider is given the base URL the card shows, `https://<your host>/api/scim/v2`, and the
token as its bearer token. The token is read from the `Authorization` header only.

In Okta:

1. Add or open the application, and under General turn on SCIM provisioning.
2. Under Provisioning, Integration: SCIM connector base URL is the address from the card;
   unique identifier field for users is `userName`; supported actions are Push New Users,
   Push Profile Updates and Push Groups; authentication mode is HTTP Header, and the token
   is the provisioning token.
3. Test the connector, then under Provisioning, To App turn on Create Users, Update User
   Attributes and Deactivate Users.
4. Assign people and groups to the application, and under Push Groups choose the groups to
   push.

In Microsoft Entra ID:

1. Open the enterprise application, then Provisioning, and set the mode to Automatic.
2. Tenant URL is the address from the card and Secret Token is the provisioning token.
   Test Connection, then save.
3. Under Mappings keep `userPrincipalName` to `userName` and `mail` to
   `emails[type eq "work"].value`. To match people by subject, map `objectId` to
   `externalId`: Entra ID puts it in the ID token as `oid`, which the server reads.
4. Assign users and groups, set the scope to assigned users and groups, and turn
   provisioning on.

*What the routes are.* `ServiceProviderConfig`, `ResourceTypes`, `Schemas`; `Users` and
`Groups` with create, read, list, replace (`PUT`), `PATCH` and `DELETE`. Lists take
`startIndex` and `count` (100 by default, 200 at most) and one filter, `attribute eq
"value"`: `userName`, `externalId`, `id` or `emails.value` for users, `displayName`,
`externalId`, `id` or `members.value` for groups. `PATCH` takes the operation shapes both
providers send: an operation without a path whose value is an object (`{"active": false}`),
`op` in any letter case, `"True"` and `"False"` as strings, paths such as
`emails[type eq "work"].value` and `name.givenName`, members added as a list and removed
either as `members[value eq "id"]` or as a list in the value. Attributes the server does not
keep (the enterprise extension, a title, a password) are accepted and ignored. Bulk, sorting
and ETags are not supported, and `ServiceProviderConfig` says so. Every answer is
`application/scim+json`; a refusal is SCIM's error object with the status and, where the RFC
has one, a `scimType`. A workspace's provider may make 300 requests at once and 40 a second
after that; a body may be one megabyte; twenty wrong tokens from one address are answered
429 until some time passes.

*What a pushed user means.* A user the directory pushes becomes a person of the workspace
when their sign-in is matched to it, with no invitation. The match is made by something the
sign-in proved, never by an address somebody merely typed:

- the token's subject equals the directory's `externalId` (`sub`, or `oid` where the
  provider sends one), or equals its `userName`; or
- the address the sign-in proved is one the directory lists for the user: `email_verified`
  under `oidc`, a confirmed address under `supabase`, a mailed code under `accounts`.

A pushed user who is already in the workspace is matched at the push itself, by their id or
by the address their row holds, so a member the directory pushes and then deactivates is
taken out without waiting for a request of theirs. A user the directory pushed as
deactivated is matched only to take a member out; a stranger who proves that address is
made nothing. Until a match, an active user is listed on the card as waiting for their first sign-in. On a
one-organisation server under `oidc` an admin can say that the directory's `externalId` is
the subject of the sign-in token, as Okta's is; each pushed user is then a person of the
organisation, listed among its people and placed in its teams, before they have ever signed
in. A server of workspaces does not offer that, because there the directory and the sign-in
are not known to be the same company's.

`active: false` or `DELETE` takes the person out at once: they leave the workspace as any
removed person does (its sockets let go, its groups, their inbox of it), their sockets are
closed, and their private sessions can be taken over by an admin. On a one-organisation
server, which shows itself to anyone who can sign in, they are also refused at sign-in from
then on (`unauthorized: your organisation's directory deactivated this account`) and their
built-in account sessions end. Activating them again in the provider brings them back.

*What a pushed group means.* A group is a team: the first push makes a team of that name (or
takes the team that already has it), and the group's members are placed in it as members. In
Settings an admin can make a group name the leads of a team, or the admins of the workspace,
instead. Once a group names the admins, it decides who is one among the people the directory
manages; people the directory does not manage keep the role they have. Renaming a group in
the provider does not rename the team. Deleting a group takes back what it gave and leaves
the team.

*What is refused.* The directory never ends a workspace's last admin: deactivating or
deleting that person, taking them out of the group that names the admins, or deleting that
group is answered 409 with a sentence the provider shows in its provisioning log, and
nothing changes. A person the directory manages is not changed by hand: removing them,
changing their place in a team that comes from a group, and (once a group names the admins)
changing their role are refused in Settings with "managed by directory sync", and their row
says so. On a server of workspaces a managed person may still leave a workspace by
themselves; the directory then does not bring them back until it activates them again.

*Tenancy.* A token belongs to one workspace. Users and groups of another workspace do not
exist for it: not by id, not in a list, not through a filter, not as a member of a group.

*Where it is kept.* In documents of its own, per workspace, never in the documents that
hold everyone: `scim-head.<workspace>` (tokens and settings) and `scim-users.<workspace>.<xx>`
and `scim-groups.<workspace>.<xx>`, 256 small documents each by the first characters of an
id, so one change rewrites a handful of records.

*What it does not do.* It does not rename teams, does not put groups inside groups, does not
copy managers or departments, and does not sign anyone in: SCIM says who may be here, the
sign-in says who is at the keyboard. Device trust as an input to approval rules, and
per-participant signatures on approvals, are still to come
(`docs/research/identity-sso-device-trust.md`).

## Tenancy and model keys

One server holds organisations in one of two ways, set by `HENOSIS_TENANCY`
(`packages/server/src/orgs.ts`). `shared` is the one-company server: identity places people,
and a person placed nowhere still sees the organisation as an observer. It is what `henosis
serve` runs unless told otherwise. `workspaces` is the hosted service, and the default for
the hosted function under `HENOSIS_AUTH=supabase`: each company makes its own workspace (an
org), invites its people, and nothing of a workspace is visible to anyone outside it.

**Isolation on a server of workspaces.** Membership decides everything a person can see.

- Every route except `/api/auth` and `/api/health` needs a signed-in person; without one the
  answer is 401. Under Supabase or OIDC sign-in the person a request acts as is the one the
  verified token names, never one the client asserts beside it. A dev-mode server set to
  `workspaces` still takes the client's word for who it is; that pairing is for tests.
- A route that names an org, a team, a project or a session is answered only to members of
  the workspace it belongs to. Anyone else gets 404, the same answer as for a thing that was
  never there, so a workspace's existence is not disclosed.
- A websocket `join`, `project.subscribe` and `chat.subscribe` check membership the same way.
- A session is opened by its id. A session id that already lives in another project is
  refused, so one workspace cannot open another's session by learning its id.
- `/api/health` is open to anyone and lists no sessions and no projects.
- Usage and search read one workspace: the person's own. A council convenes only the member
  models of the workspace's own people and its own shared agents. A device subscribes to
  push only for the person signed in on it.
- `HENOSIS_AUTO_JOIN` places nobody. A person is in a workspace because they made it or
  accepted an invitation to it. One person can make five (`HENOSIS_MAX_WORKSPACES_PER_PERSON`).

**Roles.** A workspace has admins and members. An admin manages the members, the
invitations, the model keys, the teams and the projects; a member sees the people, the
projects and what the workspace runs on, and can leave. The person who
makes a workspace is its admin, and a workspace keeps at least one: the last admin cannot be
removed or made a member.

**Teams and leads.** Inside a workspace a person can be placed in teams, as a member or as
the team's lead (`packages/server/src/teamsApi.ts`; Settings, Workspace, "Teams and leads").

- A team that **has members** is worked in by them: they start sessions in its projects and
  contribute to each other's, and its lead owns those sessions as a lead does on a
  one-organisation server (the same `deriveSessionRole`). Everyone else in the workspace
  **reads** that team's projects: they open its sessions as observers, find them in search
  and see them in the rail, and cannot start a session there, steer one, or write the team's
  memory. Asked to, the server refuses with who can change it: "You read API: it is the
  Payments team's. A lead of Payments or an admin of the workspace can add you to the team;
  then you can start sessions here."
- A team **nobody was placed in** is open to the whole workspace, as every team was before.
  A small company that never places anyone changes nothing, and a larger one moves one team
  at a time: naming the first lead of Payments takes nobody's work in Growth away.
- An **admin** of the workspace owns everywhere, placed or not.
- Sessions stay open by default and private sessions stay private: a private session is read
  by its list alone, whatever anyone's team.

Who places people: an admin, anyone; a team's lead, that team's people, as member or lead; a
person, themselves out of a team. A member cannot make themselves a lead or put themselves in
a team (403), a lead has no hand in another team, and a lead is not an admin of the workspace.
A person must already be in the workspace: a team is not a way in. Making an admin a member
again also makes them a plain member of their teams. Every change is a row of the audit
trail. A role changes what a person may do from their next join; a session they are already
in keeps the standing they joined with until they open it again.

```
GET    /api/workspaces/:org/people?q=&team=&limit=&offset=    people with their teams, 50 a page (200 at most)
PUT    /api/workspaces/:org/teams/:team/members/:user { role }   member or lead
DELETE /api/workspaces/:org/teams/:team/members/:user
```

**A workspace keeps a way back.** A workspace whose only admin leaves the company has nobody
who can manage keys, people or limits, and nothing inside it can fix that. Three things
answer it:

- Once a workspace has three people and one admin, Settings asks its admin to name a second.
- Whoever runs the server can make a person an admin: `henosis workspace admin <workspace>
  <email or user id>` (`20_hosting.md`). The grant is a row of the audit trail, by "Operator",
  and the workspace's admins and the person are told.
- When a person is removed, their private sessions would be read by nobody. An admin sees
  them listed in Settings (the project and whose they were, never a title) and can take one
  over: it becomes that admin's to read, share or open, the people it was shared with keep
  it, the record says whose it was, the audit trail gets a row and the other admins are told.
  A private session whose owner is still in the workspace is not on the list and cannot be
  taken: to an admin it does not exist. This is for a server of workspaces, where membership
  is definite; a one-organisation server, where a person its files do not name still works
  on trust, lists none.

```
GET  /api/workspaces/:org/orphans                    private sessions of people who left (admin)
POST /api/workspaces/:org/orphans/:session/take      take one over (admin)
```

**Invitations.** An admin makes a link (`#/join/<token>`). The token is 24 random bytes, is
answered once, to the admin who made it, and is stored only as its SHA-256 hash; no route
shows the token or the hash again. A link works for 14 days. Addressed to an email, it is
accepted once and only by a person whose verified token carries that address. Left open, it
admits anyone who holds it until it expires or an admin withdraws it. An admin sees every
invitation of the workspace with its state (open, used, expired, withdrawn).

**Providers.** A workspace connects a key for one model provider or for several
(`packages/server/src/keys.ts`, `models.ts`, `providersApi.ts`; Settings, Workspace, "Model
keys"):

| Provider | Called at | Spoken to through |
|---|---|---|
| `anthropic` | Anthropic's API | the Claude adapter (`packages/runner/src/claude.ts`) |
| `openai` | `https://api.openai.com/v1` | the OpenAI-compatible adapter (`openaiCompat.ts`) |
| `google` | Gemini's OpenAI-compatible endpoint, `https://generativelanguage.googleapis.com/v1beta/openai` | the same adapter |
| `custom` | a base URL the workspace gives, with a name it chooses | the same adapter |

`custom` is any endpoint that speaks the Chat Completions format with tool calling: a gateway
such as OpenRouter, a provider such as Mistral or Groq, or a company's own vLLM or Ollama
serving open-source models. One custom endpoint per workspace. Each provider has its own
sealed key, its own default model and its own status. A provider's models are never listed
from memory: the admin picks the default from what the provider's own `GET <base>/models`
answers (Anthropic's list for Anthropic), and a provider other than Anthropic runs nothing
until a model is picked. One connected provider is the workspace's default, the first one
connected until an admin chooses another.

What runs on what: a session's agent runs on the workspace default unless its owner's agent
profile names a connected provider or a model id of its own; a member model in a council
runs on the provider and model its profile names, so one council can seat members on
different providers answering the same rounds (`19_council.md`, "Member models"). A member
model whose profile names a provider the workspace has not connected runs as it would in a
workspace without a key, said once in the server's log and shown in the convene sheet; a
session in that case runs on the workspace default. Every model call's event records the
model id and the provider beside its token counts, and `GET /api/usage` sums them in
`byProvider` (by model and by person within each provider) and per person in `byUser`.

**Where a custom endpoint may point.** The server sends the workspace's key to the base URL
the workspace gave, from inside the server's own network, so on a server of workspaces the
URL is held to a rule (`packages/server/src/endpoints.ts`): it is `https`, and every address
its host resolves to is on the public internet. Loopback, private (10/8, 172.16/12,
192.168/16, fc00::/7), link-local (169.254/16, where cloud metadata lives, and fe80::/10),
carrier-shared, multicast, reserved and IPv4-mapped forms of these are refused. The rule is
applied when the URL is saved and again at every call: the server resolves the name itself,
refuses a forbidden address, and connects to the address it checked, so a name that changes
its answer after it was saved gains nothing. No redirect is followed, by this endpoint or by
any other provider's, so a key goes only to the host it was meant for. `henosis serve` for
one organisation runs on that organisation's own network: there `http` and private hosts are
allowed, which is how a team reaches its own Ollama. The policy follows the server's
tenancy and is not the workspace's to choose.

**A model key's lifecycle.** The hosted service has no provider key of its own and reads
none from the environment (`envKey: false` in `api/server.ts`). Each workspace brings its
own. The steps are the same for every provider; "the provider" below is the one the key is
for.

1. *Connect.* An admin pastes the key in the provider's row in Settings, Workspace. A
   member who tries is answered 403; a person outside the workspace, 404. The server checks
   the key with the provider by listing models with it, which spends no tokens. A key the
   provider refuses is not stored, and neither is a custom endpoint the rule above refuses.
2. *Seal.* The key is encrypted with AES-256-GCM under a key derived with HKDF-SHA256 from
   `HENOSIS_KEYS_SECRET` and the workspace id, with a fresh random nonce each time. The
   workspace id and the provider are bound in as associated data, so a sealed key copied
   into another workspace's place does not open.
3. *Store.* The `keys` document of the store holds, per workspace and provider: the nonce,
   the authentication tag and the ciphertext; the key's last four characters; who connected
   it and when; the provider's default model; whether the provider last accepted it and when
   that was checked; for a custom endpoint its base URL and name. Beside them it holds which
   provider is the workspace's default. Nothing else of a key is kept, and nothing in the
   clear.
4. *Use.* From the next turn the work that runs on that provider uses the key. The server
   opens it in memory when a turn needs it and sends it to that provider and nowhere else.
   No route answers it again: the API shows an admin the last four characters, who connected
   it and when, and a member only that the provider is connected and which model it runs.
   The session log records the model's name, the provider and the tokens used, not the key.
5. *Refusal.* When the provider turns the key down in the middle of a turn (401 or 403), the
   server remembers it on that provider alone, Settings shows "Refused by" and the provider's
   name, and the turn ends with a sentence telling the team an admin can replace the key. An
   admin can check it again at any time.
6. *Replace and disconnect.* Replacing seals the new key over the old one. Disconnecting
   deletes that provider's sealed key from the document; work that ran on it runs on the
   workspace default, and a workspace with no key left returns to the scripted demo model,
   which is also what a workspace without a key runs.
7. *Rotation.* The secret is changed without stopping work and without anyone connecting a
   key again; see "The sealing key" below. Changing it with no previous secret given makes
   every sealed key unopenable, and each workspace then connects its keys again.

Usage is billed by each provider to its key's owner. `HENOSIS_OFFLINE=1` blocks every
provider call, every workspace key included; keys are kept and not called.

**The sealing key** (`packages/server/src/keys.ts`, `sealing.ts`). One secret, 16 characters
or more, seals every model key and every connector credential. It is never in the store.
Without it the server keeps no keys and Settings says so. It reaches the server in one of
three ways; set exactly one:

| Variable | What it holds |
| --- | --- |
| `HENOSIS_KEYS_SECRET` | the secret itself |
| `HENOSIS_KEYS_SECRET_FILE` | the path of a file that holds it: a Docker or Kubernetes secret mounted into the container |
| `HENOSIS_KEYS_SECRET_COMMAND` | a command that prints it: the command-line tool of a key-management service or a secrets manager |

The command is run once, when the server starts. It is run without a shell: the line is
split into words (quotes keep a word together; a JSON array of strings is taken as the
words), and nothing is expanded, piped or substituted. It has ten seconds
(`HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT`, in seconds). What it prints is the secret, less
surrounding white space, and is never logged. A file that cannot be read, a command that
fails or runs out of time, and a secret shorter than 16 characters each stop the server
before its port opens, with one line that names the variable and how it failed and nothing
the command printed. `henosis serve` on a folder store with none of the three set keeps a
random secret beside the store in `keys.secret` (mode 600); that suits one machine, and it
means a copy of the whole folder carries both the sealed keys and the secret.

*How this maps to a key-management service or a secrets manager.* Keep the secret there and
give the server a way to read it at start, with the server's own identity:

```
# AWS Secrets Manager, with the instance's or the task's role
HENOSIS_KEYS_SECRET_COMMAND='aws secretsmanager get-secret-value --secret-id henosis/sealing --query SecretString --output text'
# Google Secret Manager
HENOSIS_KEYS_SECRET_COMMAND='gcloud secrets versions access latest --secret=henosis-sealing'
# HashiCorp Vault
HENOSIS_KEYS_SECRET_COMMAND='vault kv get -field=value secret/henosis/sealing'
# a secret a KMS key wraps: the command unwraps it with that key
HENOSIS_KEYS_SECRET_COMMAND='aws kms decrypt --ciphertext-blob fileb:///etc/henosis/sealing.enc --query Plaintext --output text'
```

The last one prints base64, which is a fine secret as it stands. A secrets operator that
writes the secret to a file (the Secrets Store CSI driver, Vault Agent, External Secrets) is
`HENOSIS_KEYS_SECRET_FILE`. Access to the secret is then granted, logged and revoked in the
company's own service, and it is in no environment file and no image. The image holds no
cloud tool: add the one you use to an image of your own built on it.

*What this is not.* The server reads the secret once and holds the keys it derives in its
own memory for as long as it runs. It does not call a key-management service for each
request, the sealed keys are not wrapped one by one by a KMS key, and revoking the server's
access in the KMS does not stop a server that is already running: stop the server for that.
A person who controls the running server can read the keys it opens. Keys held and used
inside the customer's KMS for every operation (bring your own key in the strict sense) are
not built.

*Changing it without downtime.*

1. Put the new secret where the server reads the current one, and give the old one as
   `HENOSIS_KEYS_SECRET_PREVIOUS` (or `HENOSIS_KEYS_SECRET_PREVIOUS_FILE`, or
   `HENOSIS_KEYS_SECRET_PREVIOUS_COMMAND`). Restart the server, or let the standby take
   over with the new settings. Everything still opens: what was sealed under the old secret
   opens under it, and anything connected from now on is sealed under the new one.
2. `GET /api/health` now says `sealing: { source, previous: true, pending: <n>, unreadable }`:
   `pending` is how much is still sealed under the previous secret. An admin reads their own
   workspace's part on the "Sealing key" line in Settings, Workspace.
3. Run `henosis keys rotate --dry-run` with the server's environment to count what would be
   sealed again; it writes nothing. Then run `henosis keys rotate`. Like `henosis account
   reset`, the command works beside the running server: it leaves a request in a document of
   its own (`keys-rotation`), and the serving process seals each model key and connector
   credential again under the current secret, keeps what each says of itself (who connected
   it, its model, what the provider last said), writes a row in the audit trail of each
   workspace that had something, and leaves the count for the command to print. It is safe
   to run twice and safe to interrupt: what is already under the current secret is left
   alone, and a request a stopped server never served is carried out when a server starts.
4. When `pending` is 0, take the previous secret out of the environment at the next restart.

The push keys a browser hands the server when a person turns notices on are sealed with the
same secret (`sealedKeys` in the person's `devices-*` document). A row stored before they
were sealed is read as it is and sealed the next time the document is written;
`henosis keys rotate` seals those and the ones under the previous secret, and counts them
with the rest. They are a person's and no workspace's, so no audit trail has a row for them.

A stop link in a mail the server sent before the change still works while the previous
secret is given: the link is signed with the secret, and the server accepts one signed with
either. Once the previous secret is taken out, a link from before the change is refused and
the next mail carries a good one. A secret that
leaked is answered by this rotation together with each key's owner revoking the key at its
provider, since what leaked could open the sealed keys in any copy of the database.

**What is logged.** The server's log says who connected a key and for which workspace, who
disconnected one, who made a workspace, and that the provider refused a workspace's key. It
never carries the key, its last four characters or the sealed bytes.

**What this does not do.** The server holds the secret and opens keys in its own memory, so
a person who controls the running server, or who has both the database and the secret, can
read them. A workspace's key is one credential that all of its agents on that provider use:
any member who can steer an agent spends on it, and budgets are soft. A custom endpoint is
trusted with whatever the agents send it, as any provider is; the rule above keeps it from
being a way into the server's network, not from being a poor choice of provider. A session
branch cannot yet be pinned to a model of its own: two models answer the same task side by
side in a council, not in two branches of one session. Per-participant credentials and a
broker that keeps secrets out of the server's process are phase 1.

## Private sessions

A session is open to the people of its project, as it always was: any of them can find it on
the board, open it, and take the role identity gives them. A person can instead start a
**private** session (a choice on the new-session control), and the owner of any session can make
it private or open again from its share sheet. Only the owner has that switch.

A private session is read by its owner and by the people the owner shared it with by name, and
by nobody else. The list is the store document `privacy`, by session id
(`packages/server/src/privacy.ts`). A session chosen as private is on its maker's list before it
exists, so there is no moment in which it was open.

**A lead** of the project (a project or team lead, a workspace admin) who is not on the list
learns two things: that a private session exists, with its owner and its status, and what it
spends. The spend is the workspace's money. A lead is never told its title, its goal, its
summaries, its files, its claims or anything said in it, and cannot open it. On the board the
row reads "Private session" and says so.

**Every exit.** A session leaves the server in many places. Each is cut by the same list, and
each has a server test in which a project member who is not on the list gets nothing
(`packages/server/test/privacy.test.ts`):

| Exit | For a person off the list | For a lead off the list |
| --- | --- | --- |
| Websocket `join` | Refused as an unknown session. | The same. |
| The project ledger (`project.subscribe`, `GET /api/projects/:p`, `/sessions`) | No event and no row of it. | It was registered, as "Private session"; its status and usage; that it closed. No goal, summary, paths, claims, crew or briefs. |
| The fleet brief (`/brief`, `fleet.brief`) | Not in it. | A line that reads "Private session", with no goal. |
| Every route under the session: files, blobs, compare, privacy, export | 404. | 404. |
| The project's work list (`/work`) | Its files are not listed. | The same. |
| Search, and saved searches | Not found: no session, message, file or agent of it. | The same. |
| Usage (`/api/usage`) | No row; the workspace's totals stay whole. | A row with its tokens and "Private session" for a title. |
| The glance, the approvals queue, votes from a widget | Not counted; a vote is refused as unknown. | The same. |
| Notifications and push | None about it, also for a person who joined before it went private. | None. |
| Skills | Nothing is drafted from a private session, and its skill routes answer 404. | The same. |
| The desk (docs/25) | Never a source, never in a status answer or a digest. | Counted in a status answer ("1 private one"), nothing more. The desk never raises a thing in it to a lead. |
| Groups | Its agent is not offered to add, cannot be added, and a mention of it is not relayed. | The same. |
| Other agents in the project | Not told of it: not in their welcome brief, not in `fleet.status`. | - |
| The e-mail digest, the Slack and GitHub adapters | Spend only, as "a private session"; no thread, no comment. | The same. |

What its agent writes to team memory is kept as its owner's private memory: only the owner, and
the owner's own sessions, read it.

**What stays visible.** Claims still hold: a write to a path a private session holds is refused,
and the refusal names its owner and its id. A contention between a private session and an open
one is shown to the people of the open one and to the lead, with the resource and no detail. A
session's id is in those; an id is `s-` and a timestamp unless its maker typed one, so a person
who wants nothing to show should not type a telling id.

**Open again, and what private does not undo.** Opening a private session is its owner's
choice, and the board shows it again at once. Making an open session private closes it from
that moment: the people reading it are dropped, the board is sent again without it, and their
notifications of it are removed. It does not unsend what they already read, and the share sheet
says so. A person off the list who follows its link is told the session is unknown, the same
answer as for an id nobody ever used.

**Tenancy.** The list adds to the workspace boundary and never crosses it: a person outside the
workspace is answered 404 by the privacy route like any other, and cannot put an id on a list.

## What phase 0 does not do

- **Authentication.** Dev mode is a shared token and client-asserted identity; Team edition
  verifies OIDC ID tokens, takes a provider's back-channel logout and introspection, and is
  provisioned over SCIM (see "Identity" above). Still to come: SAML through the provider's
  OIDC facade, per-participant signatures on events, a device-flow sign-in for the CLI.
- **Tool sandboxing.** `shell.run` is allow-listed and runs in a scratch copy with a timeout,
  but in the server's process and user. Phase 1: per-session container.
- **Secrets.** One is handled: the model key a workspace connects, sealed as described
  above. Tool credentials are not. Phase 1: credentials never enter the model context;
  tools resolve them server-side per participant, so a follow-up by Bo cannot run under
  Ana's tokens (the Cursor Team Followups problem).
- **Encryption at rest and transport.** Apart from the sealed model keys, Henosis encrypts
  nothing itself: local disk and plain websockets, or whatever the database and the host in
  front of the server provide.

## Regulatory fit

- **EU AI Act, Articles 12 and 14.** Article 12 asks for logging built into the system;
  Article 14 asks for natural persons who can monitor, interpret and override. Henosis's log
  records, per effectful action, who requested it, who approved it, under which policy, and
  what happened: the per-action evidence oversight guidance asks for.
- **NIST AI RMF agentic profile.** Every agent action tied to an identified, accountable
  principal; autonomy tiers map to the risk classes and approval policy.
- **SOC 2.** Immutable logs, named ownership and evidence trails are the controls auditors
  ask about; the hash chain and report are the evidence.

## Threat notes specific to multiplayer

- A low-rank participant cannot override a higher one (shadowing), and a peer cannot
  silently override a peer within an epoch (contention). Social engineering must happen in
  the open, in the log.
- A merge cannot smuggle a steer past the target branch: carried steers on contested scopes
  re-enter arbitration as contentions.
- A disconnected driver does not stall the team: owners can reassign the driver token;
  the brief lets the newcomer act with full context.

See `09_threat_model.md` for the attack-oriented treatment.

## Desktop update signing

The desktop shell accepts only updates signed by the minisign key whose public half is in
`apps/desktop/src-tauri/tauri.conf.json`; the private key and the Apple and Azure signing
material live on the GitHub `release` environment behind required reviewers, and the shell
never relaunches without the person's click. Key generation, rotation and the compromise
response are in `16_desktop_release.md`.
