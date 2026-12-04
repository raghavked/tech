# Henosis against the Multiplayer AI rubric

The Multiplayer AI Manifesto (multiplayer-ai.com) comes with a rubric of 18 criteria and
published evaluations of five platforms. This page scores Henosis against the same rubric,
criterion by criterion, with where each claim can be checked in this repository.

**Read this first.**

- **We scored ourselves.** The rubric's authors evaluate by hands-on use following a
  script, on video. Nobody outside this project has done that for Henosis. Treat every mark
  below as a claim to check, not a result.
- **The rubric's authors make one of the products they compare** (Superconductor, by
  Volition, Inc.), and they say so. Their criteria and weights are their opinion of what
  matters.
- **Most of what is marked here was verified with automated tests on a scripted model**,
  not by a team using it for weeks with real provider keys. The provider adapters, the
  provider's code sandbox, the guard, the connectors and directory sync are tested against
  stand-ins this repository runs itself.
- **The rubric does not measure whether a product holds up at size.** We ran Henosis as a
  12-person company, a 250-person company and a Fortune 10 pilot before this page was
  written, and all three runs said "cannot adopt today". What they found and what has been
  fixed since is in "What the rubric does not ask" at the end.

## How the rubric counts

Fully meets is one point, partially meets is half, does not meet is none. A kind of team
rates each criterion not important (left out), somewhat important (counts once) or necessary
(counts double), and the score is the share of the best possible under those ratings.

## The 18 criteria

| # | Criterion | Mark | Why, and where to check |
| --- | --- | --- | --- |
| 1 | A non-technical team can set it up without engineers | Fully (1) | On the hosted product a person makes an account, names a workspace, pastes a model key and invites people by link, all in the browser (`apps/web/test/accounts.spec.ts`, `workspaces.spec.ts`). Self-run needs someone who can run Docker (`docs/28_private_cloud.md`) |
| 2 | Agents live next to software work, with a view of the work | Fully (1) | The work panel beside the conversation shows the files a session wrote, their diffs version to version, and a static preview of a page the agent built (`docs/23_work_panel.md`, `apps/web/test/work.spec.ts`). The preview is static files, not a running server process. A pull request is a session through the GitHub adapter on a self-run server |
| 3 | Agents live next to document work, with a view of the work | Partly (0.5) | Documents a session writes are read, steered passage by passage and edited beside the chat. A document an agent read through a connector (a Google Drive or Notion connector's answer) opens read-only beside the chat for the people who have that connector, with its source link and a passage to ask about (`docs/23_work_panel.md`). That is a copy of what the connector returned, not Google's or Notion's own editor, which is what the rubric names |
| 4 | Agents act in the team's tools, run code, and use a browser | Partly (0.5) | Tools: yes, through connectors (remote MCP servers, `docs/24_connectors.md`). Code: a self-run server gives agents a shell; the hosted product removes it, because the process would run beside every workspace's data, and an admin can instead let agents run code in the model provider's own sandbox. That works with Anthropic only and is tested against a stand-in, never against the provider (`docs/21_network_and_guard.md`). Browser: agents fetch and read web pages through the firewall; they do not drive a browser |
| 5 | The same session is reachable from the team's surfaces and devices | Partly (0.5) | Web on desktop and phone, a desktop shell (`docs/16_desktop_release.md`), and Slack and GitHub adapters on a self-run server. The hosted product has no Slack or GitHub connection, there is no Notion surface, and the mobile shell in `apps/mobile` is not in any app store |
| 6 | Sessions are open to the team by default and can be made private | Fully (1) | Every session is open to its workspace; a private one is private before it exists and is no session at all to anyone off its list (`docs/25_desk_and_followups.md`, `packages/server/src/privacy.ts`) |
| 7 | Agents remember across the whole team | Fully (1) | Organisation memory: what sessions learned is kept for the workspace, searched by every agent, with where each entry came from (`docs/14_organisation_memory.md`) |
| 8 | Skills are captured from what worked and shared | Fully (1) | A correction that ended well is drafted as a skill from the session; a lead keeps it, or the workspace sets drafts to be kept without asking; the next session follows it (`docs/22_skills.md`, `apps/web/test/skills.spec.ts`) |
| 9 | You can benchmark agents on your own workflows | Fully (1) | Finished sessions are proposed as benchmarks without anyone setting them up; each is kept unless a lead dismisses it; kept ones are run across models and the score is kept over time (`docs/27_benchmarks.md`). A score is a similarity to what the team approved, not a proof of correctness |
| 10 | One agent answers, asks a named person, and follows up unprompted | Fully (1) | The workspace's desk agent answers from memory and past sessions, asks a named person when it lacks something and waits for them, and raises threads that went stale (`docs/25_desk_and_followups.md`) |
| 11 | Agents can run in your own private cloud | Fully (1) | A standard option: two images and a compose file with Postgres, built and run end to end (`docs/28_private_cloud.md`). You build the images from source; none are published. One server serves at a time; a standby takes over in seconds, and nothing shares load |
| 12 | Several models from different providers work on the same task | Fully (1) | A council seats agents on different providers at one table for one question (`docs/19_council.md`), and a workspace connects several providers at once |
| 13 | In a shared conversation the agent uses only connectors everyone present can use | Fully (1) | Checked per person at each call: a personal connector is used only when every person in the conversation shares it (`docs/24_connectors.md`, `packages/server/src/connectors.ts`) |
| 14 | Agents are firewalled, with intelligent filtering of risky actions | Fully (1) | An allow list of hosts per workspace, empty until an admin fills it, and a model-based guard that holds an outbound write for a person once the session has read private or untrusted content, with its reason (`docs/21_network_and_guard.md`, `apps/web/test/network.spec.ts`) |
| 15 | An audit trail of which agents ran, who asked, what they touched and changed | Fully (1) | Every session is an append-only, hash-chained log; the audit view and export list who started what, which data and hosts were reached and which files changed, and what admins did (roles, keys, policy, exports, holds). The trail is not cut at any length (`docs/26_governance.md`) |
| 16 | Spend is visible per person and can be capped | Fully (1) | Tokens by person, session and provider, with an estimated cost at list price; limits per person, team, project and workspace that stop a turn with a sentence saying why (`docs/26_governance.md`). A limit is typed in tokens or in dollars; the dollars are held against the estimate at list price, not against the provider's bill |
| 17 | You own and can export what the team creates | Fully (1) | A workspace export carries sessions, memory, skills and benchmarks; retention is set by the workspace's admin (`docs/26_governance.md`) |
| 18 | Several harness and model providers, and your own tokens | Partly (0.5) | Several model providers (Anthropic, OpenAI, Google, any OpenAI-compatible endpoint) on the workspace's own keys, never ours. One harness: Henosis's own runner. The rubric's top level asks for several harnesses, so by its strictest reading this is half |

**Total: 16 of 18** by our own marking.

By kind of team, with the rubric's own ratings:

| Kind of team | Score | Share of best possible |
| --- | --- | --- |
| Software development team | 17 of 20 | 85% |
| Sales, marketing or ops team | 16 of 19 | 84% |
| Small business | 17.5 of 20 | 88% |
| Large enterprise | 22 of 25 | 88% |

For comparison, the rubric's authors published these totals for the platforms they evaluated
by hand: Superconductor 12.5, QM 11, Viktor 10.5, Dust 9.5, Claude Tag 7.5. Those are
hands-on evaluations of products in use. Ours is a self-assessment of a pre-release product,
and the two kinds of number should not be read side by side as if they were the same thing.

## Where a stricter marker would take points off

- **2** if "a running app preview" must be a live process and not static files: half.
- **8 and 9** if "automatically" means with no person confirming: skills can be set to keep
  themselves; a benchmark is made and kept by itself, but nothing runs one until a lead
  starts it. Half for 9.
- **11** if "standard option" means published images and a supported upgrade path: half.
- **15** if "what data they accessed" must include every row a connector returned: the trail
  names the connector, the call, how many items came back and their names where the answer
  names them (a count only for a personal connector); not the rows or the text.
- **16** if a limit in money must follow the provider's bill and not an estimate at list
  price: half.

With all of those taken, the total is 13.5.

## What the rubric does not ask, and we had to fix

Three customer-profile runs in December (a 12-person business on the hosted product, a
250-person company on its own server with Postgres, a Fortune 10 pilot at size) each ended
"cannot adopt today". None of what stopped them is a rubric criterion.

Found and fixed since:

- History made everything slow. Three reducers copied their whole state for every event,
  so a restart took 13 minutes at fourteen months of a small company's use. It now takes
  under 13 seconds on the same data.
- A first page opened every project and every session. It now opens none.
- On Postgres, concurrent writes of documents could be lost, an acknowledged event could be
  lost in a crash, and a database interruption ended the process. All three are fixed, with
  tests that reproduce each.
- File contents, inboxes, saved searches and usage figures lived on the hosted instance's
  temporary disk. They are in the database now.
- On a one-organisation server with company sign-in, reads were answered without signing
  in. Every route and socket now requires it.
- A blocked agent spent about 350 times the tokens it needed. It now waits.
- Finished sessions held their files for ever. They let go when they come to rest.
- The web app asked for every project's sessions every eight seconds and drew everything it
  got. At 200 projects and 10,000 sessions one idle tab made 1,576 requests a minute and the
  home page took 10.6 seconds; it now makes 20 and takes 0.2. Settings was 58 screens tall;
  it folds, filters and pages.
- A workspace had admins and members and nothing between. Teams have members and leads now.
- Limits a company meets (teams, projects, invitations, connectors) were fixed and low. They
  are settings with higher defaults.
- One admin and no recovery. A second admin is asked for, and an operator can grant one.

Still true, and a reason not to adopt for some:

- **One server process serves a database at a time.** A second one can now run as a standby
  and takes over when the first is gone: in the length of the lease plus the time it takes
  to read the database, 6 to 16 seconds as measured, with nothing a browser was shown lost
  and a running agent turn carried on (`docs/28_private_cloud.md`, "Standby"). It is active
  and standby, measured on one machine. There is still no way to spread load across servers,
  and the standby reads the whole database when it takes over.
- **No keys held in the customer's key-management service, no regional stores.** The secret
  that seals model keys can come from a secrets manager at start and be changed without
  downtime, but the server holds the data key in memory and calls no KMS per request
  (`docs/07_security_and_compliance.md`, "The sealing key").
- **Directory sync (SCIM 2.0) is tested against stand-ins only.** It exists, with the
  request shapes Okta and Microsoft Entra ID document, and nobody has run it against the
  live services yet. A pushed person is listed before their first sign-in only on a
  one-organisation server whose directory names people by the sign-in subject; elsewhere
  they are in from their first sign-in.
- **Reaching a person when the app is closed is built and not yet proven in the field.**
  Web push goes to the devices a person turns on, and the hosted server has its key pair
  set. It was tested against a stand-in push service; nobody has yet watched a notice arrive
  from the hosted server in Chrome, Firefox, Safari or Edge. Mail for the same things needs a
  mailer, which the hosted server does not have, and there is no native phone push
  (`docs/30_notifications.md`).
- **Lists and registries are measured to a size, not beyond it.** Each workspace has its
  own documents for its teams, people and invitations, so one workspace's change writes a
  few kilobytes and not everyone's rows (`docs/17_performance.md`). The lists that were sent
  whole (the people directory, a workspace's members, the usage report, the manager's page)
  are pages, and the audit rows are derived as they are needed. Measured at 200 workspaces
  and 20,000 people for the registry, and at 1,000 people, 200 projects and 10,000 sessions
  for the lists.
- **A sign-in the provider ended is noticed only where the provider says so.** The server
  takes a back-channel logout and, with a client secret, asks the provider's introspection
  endpoint; a provider that offers neither is believed until the token expires. Without
  directory sync, a person removed from the directory stays listed for seven days after
  their last sign-in, not for ever (`docs/07_security_and_compliance.md`, "Revocation").
- **Smaller things left.** The spend answer still lists every project that spent this
  month. A sign-in that ends by expiry or a provider logout does not end that device's
  notices; signing out does. Code in the provider's sandbox works with one provider. The
  numbering of document writes that lets a second server read only what changed was tested
  on an in-memory Postgres, not a real one under load.
- **The hosted product runs on a demo-grade function and a shared database.** It is fine for
  a small team trying it and is not the shape to run a company on; the self-run shape is.
