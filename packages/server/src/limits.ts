/**
 * How much one server lets a workspace and a person hold. Every limit is a server option
 * (`ServerOptions.limits`) with an environment variable, so whoever runs the server sets them
 * for the company it serves; the defaults suit a company of a few hundred people.
 *
 * A limit is a guard against a script, never a plan: the sentence a person reads when they
 * meet one says the number and what to do next.
 */
import { COUNCIL_MEMBERS_CEILING } from "@henosis/chat";

export interface ServerLimits {
  /** Teams one workspace holds (`HENOSIS_MAX_TEAMS`). */
  teams: number;
  /** Projects one workspace holds (`HENOSIS_MAX_PROJECTS`). */
  projects: number;
  /** Invitations one workspace keeps open at once (`HENOSIS_MAX_INVITES`). */
  invites: number;
  /** Workspaces one person may make (`HENOSIS_MAX_WORKSPACES_PER_PERSON`). */
  workspacesPerPerson: number;
  /** Connectors a workspace holds for everyone (`HENOSIS_MAX_CONNECTORS`). */
  connectors: number;
  /** Connectors one person holds of their own in a workspace (`HENOSIS_MAX_PERSONAL_CONNECTORS`). */
  personalConnectors: number;
  /** Member models one council convenes (`HENOSIS_MAX_COUNCIL_MEMBERS`, at most 24). */
  councilMembers: number;
}

/**
 * The defaults. Teams, projects and invitations were 50, 200 and 100 while every project was
 * opened for a first page and every document was read whole on a refresh; neither is so any
 * more (docs/17_performance.md), so they stand at what a company of a few hundred needs with
 * room to spare. Connectors were 40 for the whole workspace, people's own included.
 */
export const DEFAULT_LIMITS: ServerLimits = {
  teams: 200,
  projects: 1000,
  invites: 500,
  workspacesPerPerson: 5,
  connectors: 100,
  personalConnectors: 5,
  councilMembers: 8,
};

const ENV: Record<keyof ServerLimits, string> = {
  teams: "HENOSIS_MAX_TEAMS",
  projects: "HENOSIS_MAX_PROJECTS",
  invites: "HENOSIS_MAX_INVITES",
  workspacesPerPerson: "HENOSIS_MAX_WORKSPACES_PER_PERSON",
  connectors: "HENOSIS_MAX_CONNECTORS",
  personalConnectors: "HENOSIS_MAX_PERSONAL_CONNECTORS",
  councilMembers: "HENOSIS_MAX_COUNCIL_MEMBERS",
};

const CEILING: Partial<Record<keyof ServerLimits, number>> = {
  councilMembers: COUNCIL_MEMBERS_CEILING,
};

/** The limits with what a caller set over the defaults; a value that is not a whole number of 1 or more is refused. */
export function resolveLimits(given: Partial<ServerLimits> | undefined): ServerLimits {
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(ENV) as (keyof ServerLimits)[]) {
    const v = given?.[key];
    if (v === undefined) continue;
    const top = CEILING[key];
    if (!Number.isInteger(v) || v < 1 || (top !== undefined && v > top))
      throw new Error(
        `${ENV[key]}=${v} is not a limit; use a whole number of 1 or more${top ? `, at most ${top}` : ""}`,
      );
    out[key] = v;
  }
  return out;
}

/** Read the limits the environment sets; a variable that is absent or empty keeps the default. */
export function limitsFromEnv(env: Record<string, string | undefined>): Partial<ServerLimits> {
  const out: Partial<ServerLimits> = {};
  for (const key of Object.keys(ENV) as (keyof ServerLimits)[]) {
    const raw = env[ENV[key]]?.trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n))
      throw new Error(`${ENV[key]}=${raw} is not a limit; use a whole number of 1 or more`);
    out[key] = n;
  }
  // Checked here too, so a bad value stops the server at start with its variable named.
  resolveLimits(out);
  return out;
}
