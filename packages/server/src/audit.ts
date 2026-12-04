/**
 * The audit trail's rows (docs/26_governance.md): one per agent run, derived from the logs.
 *
 * Governance is answering four questions about any session a year later: which agent ran, who
 * asked it to, what data it touched, and what it changed. A row answers them for one run:
 *
 * - a turn of a session's agent, from the session's own hash-chained log;
 * - a council member's answer, from the organisation's chat log;
 * - a desk answer, a skill draft, a guard screen, a workspace export, a deleted session, a
 *   setting changed, an admin's act (a role, an invitation, a key, a hold): runs and acts that
 *   have no log of their own and are recorded as they happen (governance.ts).
 *
 * A row holds names and counts, never content: which files, which hosts, which connectors,
 * how many lines; not what a file says, not what a tool returned, not what the model wrote.
 * `proof` is where in the log the run is: the branch, the first and last event of the turn by
 * seq and by id (the id is the event's hash), so a row can be checked against the chain.
 *
 * Everything here is pure: the functions fold events they are given.
 */
import type { ChatEvent, ChatState } from "@henosis/chat";
import { diffOps, linesOf, type Session, workHistory } from "@henosis/kernel";
import { addUsage, type ToolCall, type Usage, usageTotal, ZERO_USAGE } from "@henosis/protocol";
import { PROVIDER_CODE_TOOL, providerName } from "@henosis/runner";
import { PRIVATE_TITLE } from "./privacy.js";
import { providerOfCall } from "./usageApi.js";

export type AuditKind =
  | "turn"
  | "council"
  | "desk"
  | "skill-draft"
  | "guard"
  | "export"
  | "delete"
  | "policy"
  | "admin";
export const AUDIT_KINDS: readonly AuditKind[] = [
  "turn",
  "council",
  "desk",
  "skill-draft",
  "guard",
  "export",
  "delete",
  "policy",
  "admin",
];

/** What a run did, as the "kind of action" filter names it. */
export type AuditAction =
  | "read"
  | "write"
  | "command"
  | "web"
  | "send"
  | "connector"
  | "memory"
  | "skill"
  | "plan"
  | "approval";
export const AUDIT_ACTIONS: readonly AuditAction[] = [
  "read",
  "write",
  "command",
  "web",
  "send",
  "connector",
  "memory",
  "skill",
  "plan",
  "approval",
];

export interface AuditPerson {
  id: string;
  name: string;
}

export interface AuditFileChange {
  path: string;
  /** Lines added and removed; null when the two versions could not be read or compared. */
  added: number | null;
  removed: number | null;
  deleted: boolean;
}

export interface AuditSend {
  tool: string;
  /** Where it went: a host, a connector's name, a person. */
  destination: string;
}

/**
 * What one call of a connector gave back, by name and never by content: the count, and the
 * identifiers the answer carried (addresses without their query, titles, ids), as the log's
 * result holds them (`returned` on `agent.tool.completed`).
 */
export interface AuditReturned {
  connector: string;
  tool: string;
  count: number;
  ids: string[];
}

/** How many calls of one run are listed with what they returned; the count of reads says the rest. */
export const MAX_RETURNED_CALLS = 20;

export interface AuditApproval {
  /** The call that waited, by tool name. */
  call: string;
  decision: "approved" | "denied" | "pending";
  by: (AuditPerson & { vote: "approve" | "deny" })[];
}

export interface AuditProof {
  branch: string;
  firstSeq: number;
  lastSeq: number;
  /** Event ids are the events' hashes: the chain proves the run. */
  firstId: string;
  lastId: string;
}

export interface AuditCounts {
  filesRead: number;
  memoryRead: number;
  hosts: number;
  connectorsRead: number;
  skillsRead: number;
  filesChanged: number;
  commands: number;
  sends: number;
  memoryWritten: number;
  planSteps: number;
}

export interface AuditRow {
  id: string;
  kind: AuditKind;
  /** Wall clock in ms; null for a run from before the server kept one. */
  at: number | null;
  orgId: string;
  projectId: string | null;
  sessionId: string | null;
  /** The session's title, or what the row is of ("Council in Design"). */
  title: string | null;
  branch: string | null;
  turn: number | null;
  agent: string;
  provider: string;
  model: string;
  askedBy: AuditPerson[];
  /** Whose spend the tokens count as: a session's owner, a member model's owner, the asker. */
  spender: string | null;
  /** How the run ended: a turn's reason, or a short word for the others. */
  outcome: string;
  touched: {
    files: string[];
    hosts: string[];
    connectors: string[];
    skills: string[];
  };
  changed: {
    files: AuditFileChange[];
    commands: string[];
    sends: AuditSend[];
    memory: string[];
    planSteps: string[];
  };
  /**
   * What each connector call of the run returned, by name: absent when no call returned
   * anything that could be named, and for a reader the row's content is withheld from.
   */
  returned?: AuditReturned[];
  /** Hosts the workspace firewall refused. */
  refused: string[];
  approvals: AuditApproval[];
  /** Every tool the run called, by name, with how many times. */
  tools: Record<string, number>;
  counts: AuditCounts;
  usage: Usage;
  tokens: number;
  proof: AuditProof | null;
  actions: AuditAction[];
  /** Hosts and connectors the run reached or sent to. */
  destinations: string[];
  /** Content-bearing fields were emptied for this reader (a private session). */
  withheld: boolean;
  /** The session was deleted; the row stays with its content fields emptied. */
  deleted: {
    at: number;
    /** The admin who deleted it, by id and by name; null for the retention sweep. */
    by: string | null;
    byName?: string | null;
    reason: "retention" | "admin";
  } | null;
  /** One plain sentence for a row that is an act (an export, a delete); empty otherwise. */
  note: string;
}

export const EMPTY_COUNTS: AuditCounts = {
  filesRead: 0,
  memoryRead: 0,
  hosts: 0,
  connectorsRead: 0,
  skillsRead: 0,
  filesChanged: 0,
  commands: 0,
  sends: 0,
  memoryWritten: 0,
  planSteps: 0,
};

/** A row with nothing in it yet; the caller fills what it knows. */
export function blankRow(
  seed: Pick<AuditRow, "id" | "kind" | "orgId"> & Partial<AuditRow>,
): AuditRow {
  return {
    at: null,
    projectId: null,
    sessionId: null,
    title: null,
    branch: null,
    turn: null,
    agent: "",
    provider: "",
    model: "",
    askedBy: [],
    spender: null,
    outcome: "",
    touched: { files: [], hosts: [], connectors: [], skills: [] },
    changed: { files: [], commands: [], sends: [], memory: [], planSteps: [] },
    refused: [],
    approvals: [],
    tools: {},
    counts: { ...EMPTY_COUNTS },
    usage: { ...ZERO_USAGE },
    tokens: 0,
    proof: null,
    actions: [],
    destinations: [],
    withheld: false,
    deleted: null,
    note: "",
    ...seed,
  };
}

/** Most names a row lists of one kind; the count says how many there were. */
const MAX_LISTED = 60;
/** Characters of a command kept. */
const MAX_COMMAND = 200;
/** A file larger than this is not diffed for its line counts. */
const MAX_DIFF_CHARS = 400_000;

const BUILT_IN = new Set([
  "workspace",
  "fleet",
  "memory",
  "shell",
  "plan",
  "web",
  "browser",
  "skill",
  "knowledge",
  "person",
  "deploy",
]);

function hostOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function push<T>(list: T[], item: T, same: (a: T, b: T) => boolean = (a, b) => a === b): void {
  if (list.length >= MAX_LISTED || list.some((x) => same(x, item))) return;
  list.push(item);
}

/** Lines added and removed between two versions of a file; nulls when they cannot be compared. */
export function lineCounts(
  before: string | null | undefined,
  after: string | null | undefined,
): { added: number | null; removed: number | null } {
  if (before === undefined || after === undefined) return { added: null, removed: null };
  if ((before?.length ?? 0) > MAX_DIFF_CHARS || (after?.length ?? 0) > MAX_DIFF_CHARS)
    return { added: null, removed: null };
  const a = linesOf(before);
  const b = linesOf(after);
  const ops = diffOps(a, b);
  if (!ops) return { added: null, removed: null };
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === "add") added++;
    else if (op.kind === "del") removed++;
  }
  return { added, removed };
}

export interface SessionRowContext {
  orgId: string;
  projectId: string;
  sessionId: string;
  /** Wall clock of a turn's start, by `<branch>#<turn>`; absent for turns from before it was kept. */
  stamps: Record<string, number>;
  nameOf: (userId: string) => string;
  /** A file's content by blob hash; undefined when it is not at hand. */
  blob?: ((hash: string) => string | undefined) | undefined;
}

interface Draft {
  row: AuditRow;
  usage: Usage;
  memoryRead: number;
  actions: Set<AuditAction>;
  destinations: Set<string>;
  calls: Map<string, ToolCall>;
  models: string[];
  providers: string[];
}

/** File a tool call under what it touched or changed. */
function classify(d: Draft, call: ToolCall): void {
  const { row } = d;
  const a = call.args;
  row.tools[call.name] = (row.tools[call.name] ?? 0) + 1;
  switch (call.name) {
    case "workspace.read":
      d.actions.add("read");
      if (str(a.path)) push(row.touched.files, str(a.path));
      row.counts.filesRead++;
      return;
    case "workspace.list":
      d.actions.add("read");
      return;
    case "workspace.write":
    case "workspace.delete":
      // The change itself is read from `workspace.changed`, which says what really happened.
      return;
    case "memory.recall":
    case "knowledge.search":
      d.actions.add("memory");
      d.memoryRead++;
      return;
    case "memory.remember": {
      d.actions.add("memory");
      const kind = str(a.kind) || "fact";
      push(row.changed.memory, str(a.key) ? `${kind}: ${str(a.key).slice(0, 120)}` : kind);
      row.counts.memoryWritten++;
      return;
    }
    case "skill.read":
      d.actions.add("skill");
      if (str(a.name)) push(row.touched.skills, str(a.name).slice(0, 120));
      row.counts.skillsRead++;
      return;
    case "web.fetch":
    case "browser.read": {
      d.actions.add("web");
      const host = hostOf(a.url);
      if (host) {
        push(row.touched.hosts, host);
        d.destinations.add(host);
      }
      return;
    }
    case "web.send": {
      d.actions.add("send");
      const host = hostOf(a.url) ?? "unknown host";
      push(row.changed.sends, { tool: call.name, destination: host }, sameSend);
      row.counts.sends++;
      d.destinations.add(host);
      return;
    }
    case "shell.run": {
      d.actions.add("command");
      const argv = Array.isArray(a.args) ? a.args.map(String).join(" ") : "";
      push(row.changed.commands, `${str(a.command)} ${argv}`.trim().slice(0, MAX_COMMAND));
      row.counts.commands++;
      return;
    }
    case "deploy":
      d.actions.add("command");
      push(row.changed.commands, `deploy ${str(a.env)}`.trim());
      row.counts.commands++;
      return;
    case PROVIDER_CODE_TOOL: {
      // Code the model provider ran in its own sandbox: a command, with where it ran.
      d.actions.add("command");
      const first = str(a.code).split("\n")[0] ?? "";
      push(
        row.changed.commands,
        `at ${providerName(str(a.provider) || undefined)}: ${first}`.slice(0, MAX_COMMAND),
      );
      row.counts.commands++;
      return;
    }
    case "person.ask": {
      d.actions.add("send");
      const to = str(a.to) || str(a.person) || "a person";
      push(row.changed.sends, { tool: call.name, destination: to.slice(0, 120) }, sameSend);
      row.counts.sends++;
      return;
    }
    case "plan.propose":
    case "plan.step":
      d.actions.add("plan");
      return;
    default:
  }
  // Anything else with a dot is a connector's tool (`<slug>.<tool>`): named when it answers.
  const slug = call.name.split(".")[0] ?? "";
  if (call.name.includes(".") && !BUILT_IN.has(slug)) {
    d.actions.add("connector");
    d.calls.set(call.id, call);
  }
}

const sameSend = (a: AuditSend, b: AuditSend) =>
  a.tool === b.tool && a.destination === b.destination;

/** Every agent turn of a session, on every branch, oldest first within a branch. */
export function sessionRows(session: Session, ctx: SessionRowContext): AuditRow[] {
  const out: AuditRow[] = [];
  const title = session.state().title || ctx.sessionId;
  for (const branch of session.branches()) {
    const events = session.log.eventsOf(branch);
    const own = new Set(session.log.ownEvents(branch).map((e) => e.id));
    const state = session.state(branch);
    const actors = new Map<string, { name: string; kind: string }>();
    const person = (id: string): AuditPerson => ({
      id,
      name: actors.get(id)?.name ?? ctx.nameOf(id),
    });
    const stepTitles = new Map<string, string>();
    const byTurn = new Map<number, Draft>();
    const byApproval = new Map<string, AuditApproval>();
    let pending: string[] = [];
    let lastAskers: string[] = state.ownerId ? [state.ownerId] : [];
    let cur: Draft | null = null;

    for (const e of events) {
      const mine = own.has(e.id);
      // A turn reaches from its first event to its last; one in progress, as far as the branch does.
      if (cur?.row.proof && mine) {
        cur.row.proof.lastSeq = e.seq;
        cur.row.proof.lastId = e.id;
      }
      switch (e.kind) {
        case "participant.joined":
          actors.set(e.payload.actor.id, e.payload.actor);
          break;
        case "directive.submitted":
          pending.push(e.actor);
          break;
        case "project.directive.applied":
          pending.push(e.payload.author);
          break;
        case "plan.proposed":
          for (const s of e.payload.steps) stepTitles.set(s.id, s.title);
          break;
        case "agent.turn.started": {
          const askers = pending.length ? [...new Set(pending)] : lastAskers;
          lastAskers = askers;
          pending = [];
          cur = null;
          if (!mine) break;
          const turn = e.payload.turn;
          cur = {
            row: blankRow({
              id: `turn:${ctx.sessionId}:${branch}:${turn}`,
              kind: "turn",
              at: ctx.stamps[`${branch}#${turn}`] ?? null,
              orgId: ctx.orgId,
              projectId: ctx.projectId,
              sessionId: ctx.sessionId,
              title,
              branch,
              turn,
              agent: actors.get(e.actor)?.name ?? "Agent",
              askedBy: askers.map(person),
              spender: state.ownerId ?? null,
              outcome: "running",
              proof: { branch, firstSeq: e.seq, lastSeq: e.seq, firstId: e.id, lastId: e.id },
            }),
            usage: { ...ZERO_USAGE },
            memoryRead: 0,
            actions: new Set(),
            destinations: new Set(),
            calls: new Map(),
            models: [],
            providers: [],
          };
          byTurn.set(turn, cur);
          out.push(cur.row);
          break;
        }
        case "agent.model.completed": {
          if (!cur || !mine) break;
          if (e.payload.usage) cur.usage = addUsage(cur.usage, e.payload.usage);
          const provider = providerOfCall(e.payload.provider, e.payload.model);
          if (!cur.providers.includes(provider)) cur.providers.push(provider);
          if (e.payload.model && !cur.models.includes(e.payload.model))
            cur.models.push(e.payload.model);
          // The personal connectors the call could read: named, as the log names them.
          for (const s of e.payload.sources ?? []) {
            push(cur.row.touched.connectors, s.label);
            cur.destinations.add(s.label);
            cur.actions.add("connector");
          }
          break;
        }
        case "agent.tool.requested":
          if (cur && mine) classify(cur, e.payload.call);
          break;
        case "agent.tool.completed": {
          if (!cur || !mine) break;
          const call = cur.calls.get(e.payload.result.callId);
          const label = e.payload.result.connector?.label ?? call?.name.split(".")[0];
          if (!call || !label) break;
          cur.destinations.add(label);
          // What came back, by name and count (never the content), bounded per run. A personal
          // connector's answer is its owner's own data: the row keeps how many, not their names.
          const back = e.payload.result.returned;
          const own = (e.payload.result.private?.length ?? 0) > 0;
          if (back && (cur.row.returned?.length ?? 0) < MAX_RETURNED_CALLS)
            cur.row.returned = [
              ...(cur.row.returned ?? []),
              {
                connector: label,
                tool: call.name,
                count: back.count,
                ids: own ? [] : back.ids.slice(0, 20),
              },
            ];
          if (call.risk === "read") {
            push(cur.row.touched.connectors, label);
            cur.row.counts.connectorsRead++;
          } else {
            push(cur.row.changed.sends, { tool: call.name, destination: label }, sameSend);
            cur.row.counts.sends++;
          }
          break;
        }
        case "egress.reached":
          if (cur && mine) {
            push(cur.row.touched.hosts, e.payload.host);
            cur.destinations.add(e.payload.host);
            cur.actions.add("web");
          }
          break;
        case "egress.refused":
          if (cur && mine) {
            // Asked for and refused: not touched, not sent; the row says it was refused.
            const host = e.payload.host;
            push(cur.row.refused, host);
            cur.destinations.add(host);
            cur.row.touched.hosts = cur.row.touched.hosts.filter((h) => h !== host);
            const sent = cur.row.changed.sends.length;
            cur.row.changed.sends = cur.row.changed.sends.filter((x) => x.destination !== host);
            cur.row.counts.sends -= sent - cur.row.changed.sends.length;
          }
          break;
        case "approval.requested": {
          if (!cur || !mine) break;
          const entry: AuditApproval = {
            call: e.payload.call.name,
            decision: "pending",
            by: [],
          };
          byApproval.set(e.payload.approvalId, entry);
          cur.row.approvals.push(entry);
          cur.actions.add("approval");
          break;
        }
        case "approval.voted": {
          const entry = byApproval.get(e.payload.approvalId);
          if (entry && !entry.by.some((v) => v.id === e.actor))
            entry.by.push({ ...person(e.actor), vote: e.payload.vote });
          break;
        }
        case "plan.step.completed":
          if (cur && mine) {
            push(cur.row.changed.planSteps, stepTitles.get(e.payload.stepId) ?? e.payload.stepId);
            cur.row.counts.planSteps++;
            cur.actions.add("plan");
          }
          break;
        case "agent.turn.ended":
          if (cur && mine) cur.row.outcome = e.payload.reason;
          cur = null;
          break;
        default:
      }
    }

    for (const [id, entry] of byApproval) {
      const status = state.approvals[id]?.status;
      entry.decision =
        status === "granted" ? "approved" : status === "denied" ? "denied" : "pending";
    }

    // What the agent wrote and deleted, from the changes the log records, with line counts.
    for (const c of workHistory(events)) {
      if (!own.has(c.eventId) || c.by.kind !== "agent" || c.via !== "write") continue;
      const d = byTurn.get(c.turn);
      if (!d) continue;
      const read = (hash: string | null) => (hash === null ? null : ctx.blob?.(hash));
      const counts = lineCounts(read(c.before), read(c.after));
      const earlier = d.row.changed.files.find((f) => f.path === c.path);
      if (earlier) {
        earlier.deleted = c.after === null;
        earlier.added = sum(earlier.added, counts.added);
        earlier.removed = sum(earlier.removed, counts.removed);
      } else {
        d.row.counts.filesChanged++;
        if (d.row.changed.files.length < MAX_LISTED)
          d.row.changed.files.push({ path: c.path, ...counts, deleted: c.after === null });
      }
      d.actions.add("write");
    }

    for (const d of byTurn.values()) {
      const { row } = d;
      row.usage = d.usage;
      row.tokens = usageTotal(d.usage);
      row.provider = d.providers.join(", ");
      row.model = d.models.join(", ");
      row.counts.memoryRead = d.memoryRead;
      row.counts.hosts = row.touched.hosts.length;
      row.actions = AUDIT_ACTIONS.filter((a) => d.actions.has(a));
      row.destinations = [...d.destinations].sort();
    }
  }
  return out;
}

const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

export interface CouncilRowContext {
  orgId: string;
  /** Wall clock of a `council.said`, by its seq in the chat log. */
  stamps: Record<string, number>;
  nameOf: (userId: string) => string;
  /** The project a group's council works in, when its scope names one. */
  projectOf: (groupId: string) => string | null;
}

/** One row per member's answer in a council: every `council.said` of the chat log. */
export function councilRows(
  events: readonly ChatEvent[],
  state: ChatState,
  ctx: CouncilRowContext,
): AuditRow[] {
  const out: AuditRow[] = [];
  for (const e of events) {
    if (e.kind !== "council.said") continue;
    const council = state.councils[e.payload.councilId];
    if (!council) continue;
    const group = state.groups[council.groupId];
    const provider = providerOfCall(e.payload.provider, e.payload.model);
    out.push(
      blankRow({
        id: `council:${ctx.orgId}:${e.seq}`,
        kind: "council",
        at: ctx.stamps[String(e.seq)] ?? null,
        orgId: ctx.orgId,
        projectId: ctx.projectOf(council.groupId),
        title: `Council in ${group?.name ?? council.groupId}`,
        agent: e.payload.member.name,
        provider,
        model: e.payload.model ?? "",
        // The person who convened it asked; a member's owner is whose model answered.
        askedBy: [{ id: council.by, name: ctx.nameOf(council.by) }],
        spender: e.payload.member.userId ?? council.by,
        outcome: `${e.payload.round} round`,
        usage: { ...ZERO_USAGE, ...e.payload.usage },
        tokens: usageTotal(e.payload.usage),
        proof: { branch: e.branch, firstSeq: e.seq, lastSeq: e.seq, firstId: e.id, lastId: e.id },
        note: `council ${council.id}`,
      }),
    );
  }
  return out;
}

/**
 * A row as a person outside a private session's list reads it: that a run happened, by whom,
 * on what model, its tokens, its destinations and its place in the log; nothing that names a
 * file, a command, a skill or a step.
 */
export function withholdRow(row: AuditRow): AuditRow {
  // The identifiers a connector returned can name what the session is about: they go too.
  const { returned: _returned, ...kept } = row;
  return {
    ...kept,
    title: row.sessionId ? PRIVATE_TITLE : row.title,
    touched: {
      files: [],
      hosts: row.touched.hosts,
      connectors: row.touched.connectors,
      skills: [],
    },
    changed: {
      files: [],
      commands: [],
      sends: row.changed.sends.map((s) => ({ tool: s.tool, destination: s.destination })),
      memory: [],
      planSteps: [],
    },
    approvals: row.approvals.map((x) => ({ ...x, call: "" })),
    tools: {},
    withheld: true,
  };
}

/** A row of a deleted session: the black box still says a run happened; what it names is gone. */
export function emptiedRow(row: AuditRow, deleted: NonNullable<AuditRow["deleted"]>): AuditRow {
  const { returned: _returned, ...kept } = row;
  return {
    ...kept,
    title: null,
    touched: { files: [], hosts: [], connectors: [], skills: [] },
    changed: { files: [], commands: [], sends: [], memory: [], planSteps: [] },
    refused: [],
    approvals: row.approvals.map((a) => ({ ...a, call: "" })),
    tools: {},
    destinations: [],
    deleted,
  };
}

// ---- queries --------------------------------------------------------------------------------

export interface AuditQuery {
  from?: number | undefined;
  to?: number | undefined;
  person?: string | undefined;
  /** A kind of run (`turn`, `council`, ...) or an agent's name. */
  agent?: string | undefined;
  project?: string | undefined;
  session?: string | undefined;
  action?: AuditAction | undefined;
  /** A host or a connector, matched anywhere in the name, whatever the case. */
  destination?: string | undefined;
  changed?: boolean | undefined;
}

/** Whether a run changed something: a file, a command, a send, memory, a plan step, or it is itself an act. */
export function changedSomething(r: AuditRow): boolean {
  const c = r.counts;
  return (
    r.kind === "export" ||
    r.kind === "delete" ||
    r.kind === "policy" ||
    r.kind === "admin" ||
    c.filesChanged + c.commands + c.sends + c.memoryWritten + c.planSteps > 0
  );
}

export function matches(r: AuditRow, q: AuditQuery): boolean {
  if (q.from !== undefined && (r.at === null || r.at < q.from)) return false;
  if (q.to !== undefined && (r.at === null || r.at > q.to)) return false;
  if (q.person && !r.askedBy.some((p) => p.id === q.person)) return false;
  if (q.agent && r.kind !== q.agent && r.agent.toLowerCase() !== q.agent.toLowerCase())
    return false;
  if (q.project && r.projectId !== q.project) return false;
  if (q.session && r.sessionId !== q.session) return false;
  if (q.action && !r.actions.includes(q.action)) return false;
  if (q.destination) {
    const want = q.destination.toLowerCase();
    if (!r.destinations.some((d) => d.toLowerCase().includes(want))) return false;
  }
  if (q.changed && !changedSomething(r)) return false;
  return true;
}

/** Newest first; runs without a time after those with one, in log order. */
/** The trail's order: the latest first, rows without a time last, then a stable tie-break. */
export function compareRows(a: AuditRow, b: AuditRow): number {
  if (a.at !== null && b.at !== null && a.at !== b.at) return b.at - a.at;
  if ((a.at === null) !== (b.at === null)) return a.at === null ? 1 : -1;
  if (a.sessionId === b.sessionId && a.branch === b.branch && a.proof && b.proof)
    return b.proof.firstSeq - a.proof.firstSeq;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export function sortRows(rows: AuditRow[]): AuditRow[] {
  return rows.sort(compareRows);
}

/**
 * The first `keep` rows of a stream in the trail's order, without holding the stream: a row
 * is kept only while it is among the first `keep` seen so far. `after` leaves out everything
 * up to and including that row (the next page of an export). Answers the rows and how many
 * rows the stream had past `after`.
 */
export function firstRows(
  rows: Iterable<AuditRow>,
  keep: number,
  after: AuditRow | null = null,
): { rows: AuditRow[]; total: number } {
  const best: AuditRow[] = [];
  let total = 0;
  const size = Math.max(0, Math.floor(keep));
  for (const row of rows) {
    if (after && compareRows(row, after) <= 0) continue;
    total += 1;
    if (size === 0) continue;
    const last = best[best.length - 1];
    if (best.length >= size && last && compareRows(row, last) >= 0) continue;
    // Where it goes among the kept: a binary search on the order.
    let lo = 0;
    let hi = best.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareRows(best[mid] as AuditRow, row) <= 0) lo = mid + 1;
      else hi = mid;
    }
    best.splice(lo, 0, row);
    if (best.length > size) best.pop();
  }
  return { rows: best, total };
}

function parseTime(raw: string | null): number | undefined {
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : at;
}

export function auditQueryOf(params: URLSearchParams): AuditQuery {
  const text = (k: string) => params.get(k)?.trim().slice(0, 200) || undefined;
  const action = text("action");
  // A day given as a date reaches to the end of that day.
  const rawTo = params.get("to")?.trim() ?? null;
  let to = parseTime(rawTo);
  if (to !== undefined && rawTo && /^\d{4}-\d{2}-\d{2}$/.test(rawTo)) to += 86_400_000 - 1;
  return {
    from: parseTime(params.get("from")?.trim() ?? null),
    to,
    person: text("person"),
    agent: text("agent"),
    project: text("project"),
    session: text("session"),
    action: AUDIT_ACTIONS.includes(action as AuditAction) ? (action as AuditAction) : undefined,
    destination: text("dest"),
    changed: params.get("changed") === "1" || params.get("changed") === "true",
  };
}

// ---- CSV ------------------------------------------------------------------------------------

export const AUDIT_CSV_COLUMNS = [
  "when",
  "kind",
  "agent",
  "provider",
  "model",
  "asked_by",
  "attributed_to",
  "project",
  "session",
  "title",
  "branch",
  "turn",
  "outcome",
  "files_read",
  "hosts",
  "connectors_read",
  "connector_returned",
  "skills_read",
  "memory_reads",
  "files_changed",
  "commands",
  "sends",
  "memory_written",
  "plan_steps",
  "refused_hosts",
  "approvals",
  "tokens",
  "tokens_in",
  "tokens_out",
  "first_seq",
  "last_seq",
  "first_event",
  "last_event",
  "withheld",
  "deleted",
  "note",
] as const;

/** One cell: quoted when it must be, and never a formula a spreadsheet would run. */
export function csvCell(v: string | number | null): string {
  if (v === null) return "";
  let s = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function auditCsvLine(r: AuditRow): string {
  const list = (xs: string[]) => xs.join("; ");
  const cells: (string | number | null)[] = [
    r.at === null ? "" : new Date(r.at).toISOString(),
    r.kind,
    r.agent,
    r.provider,
    r.model,
    list(r.askedBy.map((p) => `${p.name} (${p.id})`)),
    r.spender,
    r.projectId,
    r.sessionId,
    r.title,
    r.branch,
    r.turn,
    r.outcome,
    r.withheld || r.deleted ? r.counts.filesRead : list(r.touched.files),
    list(r.touched.hosts),
    list(r.touched.connectors),
    list(
      (r.returned ?? []).map(
        (x) => `${x.tool}: ${x.count}${x.ids.length ? ` (${x.ids.join(", ")})` : ""}`,
      ),
    ),
    r.withheld || r.deleted ? r.counts.skillsRead : list(r.touched.skills),
    r.counts.memoryRead,
    r.withheld || r.deleted
      ? r.counts.filesChanged
      : list(
          r.changed.files.map((f) =>
            f.deleted
              ? `${f.path} (deleted)`
              : f.added === null
                ? f.path
                : `${f.path} (+${f.added} -${f.removed ?? 0})`,
          ),
        ),
    r.withheld || r.deleted ? r.counts.commands : list(r.changed.commands),
    r.deleted ? r.counts.sends : list(r.changed.sends.map((s) => `${s.tool} to ${s.destination}`)),
    r.withheld || r.deleted ? r.counts.memoryWritten : list(r.changed.memory),
    r.withheld || r.deleted ? r.counts.planSteps : list(r.changed.planSteps),
    list(r.refused),
    list(
      r.approvals.map(
        (a) =>
          `${a.call || "call"} ${a.decision}${a.by.length ? ` by ${a.by.map((p) => p.name).join(", ")}` : ""}`,
      ),
    ),
    r.tokens,
    r.usage.input,
    r.usage.output,
    r.proof?.firstSeq ?? null,
    r.proof?.lastSeq ?? null,
    r.proof?.firstId ?? null,
    r.proof?.lastId ?? null,
    r.withheld ? "yes" : "",
    r.deleted
      ? `${r.deleted.reason === "retention" ? "deleted under retention" : "deleted by an admin"} on ${new Date(r.deleted.at).toISOString().slice(0, 10)}`
      : "",
    r.note,
  ];
  return cells.map(csvCell).join(",");
}

export function auditCsv(rows: readonly AuditRow[]): string {
  return `${[AUDIT_CSV_COLUMNS.join(","), ...rows.map(auditCsvLine)].join("\r\n")}\r\n`;
}
