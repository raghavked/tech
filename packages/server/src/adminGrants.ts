/**
 * The way back for a workspace whose only admin is gone: whoever runs the server makes a
 * person its admin with `henosis workspace admin <workspace> <email or user id>`.
 *
 * The command writes one document of its own (`admin-grants`) beside a running server, as
 * `henosis account reset` does, and never the people or the workspaces themselves: only the
 * serving process writes those. The server takes the grant in within a few seconds (or when
 * it next starts), makes the person an admin, writes the audit row and tells the workspace's
 * admins and the person. A grant it cannot apply (the workspace or the person is gone) is
 * dropped with a log line.
 */
import type { Governance } from "./governance.js";
import type { NotificationInput } from "./notify.js";
import { type OrgRegistry, WorkspaceError } from "./orgs.js";
import type { LiveStore } from "./store/index.js";

export const ADMIN_GRANTS_DOC = "admin-grants";
/** A grant nobody applied in this long is forgotten: it was meant for now. */
export const ADMIN_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

interface Grant {
  orgId: string;
  /** The person's user id. */
  userId: string;
  at: number;
}

function grantsOf(store: LiveStore): Grant[] {
  const doc = store.readDoc(ADMIN_GRANTS_DOC);
  const raw =
    doc && typeof doc === "object" && Array.isArray((doc as { grants?: unknown }).grants)
      ? ((doc as { grants: unknown[] }).grants as Partial<Grant>[])
      : [];
  return raw.flatMap((g) =>
    g && typeof g.orgId === "string" && typeof g.userId === "string" && typeof g.at === "number"
      ? [{ orgId: g.orgId, userId: g.userId, at: g.at }]
      : [],
  );
}

/**
 * The command's half: find the workspace and the person as the store has them now and leave
 * the grant for the server. Throws a `WorkspaceError` whose message says what is wrong.
 */
export function queueAdminGrant(
  store: LiveStore,
  orgs: OrgRegistry,
  workspace: string,
  who: string,
  now: number = Date.now(),
): { orgId: string; orgName: string; userId: string; name: string; already: boolean } {
  const org = orgs.orgs.orgs.find((o) => o.id === workspace);
  if (!org)
    throw new WorkspaceError(
      "not_found",
      `There is no workspace with the id ${workspace}. Its id is in Settings, Workspace, beside each project, and in the orgs document.`,
    );
  const asked = who.trim();
  const all = new Map(
    [...orgs.resolved.values(), ...orgs.users.values()].map((u) => [u.id, u] as const),
  );
  const byEmail = [...all.values()].filter(
    (u) => u.email !== undefined && u.email.toLowerCase() === asked.toLowerCase(),
  );
  if (!all.has(asked) && byEmail.length > 1)
    throw new WorkspaceError(
      "conflict",
      `${byEmail.length} people have the address ${asked}. Name the person by their user id.`,
    );
  const person = all.get(asked) ?? byEmail[0];
  if (!person)
    throw new WorkspaceError(
      "not_found",
      `Nobody here has the id or the address ${asked}. The person signs in once first.`,
    );
  const already = orgs.isOrgAdmin(person.id, org.id);
  if (!already) {
    const kept = grantsOf(store).filter(
      (g) => now - g.at < ADMIN_GRANT_TTL_MS && !(g.orgId === org.id && g.userId === person.id),
    );
    store.writeDoc(ADMIN_GRANTS_DOC, {
      grants: [...kept, { orgId: org.id, userId: person.id, at: now }],
    });
  }
  return { orgId: org.id, orgName: org.name, userId: person.id, name: person.name, already };
}

export interface ApplyGrantsDeps {
  store: LiveStore;
  orgs: OrgRegistry;
  governance: Governance;
  notify: (userId: string, input: NotificationInput) => void;
  /** Called after a person became an admin, so what they may do follows at once. */
  onRole?: ((orgId: string, userId: string) => void) | undefined;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

/** The server's half: apply every grant waiting and empty the document. Returns how many it applied. */
export function applyAdminGrants(deps: ApplyGrantsDeps): number {
  let grants: Grant[];
  try {
    grants = grantsOf(deps.store);
  } catch {
    return 0;
  }
  if (grants.length === 0) return 0;
  const now = (deps.now ?? Date.now)();
  let applied = 0;
  for (const g of grants) {
    if (now - g.at >= ADMIN_GRANT_TTL_MS) continue;
    try {
      const before = deps.orgs.members(g.orgId).filter((m) => m.role === "admin");
      const made = deps.orgs.grantAdmin(g.orgId, g.userId);
      if (made.was === "admin") continue;
      applied += 1;
      deps.governance.recordAdmin(
        g.orgId,
        null,
        "admin granted",
        `${made.name} made an admin by whoever runs the server (henosis workspace admin)`,
        { agent: "Operator" },
      );
      deps.onRole?.(g.orgId, made.id);
      const told = new Set([made.id, ...before.map((m) => m.id)]);
      for (const userId of told)
        deps.notify(userId, {
          kind: "mention",
          who: "Whoever runs the server",
          verb: "made",
          what: `${userId === made.id ? "you" : made.name} an admin of the workspace.`,
          body: `${made.name} was made an admin of the workspace from the server's command line. The audit trail has the row.`,
          link: "henosis://inbox",
          route: `#/settings?workspace=${encodeURIComponent(g.orgId)}`,
          tag: `admin-grant:${g.orgId}:${made.id}:${g.at}`,
        });
      deps.log?.(`workspaces: ${made.id} made an admin of ${g.orgId} by the operator`);
    } catch (err) {
      deps.log?.(
        `workspaces: admin grant for ${g.userId} in ${g.orgId} not applied: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    deps.store.writeDoc(ADMIN_GRANTS_DOC, { grants: [] });
  } catch (err) {
    deps.log?.(
      `workspaces: grants not cleared: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return applied;
}
