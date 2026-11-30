/**
 * Member models over HTTP (docs/19_council.md): the agent a person brings to a council and
 * the org's shared team agents.
 *
 *   GET  /api/agents?user=U         the person's own agent with its defaults, whether they
 *                                   manage (so their persona defaults to the chair's), the
 *                                   shared agents, the orgs whose shared agents they may edit,
 *                                   which providers run here (and, per workspace of theirs,
 *                                   which it connected) and the tools a profile may name
 *   PUT  /api/agents?user=U         { agent: AgentProfileInput }: Settings → My agent
 *   GET  /api/agents/:org           { orgId, agents, canEdit }: the shared agents
 *   PUT  /api/agents/:org?user=U    { agents: SharedAgentInput[] }: Settings → Team agents,
 *                                   by a lead or manager of a team in the org or an org admin
 *
 * Writes need the shared token in dev mode (as the team look does) and a person: a known one
 * for the shared agents; for "my agent" anyone identity names, so phase-0 stores work too.
 */
import type { IncomingMessage } from "node:http";
import {
  AgentProfileInput,
  type AgentProvider,
  CHAIR_PERSONA,
  isManager,
  SharedAgentInput,
  type User,
} from "@henosis/fleet";
import type { ToolRegistry } from "@henosis/runner";
import type { Auth } from "./auth.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import { agentProviderOf, type ModelFactory, modelNameOf } from "./models.js";
import type { OrgRegistry } from "./orgs.js";

export const AGENTS_PATH = /^\/api\/agents(?:\/([^/]+))?$/;

export interface AgentsApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  tools: ToolRegistry;
  models: ModelFactory;
  /** A display name for a person users.json does not know (learned from sessions and chats). */
  nameOf: (userId: string) => string | null;
}

type Json = (code: number, body: unknown) => boolean;

/** A workspace keeps a few shared agents, not any number. */
const SharedAgentsInput = SharedAgentInput.array().max(50);

/** A profile as the API answers it: the stored fields plus the model id it runs on. */
export function agentRow<T extends { provider: AgentProvider; model: string }>(p: T) {
  return { ...p, modelName: modelNameOf(p) };
}

function issues(what: string, err: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return err.issues
    .map((i) => `${[what, ...i.path.map(String)].join(".")}: ${i.message}`)
    .join("; ");
}

/** A body that could not be read (too large, not JSON, not an object) is answered, never thrown. */
function withBody(
  req: IncomingMessage,
  json: Json,
  work: (body: Record<string, unknown>) => unknown,
): true {
  void readJson(req)
    .then(work)
    .catch((err: unknown) =>
      json(err instanceof RequestError ? err.status : 500, {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  return true;
}

/** Handle the agents routes; false when the URL is not one of them. */
export function handleAgentsApi(
  req: IncomingMessage,
  url: URL,
  ctx: AgentsApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(AGENTS_PATH);
  if (!m) return false;
  const userId = url.searchParams.get("user");
  const orgId = m[1] ? decodeURIComponent(m[1]) : null;
  const write = req.method === "PUT";
  if (write && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  if (write && !userId) return json(403, { error: "sign in as a person to change an agent" });

  if (orgId === null) {
    const user: User | null = ctx.orgs.user(userId);
    const mine = () => {
      if (!userId) return null;
      const p = ctx.orgs.personalAgent(userId, ctx.nameOf(userId) ?? user?.name ?? null);
      // In a workspace that brought its own keys the profile runs on what the workspace
      // resolves it to: its provider's default model when the profile names none.
      const home = ctx.orgs.orgsFor(userId).find((o) => ctx.models.keyed(o.id));
      return home
        ? { ...agentRow(p), modelName: ctx.models.runsOn(home.id, p).model }
        : agentRow(p);
    };
    const describe = () => ({
      mine: mine(),
      manager: user ? isManager(user) : false,
      chairPersona: CHAIR_PERSONA,
      // On a server of workspaces: the shared agents of the person's own workspaces.
      shared: (ctx.orgs.strict
        ? ctx.orgs.orgsFor(userId).flatMap((o) => ctx.orgs.sharedAgents(o.id))
        : ctx.orgs.sharedAgents()
      ).map(agentRow),
      leads: ctx.orgs.agentLeadsFor(userId),
      providers: {
        scripted: true,
        // Claude runs here on the server's own key, or on the key of a workspace the person is in.
        claude:
          ctx.models.claudeAvailable() ||
          ctx.orgs.orgsFor(userId).some((o) => ctx.models.claudeAvailable(o.id)),
        // Every other provider runs only on the key of a workspace the person is in.
        ...Object.fromEntries(
          (["openai", "google", "custom"] as const).map((p) => [
            p,
            ctx.orgs.orgsFor(userId).some((o) => ctx.models.usable(o.id).includes(p)),
          ]),
        ),
      },
      // The person's workspaces that brought keys: which providers a profile may name there,
      // with each one's name and default model, and which is the workspace's default.
      workspaces: ctx.orgs
        .orgsFor(userId)
        .filter((o) => ctx.models.keyed(o.id))
        .map((o) => ({
          orgId: o.id,
          name: o.name,
          default: ctx.models.runsOn(o.id, null, true).provider,
          providers: ctx.models.usable(o.id).map((k) => ({
            provider: agentProviderOf(k),
            key: k,
            label: ctx.models.endpoint(o.id, k).label,
            model: ctx.models.runsOn(o.id, { id: "", provider: agentProviderOf(k), model: "" })
              .model,
          })),
        })),
      // The workspaces of the person that run on their own key: there every agent runs on the
      // workspace's model, whatever its profile says of the stand-in.
      keyed: ctx.orgs
        .orgsFor(userId)
        .filter((o) => ctx.models.keyed(o.id))
        .map((o) => ({ orgId: o.id, model: ctx.models.sessionModelName(o.id) })),
      tools: ctx.tools.specs().map((t) => ({ name: t.name, risk: t.risk })),
    });
    if (!write) return json(200, describe());
    return withBody(req, json, (parsed) => {
      const raw = parsed.agent;
      if (raw === undefined || raw === null || typeof raw !== "object")
        return json(400, { error: "agent: an object is required" });
      const input = AgentProfileInput.safeParse(raw);
      if (!input.success) return json(400, { error: issues("agent", input.error) });
      try {
        ctx.orgs.setPersonalAgent(userId as string, input.data, ctx.nameOf(userId as string));
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return json(200, describe());
    });
  }

  if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId))
    return json(404, { error: `unknown organisation ${orgId}` });
  const canEdit = ctx.orgs.canManageAgents(userId, orgId);
  const describe = () => ({
    orgId,
    agents: ctx.orgs.sharedAgents(orgId).map(agentRow),
    canEdit,
  });
  if (!write) return json(200, describe());
  if (!canEdit)
    return json(403, {
      error: "only a lead or manager in the organisation can change its team agents",
    });
  return withBody(req, json, (parsed) => {
    const raw = parsed.agents;
    if (!Array.isArray(raw)) return json(400, { error: "agents: a list is required" });
    const input = SharedAgentsInput.safeParse(raw);
    if (!input.success) return json(400, { error: issues("agents", input.error) });
    try {
      ctx.orgs.setSharedAgents(input.data, orgId);
    } catch (err) {
      return json(400, { error: err instanceof Error ? err.message : String(err) });
    }
    return json(200, describe());
  });
}
