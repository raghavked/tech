/**
 * settings-page, "My agent" and "Team agents" (docs/19_council.md, member models). A person
 * edits the profile of the agent they bring to a council: who runs it (the scripted stand-in
 * or Claude; in a workspace that brought its own keys, the workspace default or any provider
 * it connected, with a model from that provider's own list), its manner, the tools it may
 * call and a token budget per council.
 * A manager's manner defaults to the chair's. A lead edits the org's shared agents the same
 * way, with an id each. The server (PUT /api/agents, PUT /api/agents/:org) checks the role
 * again and writes users.json or agents.json.
 */
import { type ReactNode, useEffect, useState } from "react";
import {
  type AgentProfileInput,
  type AgentRow,
  type AgentsResponse,
  api,
  type Me,
  type SharedAgentInput,
  useFetch,
} from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import { toast } from "../ui.js";
import { useWorkspaces } from "../workspaces.js";
import { ListFilter, ListPager, useListPage } from "./ListTools.js";

type Provider = AgentRow["provider"];

interface Draft {
  /** A stable key for the list while the id is edited; never sent. */
  key: string;
  id: string;
  name: string;
  provider: Provider;
  model: string;
  persona: string;
  tools: string[];
  /** As typed; blank for no budget. */
  budget: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const BUDGET = /^[1-9][0-9]*$/;

let nextKey = 0;
const freshKey = () => `draft-${++nextKey}`;

/** Team agents drawn per page: each is a form of its own, so a page is short. */
const AGENT_PAGE = 5;

function draftOf(p: AgentRow): Draft {
  return {
    key: freshKey(),
    id: p.id,
    name: p.name,
    provider: p.provider,
    model: p.model,
    persona: p.persona,
    tools: [...p.tools],
    budget: p.budget === null ? "" : String(p.budget),
  };
}

/** What goes to the server for a person's own agent: every field, so a cleared one stays cleared. */
export function inputOf(d: Draft): AgentProfileInput {
  return {
    name: d.name.trim(),
    provider: d.provider,
    model: d.model.trim(),
    persona: d.persona,
    tools: d.tools,
    budget: d.budget.trim() === "" ? null : Number(d.budget.trim()),
  };
}

export function sharedOf(d: Draft): SharedAgentInput {
  return { id: d.id.trim(), ...inputOf(d) } as SharedAgentInput;
}

/** Why a draft cannot be saved, or null. */
export function problemOf(d: Draft, withId = false): string | null {
  if (withId && !ID.test(d.id.trim())) return copy.agents.badId;
  if (!d.name.trim()) return copy.agents.badName;
  if (d.budget.trim() !== "" && !BUDGET.test(d.budget.trim())) return copy.agents.badBudget;
  return null;
}

function Row({
  title,
  detail,
  children,
  wide = false,
}: {
  title: string;
  detail?: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className={`rowitem${wide ? " wide" : ""}`}>
      <span className="ellipsis">
        <span className="t">{title}</span>
        {detail && <span className="s">{detail}</span>}
      </span>
      {children}
    </div>
  );
}

type KeyedWorkspace = NonNullable<AgentsResponse["workspaces"]>[number];

/**
 * The provider and the model of a profile in a workspace that brought its own keys: the
 * workspace default or any provider it connected, and a model from that provider's own list
 * (typed where the provider lists none here).
 */
function KeyedFields({
  draft,
  set,
  workspace,
  userId,
  label,
}: {
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  workspace: KeyedWorkspace;
  userId: string;
  label: (s: string) => string;
}) {
  const c = copy.providers;
  const named = workspace.providers.find((p) => p.provider === draft.provider) ?? null;
  const standard = workspace.providers.find((p) => p.key === workspace.default) ?? null;
  // A provider the profile names that the workspace has not connected (any more).
  const gone = draft.provider !== "scripted" && !named;
  const runs = named ?? (gone ? null : standard);
  const models = useFetch(
    runs ? () => api.providerModels(userId, workspace.orgId, runs.key) : null,
    `${workspace.orgId}:${runs?.key ?? ""}`,
  );
  const list = models.data?.models ?? [];
  const options =
    draft.model && !list.some((m) => m.id === draft.model)
      ? [{ id: draft.model, name: draft.model }, ...list]
      : list;
  const goneLabel = draft.provider === "claude" ? c.label("anthropic") : c.label(draft.provider);
  return (
    <>
      <Row
        title={copy.agents.provider}
        detail={
          gone
            ? c.providerGone(goneLabel)
            : draft.provider === "scripted" && standard
              ? c.workspaceDefaultHint(standard.label, standard.model)
              : c.providerHint
        }
      >
        <select
          className="select sm pv-select"
          aria-label={label(copy.agents.provider)}
          value={draft.provider}
          // A model id belongs to its provider: another provider starts from its own default.
          onChange={(e) => set({ provider: e.target.value as Provider, model: "" })}
        >
          <option value="scripted">{c.workspaceDefault}</option>
          {workspace.providers.map((p) => (
            <option key={p.provider} value={p.provider}>
              {p.label}
            </option>
          ))}
          {gone && <option value={draft.provider}>{goneLabel}</option>}
        </select>
      </Row>
      {runs && (
        <Row title={copy.agents.model} detail={c.modelOwnHint}>
          {list.length > 0 ? (
            <select
              className="select sm pv-select"
              aria-label={label(copy.agents.model)}
              value={draft.model}
              onChange={(e) => set({ model: e.target.value })}
            >
              <option value="">{c.modelOwn(runs.label, runs.model)}</option>
              {options.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name === m.id ? m.id : `${m.name} (${m.id})`}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="input mono sm"
              aria-label={label(copy.agents.model)}
              placeholder={runs.model}
              value={draft.model}
              maxLength={120}
              onChange={(e) => set({ model: e.target.value })}
            />
          )}
        </Row>
      )}
    </>
  );
}

/** The fields of one profile; `withId` for a shared agent, `chair` when the person manages. */
function AgentFields({
  draft,
  set,
  info,
  userId,
  orgId,
  withId = false,
  chair = false,
  prefix,
}: {
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  info: AgentsResponse;
  userId: string;
  /** The workspace a shared agent belongs to; a person's own agent reads their first keyed one. */
  orgId?: string | undefined;
  withId?: boolean;
  chair?: boolean;
  prefix: string;
}) {
  const label = (s: string) => (withId ? `${s}: ${draft.id || prefix}` : s);
  // A workspace of the person that runs on its own keys (bring your own key).
  const keyedIn = info.workspaces?.find((x) => x.orgId === orgId) ?? info.workspaces?.[0] ?? null;
  const keyed = keyedIn ? null : (info.keyed?.[0] ?? null);
  const badId = withId && !ID.test(draft.id.trim());
  const badBudget = draft.budget.trim() !== "" && !BUDGET.test(draft.budget.trim());
  const toggleTool = (name: string) =>
    set({
      tools: draft.tools.includes(name)
        ? draft.tools.filter((t) => t !== name)
        : [...draft.tools, name],
    });
  return (
    <div className="list agentform">
      {withId && (
        <Row title={copy.agents.id} detail={badId ? copy.agents.badId : copy.agents.idHint}>
          <input
            className={`input mono sm${badId ? " bad" : ""}`}
            aria-label={label(copy.agents.id)}
            value={draft.id}
            onChange={(e) => set({ id: e.target.value })}
          />
        </Row>
      )}
      <Row
        title={copy.agents.name}
        detail={draft.name.trim() ? copy.agents.nameHint : copy.agents.badName}
      >
        <input
          className="input sm"
          aria-label={label(copy.agents.name)}
          value={draft.name}
          maxLength={80}
          onChange={(e) => set({ name: e.target.value })}
        />
      </Row>
      {keyedIn ? (
        <KeyedFields draft={draft} set={set} workspace={keyedIn} userId={userId} label={label} />
      ) : keyed ? (
        // The workspace runs on its own key: every agent runs on its model, the stand-in retired.
        <Row title={copy.agents.provider} detail={copy.agents.keyedHint}>
          <span className="small muted mono">{keyed.model}</span>
        </Row>
      ) : (
        <Row
          title={copy.agents.provider}
          detail={
            draft.provider === "claude" && !info.providers.claude
              ? copy.agents.claudeOffline
              : copy.agents.providerHint
          }
        >
          <fieldset className="seg" aria-label={label(copy.agents.provider)}>
            {(["scripted", "claude"] as const).map((p) => (
              <button
                type="button"
                key={p}
                className={draft.provider === p ? "on" : ""}
                aria-pressed={draft.provider === p}
                onClick={() => set({ provider: p })}
              >
                {p === "scripted" ? copy.agents.scripted : copy.agents.claude}
              </button>
            ))}
          </fieldset>
        </Row>
      )}
      {!keyedIn && (draft.provider === "claude" || keyed) && (
        <Row
          title={copy.agents.model}
          detail={keyed ? copy.agents.keyedModelHint : copy.agents.modelHint}
        >
          <input
            className="input mono sm"
            aria-label={label(copy.agents.model)}
            value={draft.model}
            maxLength={120}
            onChange={(e) => set({ model: e.target.value })}
          />
        </Row>
      )}
      <Row
        title={copy.agents.persona}
        detail={chair ? copy.agents.personaChairHint : copy.agents.personaHint}
        wide
      >
        <span className="stack grow">
          <textarea
            className="input"
            aria-label={label(copy.agents.persona)}
            value={draft.persona}
            maxLength={4000}
            rows={3}
            onChange={(e) => set({ persona: e.target.value })}
          />
          {draft.persona !== info.chairPersona && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => set({ persona: info.chairPersona })}
            >
              {copy.agents.useChair}
            </button>
          )}
        </span>
      </Row>
      <Row title={copy.agents.tools} detail={copy.agents.toolsHint} wide>
        <fieldset className="chips" aria-label={label(copy.agents.tools)}>
          {info.tools.map((t) => (
            <label key={t.name} className={`chip${draft.tools.includes(t.name) ? " on" : ""}`}>
              <input
                type="checkbox"
                aria-label={`${label(copy.agents.tools)}: ${t.name}`}
                checked={draft.tools.includes(t.name)}
                onChange={() => toggleTool(t.name)}
              />
              <span className="mono">{t.name}</span>
            </label>
          ))}
        </fieldset>
      </Row>
      <Row
        title={copy.agents.budget}
        detail={badBudget ? copy.agents.badBudget : copy.agents.budgetHint}
      >
        <span className="row">
          <input
            className={`input mono sm budget${badBudget ? " bad" : ""}`}
            aria-label={label(copy.agents.budget)}
            inputMode="numeric"
            value={draft.budget}
            onChange={(e) => set({ budget: e.target.value })}
          />
          <span className="small muted">{copy.agents.budgetUnit}</span>
        </span>
      </Row>
    </div>
  );
}

// ---- My agent ---------------------------------------------------------------------------------

/**
 * What the person's workspaces run on, in a word: the agents' description is read again when
 * it changes (a key connected, a default picked), so the pickers follow the Model keys card.
 */
function useRunsOnKey(userId: string): string {
  const ws = useWorkspaces(userId);
  return (ws.data?.workspaces ?? [])
    .map((x) => `${x.id}:${x.model.provider}:${x.model.source}:${x.model.running}`)
    .join("|");
}

export function MyAgent({ identity }: { identity: Identity }) {
  const runsOn = useRunsOnKey(identity.userId);
  const info = useFetch(() => api.agents(identity.userId), `${identity.userId}:${runsOn}`);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = info.data?.mine ?? null;
  const savedKey = JSON.stringify(mine);
  // What arrived from the server replaces an untouched draft.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `savedKey` is the identity of `mine`
  useEffect(() => {
    if (!dirty && mine) setDraft(draftOf(mine));
  }, [savedKey]);

  const set = (patch: Partial<Draft>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setDirty(true);
  };
  const save = () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    api
      .putMyAgent(identity.userId, inputOf(draft), identity.token || undefined)
      .then((r) => {
        if (r.mine) setDraft(draftOf(r.mine));
        setDirty(false);
        toast(copy.agents.savedMine);
        info.reload();
      })
      .catch((e: unknown) =>
        setError(copy.agents.failed(e instanceof Error ? e.message : String(e))),
      )
      .finally(() => setBusy(false));
  };
  const problem = draft ? problemOf(draft) : null;
  return (
    <section className="group agents" aria-label={copy.agents.myTitle}>
      <h2>{copy.agents.myTitle}</h2>
      <p className="muted">
        {copy.agents.myIntro}
        {mine?.modelName && (
          <>
            {" "}
            <span className="mono small">{copy.agents.runsOn(mine.modelName)}</span>
          </>
        )}
      </p>
      {info.error && <p className="small danger">{info.error}</p>}
      {!info.data && !info.error && <p className="muted">{copy.agents.loading}</p>}
      {info.data && draft && (
        <>
          <AgentFields
            draft={draft}
            set={set}
            info={info.data}
            userId={identity.userId}
            chair={info.data.manager}
            prefix="mine"
          />
          {error && <p className="small danger">{error}</p>}
          <p className="row">
            <span className="grow" />
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy || !dirty}
              onClick={() => {
                if (mine) setDraft(draftOf(mine));
                setDirty(false);
                setError(null);
              }}
            >
              {copy.agents.reset}
            </button>
            <button
              type="button"
              className="btn primary sm"
              disabled={busy || !dirty || problem !== null}
              onClick={save}
            >
              {busy ? copy.agents.saving : copy.agents.save}
            </button>
          </p>
        </>
      )}
    </section>
  );
}

// ---- Team agents ------------------------------------------------------------------------------

export function TeamAgents({ identity, me }: { identity: Identity; me: Me | null }) {
  const runsOn = useRunsOnKey(identity.userId);
  const info = useFetch(() => api.agents(identity.userId), `${identity.userId}:${runsOn}`);
  const leads = info.data?.leads ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const orgId = leads.includes(picked ?? "") ? (picked as string) : (leads[0] ?? null);
  const orgName = (id: string) => me?.projects.find((p) => p.orgId === id)?.orgName ?? id;
  const shared = useFetch(
    orgId ? () => api.orgAgents(orgId, identity.userId) : null,
    `${orgId ?? ""}:${identity.userId}`,
  );
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedKey = JSON.stringify(shared.data?.agents ?? null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `savedKey` is the identity of the list
  useEffect(() => {
    if (!dirty && shared.data) setDrafts(shared.data.agents.map(draftOf));
  }, [savedKey, orgId]);

  // A page of agents at a time, with a filter by name or id; a new one opens the last page.
  const paged = useListPage(
    (drafts ?? []).map((d, i) => ({ d, i })),
    ({ d }) => [d.name, d.id],
    AGENT_PAGE,
  );

  if (!info.data || leads.length === 0 || !orgId) {
    if (info.data && leads.length === 0)
      return (
        <section className="group">
          <h2>{copy.agents.teamTitle}</h2>
          <p className="muted">{copy.agents.notLead}</p>
        </section>
      );
    return null;
  }
  const at = (i: number, patch: Partial<Draft>) => {
    setDrafts((ds) => (ds ? ds.map((d, j) => (j === i ? { ...d, ...patch } : d)) : ds));
    setDirty(true);
  };
  const remove = (i: number) => {
    setDrafts((ds) => (ds ? ds.filter((_, j) => j !== i) : ds));
    setDirty(true);
  };
  const add = () => {
    setDrafts((ds) => {
      const list = ds ?? [];
      let n = list.length + 1;
      while (list.some((d) => d.id === copy.agents.newId(n))) n++;
      return [
        ...list,
        {
          key: freshKey(),
          id: copy.agents.newId(n),
          name: copy.agents.newName(n),
          provider: "scripted",
          model: "",
          persona: "",
          tools: [],
          budget: "",
        },
      ];
    });
    setDirty(true);
  };
  const problems = (drafts ?? []).map((d) => problemOf(d, true));
  const ids = (drafts ?? []).map((d) => d.id.trim());
  const duplicate = ids.some((id, i) => ids.indexOf(id) !== i);
  const valid = problems.every((p) => p === null) && !duplicate;
  const save = () => {
    if (!drafts) return;
    setBusy(true);
    setError(null);
    api
      .putOrgAgents(orgId, identity.userId, drafts.map(sharedOf), identity.token || undefined)
      .then((r) => {
        setDrafts(r.agents.map(draftOf));
        setDirty(false);
        toast(copy.agents.savedTeam);
        shared.reload();
      })
      .catch((e: unknown) =>
        setError(copy.agents.failed(e instanceof Error ? e.message : String(e))),
      )
      .finally(() => setBusy(false));
  };
  return (
    <section className="group agents" aria-label={copy.agents.teamTitle}>
      <h2>{copy.agents.teamTitle}</h2>
      <p className="row">
        <span className="muted grow">{copy.agents.teamIntro(orgName(orgId))}</span>
        {leads.length > 1 && (
          <select
            className="select sm"
            aria-label={copy.agents.org}
            value={orgId}
            onChange={(e) => {
              setPicked(e.target.value);
              setDirty(false);
            }}
          >
            {leads.map((id) => (
              <option key={id} value={id}>
                {orgName(id)}
              </option>
            ))}
          </select>
        )}
      </p>
      {shared.error && <p className="small danger">{shared.error}</p>}
      {!shared.data && !shared.error && <p className="muted">{copy.agents.loading}</p>}
      {drafts && drafts.length === 0 && <p className="muted">{copy.agents.none}</p>}
      <ListFilter list={paged} what={copy.scale.settings.agents} />
      {paged.rows.map(({ d, i }) => (
        <article className="agentcard" key={d.key}>
          <p className="row">
            <span className="serif grow">
              {d.name.trim() || d.id}
              <span className="small faint mono"> · {d.id}</span>
            </span>
            <button
              type="button"
              className="btn ghost sm"
              aria-label={`${copy.agents.remove}: ${d.name.trim() || d.id}`}
              onClick={() => remove(i)}
            >
              {copy.agents.remove}
            </button>
          </p>
          <AgentFields
            draft={d}
            set={(patch) => at(i, patch)}
            info={info.data as AgentsResponse}
            userId={identity.userId}
            orgId={orgId}
            withId
            prefix={`shared ${i + 1}`}
          />
          {problems[i] && <p className="small danger">{problems[i]}</p>}
        </article>
      ))}
      <ListPager list={paged} what={copy.scale.settings.agents} />
      {duplicate && <p className="small danger">{copy.agents.badId}</p>}
      {error && <p className="small danger">{error}</p>}
      <p className="row">
        <button
          type="button"
          className="btn sm"
          disabled={busy || !drafts}
          onClick={() => {
            add();
            paged.setQ("");
            paged.setPage(Number.MAX_SAFE_INTEGER);
          }}
        >
          {copy.agents.add}
        </button>
        <span className="grow" />
        <button
          type="button"
          className="btn ghost sm"
          disabled={busy || !dirty}
          onClick={() => {
            if (shared.data) setDrafts(shared.data.agents.map(draftOf));
            setDirty(false);
            setError(null);
          }}
        >
          {copy.agents.reset}
        </button>
        <button
          type="button"
          className="btn primary sm"
          disabled={busy || !dirty || !valid}
          onClick={save}
        >
          {busy ? copy.agents.saving : copy.agents.save}
        </button>
      </p>
    </section>
  );
}
