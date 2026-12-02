/**
 * Cross-session contention detection from session states: two open sessions touching the
 * same path without a claim, or a merge that left conflicts on a path another session holds.
 * A caller that knows which sessions are still live passes `live`: a session at rest contends
 * with nobody.
 */
import type { SessionState } from "@henosis/kernel";
import { pathCovered } from "./claims.js";
import type { FleetContentionKind } from "./events.js";
import { activeClaims, type ProjectState } from "./state.js";

export interface DetectedContention {
  kind: FleetContentionKind;
  sessionIds: string[];
  resource: string;
  detail: string;
}

/**
 * Where a session stands, in one word, for everything that counts sessions:
 *
 * - `working`: its agent has a turn open.
 * - `waiting`: it waits on a person: an approval, a plan to rate, a handoff offered, a pause,
 *   a contended goal, or a turn that ended blocked or in an error.
 * - `rested`: nothing is happening and nothing waits: it finished, was cancelled, or was never
 *   given anything to do.
 *
 * A session is live while it is working or waiting. Only a live session holds claims, takes
 * part in a contention, or is counted as an agent at work.
 */
export type SessionPhase = "working" | "waiting" | "rested";

export function phaseOf(s: SessionState): SessionPhase {
  if (Object.values(s.approvals).some((a) => a.status === "pending")) return "waiting";
  if (s.status === "blocked" || s.status === "paused") return "waiting";
  if (s.status === "cancelled") return "rested";
  if (s.currentTurn) return "working";
  if (Object.values(s.plans).some((p) => p.status === "proposed" && !p.supersededBy))
    return "waiting";
  if (Object.values(s.handoffs).some((h) => h.status === "pending")) return "waiting";
  const last = s.turns[s.turns.length - 1];
  if (last && (last.reason === "blocked" || last.reason === "error")) return "waiting";
  return "rested";
}

/** The paths a session wrote lately. A write that was refused is not a write. */
export function activePathsOf(s: SessionState): string[] {
  const paths = new Set<string>();
  const recent = [...s.turns.slice(-3), ...(s.currentTurn ? [s.currentTurn] : [])];
  for (const t of recent) {
    const refused = new Set(t.toolResults.filter((r) => !r.ok).map((r) => r.callId));
    for (const c of t.toolCalls)
      if (typeof c.args.path === "string" && c.name.startsWith("workspace.") && !refused.has(c.id))
        paths.add(c.args.path);
  }
  return [...paths].sort();
}

export function detectFleetContentions(
  project: ProjectState,
  sessions: Record<string, SessionState>,
  live: (sessionId: string) => boolean = () => true,
): DetectedContention[] {
  const out: DetectedContention[] = [];
  const ids = Object.keys(sessions)
    .filter((id) => project.sessions[id]?.open)
    .filter((id) => live(id))
    .sort();
  const claims = activeClaims(project);
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = ids[i] as string;
      const b = ids[j] as string;
      const pa = activePathsOf(sessions[a] as SessionState);
      const pb = new Set(activePathsOf(sessions[b] as SessionState));
      for (const p of pa) {
        if (!pb.has(p)) continue;
        const claimed = claims.some(
          (c) => pathCovered(p, c.resource) && (c.sessionId === a || c.sessionId === b),
        );
        if (!claimed)
          out.push({
            kind: "path-overlap",
            sessionIds: [a, b],
            resource: `path:${p}`,
            detail: `both sessions wrote ${p} without a claim`,
          });
      }
    }
  }
  for (const id of ids) {
    const st = sessions[id] as SessionState;
    for (const path of st.openConflicts) {
      const holder = claims.find((c) => c.sessionId !== id && pathCovered(path, c.resource));
      if (holder)
        out.push({
          kind: "merge-conflict",
          sessionIds: [id, holder.sessionId],
          resource: `path:${path}`,
          detail: `merge left conflict markers in ${path}, held by ${holder.ownerId}'s session`,
        });
    }
  }
  return out;
}
