/**
 * Settings at the size of a real company, and the small tools any long list uses.
 *
 *   Folds, Fold, FoldIndex   the Settings page as sections that fold, with a sticky index
 *   WsFold                   a card of a large workspace, closed until it is asked for
 *   useListPage, ListFilter, ListPager   a filter and pages over a list already in hand
 *   useServerList                        the same filter and pager over a list the server pages
 *   OlderRow                 the "older" control under a list read by page
 *
 * A list of ten or fewer shows no filter and no pager: a small team's page is what it was.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { copy } from "../copy.js";
import { matchName, pageOf } from "../paged.js";
import { ICONS, Icon } from "../ui.js";

const c = copy.scale;

/** Rows of one page of a settings list. */
export const LIST_PAGE = 10;
/** A workspace with more people than this folds its heavier cards until they are asked for. */
export const LARGE_WORKSPACE = 25;

// ---- a filter and pages over a list in hand --------------------------------------------------

export interface ListPage<T> {
  /** The rows of the page on screen. */
  rows: T[];
  q: string;
  setQ: (q: string) => void;
  page: number;
  setPage: (page: number) => void;
  /** Rows the filter keeps, and rows in all. */
  matched: number;
  total: number;
  pages: number;
  from: number;
  to: number;
  /** The list is long enough to need the filter and the pager at all. */
  long: boolean;
}

export function useListPage<T>(
  rows: readonly T[],
  fields: (row: T) => (string | null | undefined)[],
  size = LIST_PAGE,
): ListPage<T> {
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const kept = useMemo(
    () => (q.trim() ? rows.filter((r) => matchName(q, ...fieldsRef.current(r))) : [...rows]),
    [rows, q],
  );
  const p = pageOf(kept, page, size);
  return {
    rows: p.rows,
    q,
    setQ: useCallback((next: string) => {
      setQ(next);
      setPage(0);
    }, []),
    page: p.page,
    setPage,
    matched: kept.length,
    total: rows.length,
    pages: p.pages,
    from: p.from,
    to: p.to,
    long: rows.length > size,
  };
}

/** One page as a server answered it: its rows, how many the filter kept, how many there are. */
export interface ServerPage<T> {
  rows: T[];
  matched: number;
  total: number;
}

/**
 * The same filter and pager over a list the server filters and pages (a workspace's members):
 * what is typed is asked for a moment after the last key, from the first page, and each page
 * is one request. `key` names the list; `tick` asks again (a row changed). `seed` is a page
 * that arrived some other way (the answer to a change) and is shown at once.
 */
export function useServerList<T>(
  load: (q: string, offset: number, limit: number) => Promise<ServerPage<T>>,
  key: string,
  size = LIST_PAGE,
): ListPage<T> & {
  loading: boolean;
  error: string | null;
  reload: () => void;
  /** Show a page the server just answered (after a change), in place of asking again. */
  show: (page: ServerPage<T>) => void;
  /** The filter as the server was last asked, and where the page on screen begins. */
  asked: string;
  offset: number;
} {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState("");
  const [page, setPage] = useState(0);
  const [data, setData] = useState<ServerPage<T> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const t = setTimeout(() => {
      setAsked(text.trim());
      setPage(0);
    }, 250);
    return () => clearTimeout(t);
  }, [text]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` and `tick` name the request; `load` is read through a ref
  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadRef
      .current(asked, page * size, size)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
        // The page asked for is past the end (rows were removed): the last one that exists.
        const pages = Math.max(1, Math.ceil(d.matched / size));
        if (page > pages - 1) setPage(pages - 1);
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [key, asked, page, size, tick]);
  const matched = data?.matched ?? 0;
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(matched / size));
  const from = matched === 0 ? 0 : page * size + 1;
  return {
    rows: data?.rows ?? [],
    q: text,
    setQ: setText,
    page,
    setPage,
    matched,
    total,
    pages,
    from,
    to: Math.min(matched, page * size + (data?.rows.length ?? 0)),
    long: total > size,
    loading,
    error,
    reload: useCallback(() => setTick((t) => t + 1), []),
    show: setData,
    asked,
    offset: page * size,
  };
}

/** The filter over a long list: a labelled search field; nothing for a short list. */
export function ListFilter<T>({ list, what }: { list: ListPage<T>; what: string }) {
  if (!list.long) return null;
  const label = c.lists.filter(what);
  return (
    <label className="list-filter">
      <Icon d={ICONS.search} size={14} />
      <input
        type="search"
        value={list.q}
        placeholder={label}
        aria-label={label}
        onChange={(e) => list.setQ(e.target.value)}
      />
      <span className="small muted tnum" aria-live="polite">
        {list.q.trim()
          ? `${list.matched.toLocaleString("en-US")} / ${list.total.toLocaleString("en-US")}`
          : list.total.toLocaleString("en-US")}
      </span>
    </label>
  );
}

/** "11 to 20 of 250 · Previous · Next" under a long list; nothing for a short one. */
export function ListPager<T>({ list, what }: { list: ListPage<T>; what: string }) {
  if (!list.long) return null;
  if (list.matched === 0) return <p className="small muted list-none">{c.lists.noMatch(what)}</p>;
  return (
    <nav className="list-pager" aria-label={what}>
      <span className="small muted tnum" aria-live="polite">
        {c.lists.page(list.from, list.to, list.matched)}
      </span>
      <button
        type="button"
        className="btn ghost sm"
        disabled={list.page === 0}
        onClick={() => list.setPage(list.page - 1)}
      >
        {c.lists.previous}
      </button>
      <button
        type="button"
        className="btn ghost sm"
        disabled={list.page >= list.pages - 1}
        onClick={() => list.setPage(list.page + 1)}
      >
        {c.lists.next}
      </button>
    </nav>
  );
}

/** Under a list read by page: how much is shown, and the control that fetches what is older. */
export function OlderRow({
  shown,
  total,
  what,
  page,
  busy = false,
  onOlder,
}: {
  shown: number;
  total: number;
  what: string;
  page: number;
  busy?: boolean;
  onOlder: () => void;
}) {
  const left = total - shown;
  if (left <= 0) return null;
  return (
    <div className="list-older">
      <span className="small muted tnum">{c.lists.shownOf(shown, total, what)}</span>
      <button type="button" className="btn ghost sm" disabled={busy} onClick={onOlder}>
        {busy ? c.lists.loadingOlder : c.lists.older(Math.min(page, left), left)}
      </button>
    </div>
  );
}

// ---- Settings: sections that fold, and their index -----------------------------------------

interface FoldEntry {
  id: string;
  title: string;
}

interface FoldsValue {
  register: (entry: FoldEntry, present: boolean) => void;
  closed: ReadonlySet<string>;
  setOpen: (id: string, open: boolean) => void;
}

const FoldsContext = createContext<FoldsValue | null>(null);
const FOLD_KEY = "henosis.settings.closed";

function readClosed(): Set<string> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(FOLD_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * The Settings page's sections: each `Fold` inside registers itself, `FoldIndex` lists the
 * ones that have something to show. What the person folded stays folded for this visit.
 */
export function Folds({
  index,
  children,
}: {
  index: (entries: FoldEntry[]) => ReactNode;
  children: ReactNode;
}) {
  const [entries, setEntries] = useState<FoldEntry[]>([]);
  const [closed, setClosed] = useState<Set<string>>(readClosed);
  const order = useRef<string[]>([]);
  const register = useCallback((entry: FoldEntry, present: boolean) => {
    if (!order.current.includes(entry.id)) order.current.push(entry.id);
    setEntries((list) => {
      const has = list.some((e) => e.id === entry.id);
      if (present === has) return list;
      const next = present ? [...list, entry] : list.filter((e) => e.id !== entry.id);
      return next.sort((a, b) => order.current.indexOf(a.id) - order.current.indexOf(b.id));
    });
  }, []);
  const setOpen = useCallback((id: string, open: boolean) => {
    setClosed((prev) => {
      const next = new Set(prev);
      if (open) next.delete(id);
      else next.add(id);
      try {
        sessionStorage.setItem(FOLD_KEY, JSON.stringify([...next]));
      } catch {
        // private mode: the fold lasts for this page
      }
      return next;
    });
  }, []);
  const value = useMemo(() => ({ register, closed, setOpen }), [register, closed, setOpen]);
  return (
    <FoldsContext.Provider value={value}>
      {index(entries)}
      {children}
    </FoldsContext.Provider>
  );
}

/**
 * One section of Settings. Open, it is what it always was, with a small control to fold it.
 * Folded, it is one row with its name. A section whose content renders nothing (no workspace,
 * not a lead) takes no room and is not in the index.
 */
export function Fold({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const folds = useContext(FoldsContext);
  const body = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  // Taken as present until measured: what a section does as it mounts (a field that takes
  // focus from a link) must not happen inside something hidden.
  const [present, setPresent] = useState(true);
  const open = !(folds?.closed.has(id) ?? false);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const look = () => setPresent(el.childElementCount > 0);
    look();
    const seen = new MutationObserver(look);
    seen.observe(el, { childList: true });
    return () => seen.disconnect();
  }, []);
  const register = folds?.register;
  useEffect(() => {
    register?.({ id, title }, present);
    return () => register?.({ id, title }, false);
  }, [register, id, title, present]);
  return (
    <div
      className={`sfold${open ? " open" : " closed"}`}
      id={`settings-${id}`}
      hidden={!present}
      data-fold={id}
    >
      {open ? (
        <button
          type="button"
          className="sfold-toggle"
          aria-expanded="true"
          aria-controls={bodyId}
          aria-label={`${c.settings.close} ${title}`}
          title={`${c.settings.close} ${title}`}
          onClick={() => folds?.setOpen(id, false)}
        >
          <Icon d={CHEVRON_UP} size={15} />
        </button>
      ) : (
        <h2 className="sfold-title">
          <button
            type="button"
            aria-expanded="false"
            aria-controls={bodyId}
            onClick={() => folds?.setOpen(id, true)}
          >
            <span className="grow">{title}</span>
            <Icon d={CHEVRON_DOWN} size={15} />
          </button>
        </h2>
      )}
      {/* Folded, the content stays mounted and hidden: a half-typed form is kept. */}
      <div className="sfold-body" id={bodyId} ref={body} hidden={!open}>
        {children}
      </div>
    </div>
  );
}

const CHEVRON_DOWN = "m6 9 6 6 6-6";
const CHEVRON_UP = "m6 15 6-6 6 6";

/** The sticky index: every section by name; choosing one opens it and brings it on screen. */
export function FoldIndex({ entries }: { entries: FoldEntry[] }) {
  const folds = useContext(FoldsContext);
  const [at, setAt] = useState<string | null>(null);
  // The section under the index as the page scrolls: its name is the one marked.
  useEffect(() => {
    const els = entries
      .map((e) => document.getElementById(`settings-${e.id}`))
      .filter((el): el is HTMLElement => el !== null);
    if (els.length === 0 || typeof IntersectionObserver === "undefined") return;
    const seen = new Map<string, boolean>();
    const io = new IntersectionObserver(
      (changes) => {
        for (const ch of changes)
          seen.set((ch.target as HTMLElement).dataset.fold ?? "", ch.isIntersecting);
        const first = entries.find((e) => seen.get(e.id));
        if (first) setAt(first.id);
      },
      { rootMargin: "-80px 0px -60% 0px" },
    );
    for (const el of els) io.observe(el);
    return () => io.disconnect();
  }, [entries]);
  if (entries.length < 2) return null;
  const go = (id: string) => {
    folds?.setOpen(id, true);
    setAt(id);
    // After the section has opened: its top under the index, and focus on its first control.
    requestAnimationFrame(() => {
      const el = document.getElementById(`settings-${id}`);
      if (!el) return;
      el.scrollIntoView({ block: "start" });
      el.querySelector<HTMLElement>(".sfold-toggle, .sfold-title button")?.focus({
        preventScroll: true,
      });
    });
  };
  return (
    <nav className="sindex" aria-label={c.settings.index}>
      {entries.map((e) => (
        <button
          key={e.id}
          type="button"
          className={`chip${at === e.id ? " on" : ""}`}
          aria-current={at === e.id ? "true" : undefined}
          onClick={() => go(e.id)}
        >
          {e.title}
        </button>
      ))}
    </nav>
  );
}

/**
 * A card of a workspace's section. In a small workspace it is the card and nothing else. In a
 * large one it is a row with the card's name, closed until asked for, so the page of an admin
 * of a thousand people opens with the cards they came for and loads the rest on request.
 */
export function WsFold({
  title,
  large,
  children,
}: {
  title: string;
  large: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  if (!large) return <>{children}</>;
  return (
    <div className={`wsfold${open ? " open" : ""}`}>
      <button
        type="button"
        className="wsfold-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="grow">{title}</span>
        <span className="small muted">{open ? c.settings.close : c.settings.open}</span>
        <Icon d={open ? CHEVRON_UP : CHEVRON_DOWN} size={15} />
      </button>
      <div id={bodyId} className="wsfold-body" hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}
