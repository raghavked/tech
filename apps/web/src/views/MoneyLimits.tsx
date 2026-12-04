/**
 * Settings, Workspace: spend limits typed as money. An admin sets a limit in dollars a day or
 * a month for the workspace, every person, one person, a team, a project or a provider,
 * beside the token limits of the other cards or in place of them. The card says the figure is
 * an estimate at list price, lists the models that have no known price (a money limit does
 * not hold those), and lets the admin require a token limit beside every money limit. A
 * member reads the money limit that is their own. The card stands alone: it reads and writes
 * the spend route itself and draws nothing when it has nothing to say.
 */
import { compactTokens } from "@henosis/kernel";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useFetch, type Workspace } from "../api.js";
import { copy } from "../copy.js";
import type { Identity } from "../identity.js";
import {
  capText,
  type MoneyKind,
  type MoneyRow,
  type MoneySpend,
  moneyApi,
  moneyChange,
  moneyRows,
  parseUsd,
} from "../money.js";
import { orgApi, type PersonPlace, usd } from "../org.js";
import { Icon, Loader, toast } from "../ui.js";
import { ListFilter, ListPager, useListPage } from "./ListTools.js";

const c = copy.directory.money;

/** A coin: a limit in money. */
const MONEY_ICON =
  "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.8v6.4M9.8 6.3c-.3-.6-1-.9-1.8-.9-1 0-1.8.5-1.8 1.3 0 1.9 3.7.8 3.7 2.7 0 .8-.8 1.3-1.9 1.3-.9 0-1.6-.4-1.9-1";
const KINDS: MoneyKind[] = ["workspace", "person", "people", "teams", "projects", "providers"];
const PROVIDERS = ["anthropic", "openai", "google", "custom"] as const;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function MoneyLimitsCard({
  workspace,
  identity,
}: {
  workspace: Workspace;
  identity: Identity;
}) {
  const me = identity.userId;
  const org = workspace.id;
  const loaded = useFetch(() => moneyApi.spend(me, org), `money:${me}:${org}`);
  const [saved, setSaved] = useState<MoneySpend | null>(null);
  const view = saved ?? loaded.data?.spend ?? null;
  const head = (
    <h3>
      <Icon d={MONEY_ICON} size={14} />
      {c.title}
    </h3>
  );
  if (!view) {
    // Only an admin's card says it is loading: a member's has nothing to show until it has.
    if (workspace.role !== "admin") return null;
    return (
      <div className="ws-card money-card" id={`money-${org}`}>
        {head}
        {loaded.error ? (
          <p className="row">
            <span className="small danger grow" role="alert">
              {c.loadError}
            </span>
            <button type="button" className="btn sm" onClick={loaded.reload}>
              {c.retry}
            </button>
          </p>
        ) : (
          <p className="muted small money-loading">
            <Loader kind="orbit" label={c.reading} />
            {c.reading}
          </p>
        )}
      </div>
    );
  }
  if (!view.canManage) {
    // A member: the money limit that is their own, when they have one.
    const own = { day: view.mine.day.limitUsd ?? null, month: view.mine.month.limitUsd ?? null };
    if (own.day === null && own.month === null) return null;
    return (
      <div className="ws-card money-card" id={`money-${org}`}>
        {head}
        <p className="small">{c.mine(capText(own, c.words))}</p>
      </div>
    );
  }
  return <Admin workspace={workspace} me={me} view={view} onView={setSaved} head={head} />;
}

function Admin({
  workspace,
  me,
  view,
  onView,
  head,
}: {
  workspace: Workspace;
  me: string;
  view: MoneySpend;
  onView: (view: MoneySpend) => void;
  head: ReactNode;
}) {
  const org = workspace.id;
  const [kind, setKind] = useState<MoneyKind>("workspace");
  const [id, setId] = useState("");
  const [find, setFind] = useState("");
  const [found, setFound] = useState<PersonPlace[]>([]);
  const [day, setDay] = useState("");
  const [month, setMonth] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bad, setBad] = useState<"day" | "month" | "who" | null>(null);
  const kindId = useId();
  const findId = useId();
  const whoId = useId();
  const dayId = useId();
  const monthId = useId();
  const errorId = useId();
  const tooId = useId();
  const tooNote = useId();
  const dayField = useRef<HTMLInputElement>(null);
  const monthField = useRef<HTMLInputElement>(null);
  const whoField = useRef<HTMLSelectElement>(null);
  const list = useRef<HTMLUListElement>(null);

  // One person is found by name on the server, a few at a time: a workspace may hold thousands.
  useEffect(() => {
    if (kind !== "people") return;
    let alive = true;
    const t = setTimeout(() => {
      orgApi
        .people(me, org, { text: find, limit: 8 })
        .then((page) => {
          if (!alive) return;
          setFound(page.people);
          setId((now) =>
            page.people.some((p) => p.id === now) ? now : (page.people[0]?.id ?? ""),
          );
        })
        .catch(() => alive && setFound([]));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [kind, find, me, org]);

  const options: { id: string; name: string }[] =
    kind === "people"
      ? found.map((p) => ({ id: p.id, name: p.name }))
      : kind === "teams"
        ? workspace.teams.map((t) => ({ id: t.id, name: t.name }))
        : kind === "projects"
          ? workspace.teams.flatMap((t) =>
              t.projects.map((p) => ({ id: p.id, name: `${p.name} (${t.name})` })),
            )
          : kind === "providers"
            ? PROVIDERS.map((p) => ({ id: p, name: copy.providers.label(p) }))
            : [];
  const nameOf = (row: { kind: MoneyKind; id: string; name: string | null }): string =>
    row.kind === "workspace"
      ? c.workspace
      : row.kind === "person"
        ? c.everyPerson
        : row.kind === "providers"
          ? copy.providers.label(row.id as (typeof PROVIDERS)[number])
          : (row.name ?? row.id);
  const rows = moneyRows(view);
  const paged = useListPage(rows, (r) => [nameOf(r), r.id]);

  const send = (
    body: Parameters<typeof moneyApi.set>[2],
    done: string | null,
    focus: () => void,
  ) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setBad(null);
    moneyApi
      .set(me, org, body)
      .then((res) => {
        onView(res.spend);
        if (done) toast(done);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => {
        setBusy(false);
        setTimeout(focus, 0);
      });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const perDay = parseUsd(day);
    const perMonth = parseUsd(month);
    const refuse = (what: "day" | "month" | "who", message: string) => {
      setBad(what);
      setError(message);
      (what === "day" ? dayField : what === "month" ? monthField : whoField).current?.focus();
    };
    if (perDay === undefined) return refuse("day", c.invalid);
    if (perMonth === undefined) return refuse("month", c.invalid);
    if (perDay === null && perMonth === null) return refuse("day", c.needOne);
    const named = kind !== "workspace" && kind !== "person";
    if (named && !id) return refuse("who", c.needWho);
    const who = nameOf({
      kind,
      id,
      name: options.find((o) => o.id === id)?.name ?? null,
    });
    send(
      moneyChange(view, kind, named ? id : "", { day: perDay, month: perMonth }),
      c.saved(who),
      () => {
        setDay("");
        setMonth("");
        dayField.current?.focus();
      },
    );
  };
  const remove = (r: MoneyRow) =>
    send(moneyChange(view, r.kind, r.id, { day: null, month: null }), c.removed(nameOf(r)), () =>
      list.current?.focus(),
    );
  const named = kind !== "workspace" && kind !== "person";
  const unpriced = view.estimate.unpricedModels ?? [];
  return (
    <div className="ws-card money-card" id={`money-${org}`}>
      {head}
      <p className="muted">{c.intro}</p>
      <form className="money-form" noValidate onSubmit={submit}>
        <div className="field">
          <label htmlFor={kindId}>{c.scope}</label>
          <select
            id={kindId}
            className="select"
            value={kind}
            onChange={(e) => {
              const next = e.target.value as MoneyKind;
              setKind(next);
              setError(null);
              setBad(null);
              setId(
                next === "teams"
                  ? (workspace.teams[0]?.id ?? "")
                  : next === "projects"
                    ? (workspace.teams.flatMap((t) => t.projects)[0]?.id ?? "")
                    : next === "providers"
                      ? PROVIDERS[0]
                      : "",
              );
            }}
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {c.kinds[k]}
              </option>
            ))}
          </select>
        </div>
        {kind === "people" && (
          <div className="field">
            <label htmlFor={findId}>{c.findPerson}</label>
            <input
              id={findId}
              className="input"
              type="search"
              autoComplete="off"
              placeholder={c.findHint}
              value={find}
              onChange={(e) => setFind(e.target.value)}
            />
          </div>
        )}
        {named && (
          <div className="field">
            <label htmlFor={whoId}>{c.which[kind as keyof typeof c.which]}</label>
            <select
              id={whoId}
              ref={whoField}
              className="select"
              value={id}
              aria-invalid={bad === "who" ? true : undefined}
              aria-describedby={bad === "who" ? errorId : undefined}
              onChange={(e) => {
                setId(e.target.value);
                setError(null);
                setBad(null);
              }}
            >
              {options.length === 0 && <option value="">{c.noPerson}</option>}
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field money-amount">
          <label htmlFor={dayId}>{c.perDay}</label>
          <input
            id={dayId}
            ref={dayField}
            className="input tnum"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            placeholder={c.amountHint}
            aria-invalid={bad === "day" ? true : undefined}
            aria-describedby={bad === "day" ? errorId : undefined}
            value={day}
            onChange={(e) => {
              setDay(e.target.value);
              setError(null);
              setBad(null);
            }}
          />
        </div>
        <div className="field money-amount">
          <label htmlFor={monthId}>{c.perMonth}</label>
          <input
            id={monthId}
            ref={monthField}
            className="input tnum"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            placeholder={c.amountHint}
            aria-invalid={bad === "month" ? true : undefined}
            aria-describedby={bad === "month" ? errorId : undefined}
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setError(null);
              setBad(null);
            }}
          />
        </div>
        <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
          {c.set}
        </button>
      </form>
      {error && (
        <p className="small danger" role="alert" id={errorId}>
          {error}
        </p>
      )}

      <h4>{c.listTitle}</h4>
      {rows.length === 0 ? (
        <p className="small muted">{c.none}</p>
      ) : (
        <>
          <ListFilter list={paged} what={c.limits} />
          <ul className="list" aria-label={c.listTitle} ref={list} tabIndex={-1}>
            {paged.rows.map((r) => {
              const who = nameOf(r);
              return (
                <li className="rowitem" key={`${r.kind}:${r.id}`}>
                  <span className="ellipsis">
                    <span className="t">{who}</span>
                    <span className="s tnum">
                      {capText(r.cap, c.words)}, {c.estimated}
                    </span>
                    {r.cost && (
                      <span className="s tnum">
                        {c.spent(
                          r.cost.day === null ? c.nothingYet : usd(r.cost.day),
                          r.cost.month === null ? c.nothingYet : usd(r.cost.month),
                        )}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={c.removeOne(who)}
                    aria-disabled={busy || undefined}
                    onClick={() => remove(r)}
                  >
                    {c.remove}
                  </button>
                </li>
              );
            })}
          </ul>
          <ListPager list={paged} what={c.limits} />
        </>
      )}

      {unpriced.length > 0 && (
        <>
          <h4>{c.unpricedTitle}</h4>
          <p className="small muted">{c.unpricedLine}</p>
          <ul className="list" aria-label={c.unpricedTitle}>
            {unpriced.slice(0, 10).map((m) => (
              <li className="rowitem" key={`${m.provider}/${m.model}`}>
                <span className="ellipsis">
                  <span className="t mono">{m.model}</span>
                  <span className="s">
                    {copy.providers.label(m.provider as (typeof PROVIDERS)[number])}
                  </span>
                </span>
                <span className="small muted tnum">{c.unpricedRow(compactTokens(m.tokens))}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="money-too">
        <label className="money-switch" htmlFor={tooId}>
          <input
            id={tooId}
            type="checkbox"
            checked={view.policy.tokensToo === true}
            disabled={busy}
            aria-describedby={tooNote}
            onChange={(e) => {
              const box = e.currentTarget;
              send({ tokensToo: e.target.checked }, null, () => box.focus());
            }}
          />
          <span>{c.tooLabel}</span>
        </label>
        <p className="small muted" id={tooNote}>
          {c.tooLine}
        </p>
      </div>
    </div>
  );
}
