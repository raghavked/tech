/**
 * Notifications for the web, mobile and desktop shells: a per-user inbox fed by session and
 * project events (approval needed, handoff offered, fleet contention, session done, a mention
 * in a group chat). The shells poll the inbox; what reaches a person whose app is closed (a
 * web push, a mail) is sent by reach.ts, which watches the inbox through `NoticeWatcher` and
 * sends only the notices that wait on that person (docs/30_notifications.md).
 *
 * One notification is one sentence said at three distances (toast, OS banner, inbox row), so
 * every item carries the same grammar: `who · verb · what` (the title), a `body` that says
 * where and then what it means for you, a `tag` so a repeat replaces instead of stacking, a
 * `route` (the client's hash path) beside the `link` (the henosis:// deep link every shell
 * understands), and an `age` in seconds at the time it was listed.
 */
import { createHash } from "node:crypto";
import type { ProjectEvent } from "@henosis/fleet";
import { isRatingsRule, lifetimeText, ruleFor } from "@henosis/kernel";
import type { SessionEvent, SessionPolicy, ToolCall } from "@henosis/protocol";
import { PLAN_WAITING_SUMMARY } from "@henosis/runner";
import { FileStore, type LiveStore } from "./store/index.js";

export type NotificationKind =
  | "approval"
  | "handoff"
  | "contention"
  | "done"
  | "blocked"
  | "plan"
  | "mention"
  | "joined"
  | "search"
  /** A skill drafted from a session, raised to the project's leads (docs/22_skills.md). */
  | "skill"
  /** A benchmark made from recurring work, raised to the leads (docs/27_benchmarks.md). */
  | "benchmark"
  /** The desk (docs/25_desk_and_followups.md): a question for a person, its answer, a reminder. */
  | "question"
  | "answer"
  | "followup";

export interface Notification {
  id: string;
  userId: string;
  kind: NotificationKind;
  /** The named thing the sentence starts with: "Bo's agent", "Cy", "Invoice PDF". */
  who: string;
  /** "wants to", "offers you", "mentioned you in", "joins", "finished". */
  verb: string;
  /** The rest of the sentence; `code` is the part of it set in mono (a command, a path). */
  what: string;
  code?: string;
  /** `who verb what`, for shells that print one line (the tray, an OS banner). */
  title: string;
  /** Where, then what it means for you: "Invoice PDF · You can approve, Ana". */
  body: string;
  /** Deep link understood by every shell: henosis://p/<project>/s/<session>, or henosis://c/<org>/<group> for a mention. */
  link: string;
  /** The web client's hash route for the same place: "#/p/<project>/s/<session>". */
  route: string;
  /** A repeat with the same tag replaces the earlier item instead of stacking beside it. */
  tag: string;
  /** What the shell acts on inline: the approvalId, handoffId, contentionId, planId or messageId behind this item. */
  ref?: string;
  /** An approval under a release gate: the shell asks for a 1..5 rating with the approve. */
  ratings?: boolean;
  /**
   * The needs-you figure for this person when the item was sent (approvals they can still
   * vote on plus handoffs offered to them): the app badge and the lock screen show it, so the
   * tab, the manager's sentence and the push agree. Absent when the server has no glance.
   */
  needsYou?: number;
  /**
   * The thing waits on this person in a way the kind alone does not say (a spend limit that
   * stopped their own session, an invitation to a private session), so it may reach them
   * when the app is closed (reachRules.ts `waitsOn`).
   */
  waits?: boolean;
  at: number;
  /** Seconds since `at`, filled in when the inbox is listed. */
  age?: number;
  read: boolean;
}

/** What a caller gives `notify`: the grammar; everything derivable has a default. */
export type NotificationInput = Pick<Notification, "kind" | "who" | "verb" | "what" | "link"> &
  Partial<
    Pick<Notification, "code" | "body" | "route" | "tag" | "ref" | "ratings" | "title" | "waits">
  >;

/**
 * Who is told as the inbox changes (reach.ts): a notice was filed or replaced, or the thing
 * behind one no longer waits on that person (decided elsewhere, read, or taken away with the
 * place it came from). Both are called on the event path and must not wait on anything.
 */
export interface NoticeWatcher {
  filed(n: Notification): void;
  gone(userId: string, n: Notification): void;
}

/** The one line: who · verb · what, with the mono part inside the sentence. */
export function sentenceOf(n: Pick<Notification, "who" | "verb" | "what">): string {
  return [n.who, n.verb, n.what].filter((s) => s.trim()).join(" ");
}

/** The web client's hash route for a henosis:// link. */
export function routeOfLink(link: string): string {
  const c = link.match(/^henosis:\/\/c\/([^/?#]+)\/([^/?#]+)/);
  if (c) return `#/c/${c[1]}/${c[2]}`;
  const m = link.match(/^henosis:\/\/p\/([^/?#]+)(?:\/s\/([^/?#]+))?/);
  if (m) return m[2] ? `#/p/${m[1]}/s/${m[2]}` : `#/p/${m[1]}`;
  if (link.startsWith("henosis://inbox")) return "#/inbox";
  return "#/";
}

/** A tool call in the product's words: the verb phrase and the part of it set in mono. */
export function describeCall(call: ToolCall): { what: string; code: string } {
  const a = call.args as Record<string, unknown>;
  const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  const list = (k: string) => (Array.isArray(a[k]) ? (a[k] as unknown[]).map(String) : []);
  switch (call.name) {
    case "workspace.read":
      return { what: `read ${str("path")}`, code: str("path") };
    case "workspace.write":
      return { what: `write ${str("path")}`, code: str("path") };
    case "workspace.delete":
      return { what: `delete ${str("path")}`, code: str("path") };
    case "workspace.list":
      return { what: "list the workspace", code: "" };
    case "shell.run": {
      const cmd = [str("command"), ...list("args")].join(" ").trim();
      return { what: `run ${cmd}`, code: cmd };
    }
    case "deploy":
      return { what: `deploy to ${str("env")}`, code: str("env") };
    case "memory.remember":
      return { what: `remember ${str("key")}`, code: str("key") };
    case "memory.recall":
      return { what: "recall team memory", code: "" };
    case "fleet.claim":
      return { what: "claim a resource", code: "" };
    case "fleet.release":
      return { what: "release a claim", code: "" };
    case "web.fetch":
    case "browser.read":
      return { what: `read ${webTarget(str("url"))}`, code: webTarget(str("url")) };
    case "web.send":
      return { what: `send data to ${webTarget(str("url"))}`, code: webTarget(str("url")) };
    default:
      return { what: `call ${call.name}`, code: call.name };
  }
}

/** A web address as a notice names it: the host, and the path when it is short. */
function webTarget(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.length > 1 && u.pathname.length <= 40 ? `${u.host}${u.pathname}` : u.host;
  } catch {
    return url.slice(0, 60);
  }
}

export interface SessionMeta {
  title?: string;
  ownerId?: string | null;
  projectName?: string;
  /** The title of another session of the project, for a notice that names it. */
  titleOf?: (sessionId: string) => string | null;
  /** With `agent.turn.ended`: an approval asked for in that turn was denied by the team. */
  denied?: boolean;
}

/** One sentence with exactly one full stop at its end. */
function sentence(text: string): string {
  const t = text.replace(/\s+/g, " ").trim().slice(0, 160).trim();
  return `${t.replace(/[.\s]+$/, "")}.`;
}

/**
 * What a finished turn finished, from its summary: the `DONE` marker and a leading "Done:" off,
 * so the notice reads "Ana's agent finished plan, module, tests complete."
 */
export function finishedWhat(summary: string): string {
  const said = summary
    .replace(/^DONE\b:?\s*/, "")
    .replace(/^done\b[:,.]?\s*/i, "")
    .trim();
  return sentence(said || "what it was asked");
}

/** A blocked turn's summary that is the agent's own sentence, not the runner's `yielded: …` marker. */
function isStopSentence(summary: string): boolean {
  return (
    summary.trim().length > 0 && summary !== PLAN_WAITING_SUMMARY && !/^yielded\b/i.test(summary)
  );
}

/** How many items a person's inbox keeps; past that the oldest make room. */
export const INBOX_KEEP = 200;

/** Every inbox document's name starts with this. */
export const INBOX_DOC_PREFIX = "inbox-";

/**
 * The store document one person's inbox is kept in. A document's name is a file name and a
 * row key, and a person's id may be an email or longer than either allows, so the name is a
 * hash of the id and the id itself is inside the document.
 */
export function inboxDocOf(userId: string): string {
  return `${INBOX_DOC_PREFIX}${createHash("sha256").update(userId).digest("hex").slice(0, 40)}`;
}

export class Notifier {
  private readonly inbox = new Map<string, Notification[]>();
  private readonly store: LiveStore;
  private counter = 0;
  /** People whose inbox changed since it was last written. */
  private readonly unsaved = new Set<string>();
  private saveTimer: NodeJS.Timeout | null = null;
  /** The needs-you figure for a person, set by the server from its glance; rides in every payload. */
  badge: ((userId: string) => number) | null = null;
  /** Told of every change to a person's inbox (a notice filed, read, settled or taken out). */
  onChange: ((userId: string) => void) | null = null;

  /**
   * Each person's inbox is a document of its own (`inboxDocOf`), read here: what waited for
   * someone before a restart, or before the machine was replaced, still waits after.
   * `watcher` is told of every notice filed and of every one that stops waiting (reach.ts).
   */
  constructor(
    rootOrStore: string | LiveStore,
    public watcher: NoticeWatcher | null = null,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.store = typeof rootOrStore === "string" ? new FileStore(rootOrStore) : rootOrStore;
    try {
      for (const name of this.store.listDocs()) {
        if (!name.startsWith(INBOX_DOC_PREFIX)) continue;
        const kept = this.store.readDoc(name) as {
          userId?: unknown;
          items?: unknown;
        } | null;
        if (typeof kept?.userId !== "string" || !Array.isArray(kept.items)) continue;
        this.inbox.set(kept.userId, (kept.items as Notification[]).slice(-INBOX_KEEP));
      }
    } catch {
      /* start empty */
    }
  }

  /** An inbox changed: it is written a moment later, so a burst of notices is one write each. */
  private changed(userId: string): void {
    try {
      this.onChange?.(userId);
    } catch (err) {
      this.log(`inbox of ${userId} not told: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.unsaved.add(userId);
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 20);
    this.saveTimer.unref();
  }

  /** Write every inbox that changed since the last write. */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    for (const userId of this.unsaved) {
      try {
        this.store.writeDoc(inboxDocOf(userId), { userId, items: this.inbox.get(userId) ?? [] });
      } catch (err) {
        this.log(
          `inbox of ${userId} not kept: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.unsaved.clear();
  }

  /** Tell the watcher; what it throws is logged and never reaches the event that caused it. */
  private tell(what: "filed" | "gone", userId: string, n: Notification): void {
    if (!this.watcher) return;
    try {
      if (what === "filed") this.watcher.filed(n);
      else this.watcher.gone(userId, n);
    } catch (err) {
      this.log(
        `notice of ${n.tag} not passed on: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Take out of a person's inbox every item `gone` names (they left the place it came from). */
  drop(userId: string, gone: (n: Notification) => boolean): void {
    const box = this.inbox.get(userId);
    if (!box) return;
    const left = box.filter((n) => !gone(n));
    if (left.length === box.length) return;
    this.inbox.set(userId, left);
    this.changed(userId);
    for (const n of box) if (!n.read && gone(n)) this.tell("gone", userId, n);
  }

  /** Whether the thing behind a tag still waits unread in a person's inbox. */
  waiting(userId: string, tag: string): boolean {
    return (this.inbox.get(userId) ?? []).some((n) => n.tag === tag && !n.read);
  }

  /** The inbox, each item with its age in seconds at this moment. */
  list(userId: string, unreadOnly = false, now = Date.now()): Notification[] {
    return (this.inbox.get(userId) ?? [])
      .filter((n) => !unreadOnly || !n.read)
      .map((n) => ({ ...n, age: Math.max(0, Math.round((now - n.at) / 1000)) }));
  }

  markRead(userId: string, ids: string[]): void {
    for (const n of this.inbox.get(userId) ?? []) {
      if (!ids.includes(n.id) || n.read) continue;
      n.read = true;
      this.changed(userId);
      this.tell("gone", userId, n);
    }
  }

  /**
   * A decision anywhere settles the item everywhere: the approval was granted or denied, the
   * baton taken or declined, the plan decided. The rows go read in every inbox, so the toast,
   * the banner and the badge agree with the session.
   */
  settle(tags: string[]): void {
    if (tags.length === 0) return;
    for (const [userId, box] of this.inbox)
      for (const n of box) {
        if (!tags.includes(n.tag) || n.read) continue;
        n.read = true;
        this.changed(userId);
        this.tell("gone", userId, n);
      }
  }

  /**
   * File one notification. A repeat (same user, same tag) replaces the earlier item in place,
   * keeping its id so a shell that shows it updates rather than stacks; it becomes unread again.
   */
  notify(userId: string, input: NotificationInput): Notification {
    const box = this.inbox.get(userId) ?? [];
    const tag = input.tag ?? `${input.kind}:${input.ref ?? input.link}`;
    const earlier = box.find((n) => n.tag === tag);
    if (!earlier) this.counter += 1;
    const full: Notification = {
      id: earlier?.id ?? `n${Date.now()}_${this.counter}`,
      userId,
      kind: input.kind,
      who: input.who,
      verb: input.verb,
      what: input.what,
      ...(input.code ? { code: input.code } : {}),
      title: input.title ?? sentenceOf(input),
      body: input.body ?? "",
      link: input.link,
      route: input.route ?? routeOfLink(input.link),
      tag,
      ...(input.ref ? { ref: input.ref } : {}),
      ...(input.ratings ? { ratings: true } : {}),
      ...(input.waits ? { waits: true } : {}),
      at: Date.now(),
      read: false,
    };
    if (this.badge) {
      try {
        full.needsYou = this.badge(userId);
      } catch (err) {
        this.log(`badge for ${userId} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (earlier) box[box.indexOf(earlier)] = full;
    else box.push(full);
    if (box.length > INBOX_KEEP) box.splice(0, box.length - INBOX_KEEP);
    this.inbox.set(userId, box);
    this.changed(userId);
    this.tell("filed", userId, full);
    return full;
  }

  /** Route a session event to the humans who should act on it. */
  onSessionEvent(
    projectId: string,
    sessionId: string,
    e: SessionEvent,
    participants: { id: string; name: string; role: string; isDriver: boolean; kind: string }[],
    policy?: SessionPolicy,
    meta: SessionMeta = {},
  ): void {
    const link = `henosis://p/${projectId}/s/${sessionId}`;
    const humans = participants.filter((p) => p.kind === "human");
    const nameOf = (id: string) => humans.find((p) => p.id === id)?.name ?? id;
    const actorName = nameOf(e.actor);
    const where = meta.title || sessionId;
    // The agent is named after its owner ("Ana's agent"); a session without one keeps the actor's name.
    const owner = meta.ownerId ? humans.find((p) => p.id === meta.ownerId) : undefined;
    const agentActor = participants.find((p) => p.kind === "agent");
    const agentName = owner ? `${owner.name}'s agent` : (agentActor?.name ?? "The agent");
    const deciders = humans.filter((p) => p.role === "owner" || p.isDriver);
    switch (e.kind) {
      case "approval.requested": {
        const eligible = humans.filter((p) => p.role !== "observer");
        const rule = policy ? ruleFor(policy.approvals, e.payload.call.risk) : null;
        const ratings = rule ? isRatingsRule(rule) : false;
        const call = describeCall(e.payload.call);
        for (const p of eligible)
          this.notify(p.id, {
            kind: "approval",
            who: agentName,
            verb: "wants to",
            what: `${call.what}.`,
            ...(call.code ? { code: call.code } : {}),
            // A call the guard held says why before anything else.
            body: e.payload.guard
              ? `${where} · ${e.payload.guard.reason}`
              : ratings
                ? `${where} · a release gate: rate it, then approve`
                : `${where} · You can approve, ${p.name}`,
            link,
            tag: `approval:${e.payload.approvalId}`,
            ref: e.payload.approvalId,
            ...(ratings ? { ratings: true } : {}),
          });
        break;
      }
      case "plan.proposed": {
        const n = e.payload.steps.length;
        for (const p of humans.filter((p) => p.role !== "observer"))
          this.notify(p.id, {
            kind: "plan",
            who: agentName,
            verb: "proposes",
            what: `a plan of ${n} step${n === 1 ? "" : "s"}.`,
            body: `${where} · about ${e.payload.estTokens.toLocaleString("en-US")} tokens · rate it 1 to 5`,
            link,
            tag: `plan:${e.payload.planId}`,
            ref: e.payload.planId,
          });
        break;
      }
      // Nobody answered in time (docs/26_governance.md, "A lifetime for what waits"). The
      // people it still waited on are told once, as news: the item that waited goes read in
      // every inbox, and nothing here waits on anyone (`waitsOn` is false for it).
      case "approval.expired":
      case "plan.expired": {
        const plan = e.kind === "plan.expired";
        const tag = plan ? `plan:${e.payload.planId}` : `approval:${e.payload.approvalId}`;
        const waited = humans.filter((p) => this.waiting(p.id, tag));
        this.settle([tag]);
        for (const p of waited)
          this.notify(p.id, {
            kind: "done",
            who: plan ? `${agentName}'s plan` : `${agentName}'s request`,
            verb: "expired",
            what: `after ${lifetimeText(e.payload.hours)} with no answer.`,
            body: `${where} · ${plan ? "it was not approved" : "nothing was approved"}; asking again starts a new one`,
            link,
            tag: `expired:${tag}`,
          });
        break;
      }
      case "handoff.requested":
        this.notify(e.payload.to, {
          kind: "handoff",
          who: actorName,
          verb: "offers you",
          what: "the baton.",
          body: `${where} · you drive once you accept`,
          link,
          tag: `handoff:${e.payload.handoffId}`,
          ref: e.payload.handoffId,
        });
        break;
      case "participant.joined":
        if (e.payload.actor.kind === "human")
          for (const p of humans.filter((p) => p.id !== e.payload.actor.id))
            this.notify(p.id, {
              kind: "joined",
              who: e.payload.actor.name,
              verb: "joins",
              what: "the circle.",
              body: `${where} · as ${e.payload.role}`,
              link,
              tag: `joined:${sessionId}:${e.payload.actor.id}`,
            });
        break;
      case "fleet.contention.mirrored":
        if (!e.payload.resolved)
          for (const p of deciders)
            this.notify(p.id, {
              kind: "contention",
              who: where,
              verb: "collides on",
              what: `${e.payload.resource}.`,
              code: e.payload.resource,
              body: `${e.payload.kind} with another session · one of you picks`,
              link,
              tag: `contention:${e.payload.contentionId}`,
              ref: e.payload.contentionId,
            });
        break;
      case "workspace.blocked":
        for (const p of deciders)
          this.notify(p.id, {
            kind: "blocked",
            who: where,
            verb: "is blocked on",
            what: `${e.payload.path}.`,
            code: e.payload.path,
            // The session that holds it by its title, never by its id.
            body: `held by ${meta.titleOf?.(e.payload.holderSessionId) || "another session"} · retry once it is free`,
            link,
            tag: `blocked:${sessionId}:${e.payload.path}`,
          });
        break;
      case "agent.turn.ended": {
        const summary = e.payload.summary;
        if (e.payload.reason === "done" && summary.startsWith("DONE") && meta.denied) {
          // The turn ran to its end, but on the team's denial: it stopped, it did not finish.
          for (const p of deciders)
            this.notify(p.id, {
              kind: "blocked",
              who: agentName,
              verb: "stopped:",
              what: finishedWhat(summary),
              body: `${where} · the team denied a step`,
              link,
              tag: `stopped:${sessionId}:${e.payload.turn}`,
            });
        } else if (e.payload.reason === "done" && summary.startsWith("DONE")) {
          for (const p of deciders)
            this.notify(p.id, {
              kind: "done",
              who: agentName,
              verb: "finished",
              what: finishedWhat(summary),
              body: `${where} · nothing waits on you`,
              link,
              tag: `done:${sessionId}:${e.payload.turn}`,
            });
        } else if (e.payload.reason === "blocked" && isStopSentence(summary)) {
          // The agent stopped on a refusal (a denied run, a refused write): not done, and a
          // person decides what happens next.
          for (const p of deciders)
            this.notify(p.id, {
              kind: "blocked",
              who: agentName,
              verb: "stopped:",
              // What stopped it; "until the team decides" is what the body goes on to say.
              what: sentence(summary.split(/(?<=[.!?])\s+/)[0] ?? summary),
              body: `${where} · it waits for your word`,
              link,
              tag: `stopped:${sessionId}:${e.payload.turn}`,
            });
        }
        break;
      }
      default:
        break;
    }
  }

  onProjectEvent(projectId: string, e: ProjectEvent, leads: string[], projectName?: string): void {
    // A contention that was resolved, by a lead or because nothing was left to decide, no
    // longer waits for anyone: its notice goes read.
    if (e.kind === "fleet.contention.resolved")
      this.settle([`contention:${e.payload.contentionId}`]);
    if (e.kind !== "fleet.contention.opened") return;
    for (const lead of leads)
      this.notify(lead, {
        kind: "contention",
        who: projectName ?? projectId,
        verb: "has two sessions on",
        what: `${e.payload.resource}.`,
        code: e.payload.resource,
        body: `${e.payload.kind} · ${e.payload.detail.slice(0, 140)}`,
        link: `henosis://p/${projectId}`,
        tag: `contention:${e.payload.contentionId}`,
        ref: e.payload.contentionId,
      });
  }
}
