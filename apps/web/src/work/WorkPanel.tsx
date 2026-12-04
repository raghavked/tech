/**
 * The Work panel (docs/23_work_panel.md): the work beside the conversation. A second column
 * next to the stream on a wide window and a sheet on a narrow one (model.ts `workLayout`),
 * with two faces on one segment, like the Team | Details drawer:
 *
 *   Files    the workspace at the branch and the point in view (it follows the replay
 *            scrubber, since it is folded from the same events), each file with who wrote it
 *            last and in which turn. A file opens as its source with line numbers, a Markdown
 *            file as a document, an HTML file as a static preview.
 *   Changes  what changed, per turn and for the whole session, grouped by file, as a unified
 *            line diff with the plan step or the direction that caused it.
 *
 * In the Document view a person selects a passage and asks about it or has it changed (the
 * passage goes to the composer as a quoted reference to exact lines), sees what the agent
 * rewrote marked until they have read it, and edits the document themselves: the edit goes
 * over the session socket and is recorded in the log in their name.
 */
import {
  addedLines,
  type DiffHunk,
  type FileChange,
  fileKind,
  lastWrites,
  lineDiff,
  linesOf,
  MAX_EDIT_CHARS,
  parsePassageRef,
  passageRef,
  rankOf,
  type SessionState,
  scopeOfPath,
  workHistory,
} from "@henosis/kernel";
import { type Actor, ROLE_RANK, type SessionEvent } from "@henosis/protocol";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { HenosisClient } from "../client.js";
import { copy } from "../copy.js";
import { paths } from "../router.js";
import { ICONS, Icon, Loader, toast } from "../ui.js";
import { BesideLists, CodeRunFace, ConnectedFace } from "./Beside.js";
import { besideOf, codeRuns, connectedRows } from "./beside.js";
import { MarkdownView } from "./MarkdownView.js";
import { parseMarkdown, slugOf } from "./markdown.js";
import {
  buildTree,
  type ChangeGroup,
  changesIn,
  compose,
  defaultView,
  type FileView,
  flattenTree,
  markSeen,
  turnsWithChanges,
  useBlobs,
  useDraft,
  useSeen,
  viewsOf,
  type WorkLayout,
} from "./model.js";
import { PREVIEW_SANDBOX, previewDocument, previewNeeds } from "./preview.js";

/** Which face is up, which file is open and how, and which span of changes is shown. */
export interface WorkAt {
  tab: "files" | "changes";
  path: string | null;
  view: FileView | null;
  /** Changes: one turn, or null for the whole session. */
  turn: number | null;
  /** Changes: the file to bring into view. */
  focus: string | null;
}

export const WORK_HOME: WorkAt = { tab: "files", path: null, view: null, turn: null, focus: null };

/** A folder glyph on the 16-grid (the shared icon set has the file and the pen). */
const FOLDER =
  "M1.5 4.5a1 1 0 0 1 1-1h3.5l1.5 2h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z";
const COPY = "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7";

/** Source views draw at most this many lines; a longer file says so. */
const MAX_SOURCE_LINES = 5000;

export interface WorkPanelProps {
  projectId: string;
  /** The session as it is at the point in view (the replay scrubber's fold, or now). */
  s: SessionState;
  /** The branch's events up to the point in view. */
  events: readonly SessionEvent[];
  me: Actor;
  client: HenosisClient;
  connected: boolean;
  /** Looking back in the log: nothing can be written or asked from here. */
  past: boolean;
  layout: WorkLayout;
  /** Draw the scrim behind the sheet here; false where the shell already draws one (the 720 overlay). */
  ownScrim?: boolean;
  at: WorkAt;
  onAt: (next: WorkAt) => void;
  onClose: () => void;
  /** The server's refusals while they are news (a write that was not accepted). */
  errors: string[];
  /** "Ana's agent". */
  agentName: string;
}

/** What sits above a sheet and takes Escape first: the one sheet, the palette, the tour. */
const ABOVE = ".sheet-wrap, .palette, .lookhere";

/**
 * A sheet's manners (as stream/useDrawer.ts gives a drawer): focus moves in and comes back,
 * Escape closes, and the page behind is inert. Beside the stream the panel is a column of the
 * page and has none of them: it takes no focus and Escape is not its key.
 */
function useSheet(active: boolean, onClose: () => void) {
  const ref = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const hushed: HTMLElement[] = [];
    let node: HTMLElement = el;
    while (node.parentElement && !node.classList.contains("shell")) {
      for (const sib of Array.from(node.parentElement.children)) {
        if (sib === node || !(sib instanceof HTMLElement) || sib.inert) continue;
        if (sib.matches(".scrim, .sheet-wrap")) continue;
        sib.inert = true;
        hushed.push(sib);
      }
      node = node.parentElement;
    }
    el.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(ABOVE)) return;
      e.preventDefault();
      close.current();
    };
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
      for (const h of hushed) h.inert = false;
      const now = document.activeElement;
      if (!now || now === document.body || el.contains(now)) before?.focus({ preventScroll: true });
    };
  }, [active]);
  return ref;
}

export function WorkPanel(props: WorkPanelProps) {
  const { s, events, layout, at, onAt, onClose, agentName, past } = props;
  const w = copy.work;
  const sheet = layout.mode === "sheet";
  const ref = useSheet(sheet, onClose);
  const history = useMemo(() => workHistory(events), [events]);
  const last = useMemo(() => lastWrites(history), [history]);
  const who = useCallback(
    (c: Pick<FileChange, "by">) => (c.by.kind === "agent" ? agentName : c.by.name),
    [agentName],
  );
  const files = Object.keys(s.workspace).length;
  // Beside the files: what the agent read through connectors, and code the provider ran.
  const connected = useMemo(() => connectedRows(events), [events]);
  const runs = useMemo(() => codeRuns(events), [events]);
  const beside = at.tab === "files" ? besideOf(at.path) : null;
  const toTree = () => onAt({ ...at, path: null, view: null });
  return (
    <>
      {sheet && props.ownScrim !== false && (
        <button type="button" className="scrim work-scrim" aria-label={w.close} onClick={onClose} />
      )}
      <aside
        ref={ref}
        tabIndex={-1}
        className={`workpanel ${sheet ? "over" : "beside"}`}
        aria-label={w.title}
        {...(sheet ? { role: "dialog", "aria-modal": true } : {})}
        style={layout.mode === "docked" ? { width: layout.width } : undefined}
      >
        <div className="work-head">
          <fieldset className="seg" aria-label={w.face}>
            <button
              type="button"
              className={at.tab === "files" ? "on" : ""}
              aria-pressed={at.tab === "files"}
              // From Changes it comes back to the file that was open; pressed again, to the tree.
              onClick={() =>
                onAt(
                  at.tab === "files" ? { ...at, path: null, view: null } : { ...at, tab: "files" },
                )
              }
            >
              {w.files}
              <span className="n tnum" aria-hidden="true">
                {files}
              </span>
            </button>
            <button
              type="button"
              className={at.tab === "changes" ? "on" : ""}
              aria-pressed={at.tab === "changes"}
              onClick={() => onAt({ ...at, tab: "changes", focus: null })}
            >
              {w.changes}
            </button>
          </fieldset>
          <span className="where small" title={w.whereTitle}>
            <Icon d={ICONS.branch} size={13} />
            <span className="mono ellipsis">{s.branch}</span>
            {past && <span className="pill">{w.asOfTurn(s.turn)}</span>}
          </span>
          <button
            type="button"
            className="btn ghost icon sm"
            aria-label={w.close}
            onClick={onClose}
          >
            <Icon d={ICONS.close} size={14} />
          </button>
        </div>
        {at.tab === "changes" ? (
          <Changes {...props} history={history} who={who} />
        ) : beside?.kind === "connected" ? (
          <ConnectedFace
            projectId={props.projectId}
            sessionId={s.sessionId}
            hash={beside.id}
            row={connected.find((d) => d.hash === beside.id) ?? null}
            onBack={toTree}
          >
            {(doc) => (
              <DocumentView
                {...props}
                path={copy.gaps.connected.refName(doc.title, doc.connector)}
                hash={doc.hash}
                content={doc.text}
                was={undefined}
                unread={false}
                change={null}
                who={who}
                readOnly
              />
            )}
          </ConnectedFace>
        ) : beside?.kind === "code" ? (
          <CodeRunFace run={runs.find((r) => r.id === beside.id) ?? null} onBack={toTree} />
        ) : at.path ? (
          <FileFace {...props} path={at.path} history={history} last={last} who={who} />
        ) : (
          <FilesFace
            {...props}
            last={last}
            who={who}
            beside={
              connected.length + runs.length > 0 ? (
                <BesideLists
                  connected={connected}
                  runs={runs}
                  onOpen={(path) => onAt({ ...at, tab: "files", path, view: null })}
                />
              ) : null
            }
          />
        )}
      </aside>
    </>
  );
}

type Who = (c: Pick<FileChange, "by">) => string;

// ---- Files ------------------------------------------------------------------------------------

function FilesFace({
  s,
  me,
  at,
  onAt,
  last,
  who,
  past,
  beside,
}: WorkPanelProps & { last: Map<string, FileChange>; who: Who; beside: ReactNode }) {
  const w = copy.work;
  const tree = useMemo(() => buildTree(Object.keys(s.workspace)), [s.workspace]);
  const [shut, setShut] = useState<ReadonlySet<string>>(() => new Set());
  const rows = flattenTree(tree, shut);
  const seen = useSeen(me.id, s.sessionId);
  if (rows.length === 0 && !beside)
    return (
      <div className="work-empty">
        <p className="serif">{w.emptyTitle}</p>
        <p className="small muted">{past ? w.emptyPast : w.emptyLine}</p>
      </div>
    );
  return (
    <div className="work-body">
      <ul className="tree" aria-label={w.filesLabel(s.branch)} hidden={rows.length === 0}>
        {rows.map(({ node, depth }) => {
          const pad = { paddingLeft: 12 + depth * 16 };
          if (!node.file) {
            const open = !shut.has(node.path);
            return (
              <li key={`d:${node.path}`}>
                <button
                  type="button"
                  className="trow dir"
                  style={pad}
                  aria-expanded={open}
                  onClick={() =>
                    setShut((prev) => {
                      const next = new Set(prev);
                      if (next.has(node.path)) next.delete(node.path);
                      else next.add(node.path);
                      return next;
                    })
                  }
                >
                  <Icon d={ICONS.chevron} size={11} className={`chev${open ? " open" : ""}`} />
                  <Icon d={FOLDER} size={14} />
                  <span className="name mono">{node.name}</span>
                </button>
              </li>
            );
          }
          const c = last.get(node.path);
          const hash = s.workspace[node.path];
          const read = seen.of(s.branch, node.path);
          const unread = !past && read !== undefined && read !== hash;
          const conflict = s.openConflicts.includes(node.path);
          return (
            <li key={`f:${node.path}`}>
              <button
                type="button"
                className={`trow file${unread ? " unread" : ""}`}
                style={pad}
                aria-label={w.fileRow(
                  node.path,
                  c ? who(c) : null,
                  c?.turn ?? null,
                  unread,
                  conflict,
                )}
                onClick={() => onAt({ ...at, tab: "files", path: node.path, view: null })}
              >
                <Icon d={fileKind(node.path) === "document" ? ICONS.brief : ICONS.file} size={14} />
                <span className="name mono">{node.name}</span>
                {conflict && <span className="pill danger">{w.conflict}</span>}
                {unread && <i className="dot xs unread" aria-hidden="true" />}
                {c && (
                  <span className="by">
                    <span className={c.by.kind === "agent" ? "serif by-agent" : "serif"}>
                      {who(c)}
                    </span>
                    <span className="tnum turn">{copy.stream.turn(c.turn)}</span>
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {rows.length > 0 && <p className="work-foot small faint">{w.filesFoot}</p>}
      {beside}
    </div>
  );
}

// ---- one file ---------------------------------------------------------------------------------

function FileFace(
  props: WorkPanelProps & {
    path: string;
    history: FileChange[];
    last: Map<string, FileChange>;
    who: Who;
  },
) {
  const { projectId, s, me, client, connected, past, at, onAt, path, last, who, errors } = props;
  const w = copy.work;
  const hash = s.workspace[path] ?? null;
  const view: FileView = at.view && viewsOf(path).includes(at.view) ? at.view : defaultView(path);
  const seen = useSeen(me.id, s.sessionId);
  const read = seen.of(s.branch, path);
  const blobs = useBlobs(projectId, s.sessionId, [hash, read !== hash ? read : null]);
  const content = blobs.get(hash);
  const change = last.get(path);
  const canWrite = !past && rankOf(s, me.id) >= ROLE_RANK.contributor;

  // ---- a person's edit -----------------------------------------------------------------------
  /** The text being edited, and the version it started from. */
  const [draft, setDraft] = useDraft(`${s.sessionId}:${s.branch}:${path}`);
  const [saving, setSaving] = useState<{ base: string | null; errors: number } | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different file is a different edit
  useEffect(() => {
    setSaving(null);
    setRefused(null);
  }, [path]);
  // The write landed (the file moved off the version it was sent from), or the server said no.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `setDraft` writes a store and is not a dependency
  useEffect(() => {
    if (!saving) return;
    if (hash !== saving.base) {
      setSaving(null);
      setDraft(null);
      setRefused(null);
      if (hash) markSeen(me.id, s.sessionId, s.branch, path, hash);
      toast(w.saved(path));
    } else if (errors.length > saving.errors) {
      setSaving(null);
      setRefused(errors[errors.length - 1] ?? null);
    }
  }, [saving, hash, errors, me.id, s.sessionId, s.branch, path, w]);
  const moved = draft !== null && !saving && draft.base !== hash;
  const save = () => {
    if (!draft || !connected) return;
    setRefused(null);
    setSaving({ base: draft.base, errors: errors.length });
    client.send({ type: "write", path, content: draft.text, base: draft.base });
  };

  // What opens a file has read it; a document keeps its marks until they are read (DocumentView).
  useEffect(() => {
    if (past || !hash || typeof content !== "string") return;
    if (read === undefined || view !== "document")
      markSeen(me.id, s.sessionId, s.branch, path, hash);
  }, [past, hash, content, read, view, me.id, s.sessionId, s.branch, path]);

  const link = `${location.origin}${location.pathname}${paths.work(projectId, s.sessionId, { file: path })}`;
  const copyLink = () => {
    navigator.clipboard?.writeText(link).then(
      () => toast(w.linkCopied),
      () => toast(w.linkNotCopied),
    );
  };
  const views = viewsOf(path);
  const editing = draft !== null;
  return (
    <div className="work-body file">
      <div className="file-head">
        <button
          type="button"
          className="btn ghost sm back"
          onClick={() => onAt({ ...at, path: null, view: null })}
        >
          <Icon d={ICONS.back} size={14} />
          {w.files}
        </button>
        <span className="path mono ellipsis" title={path}>
          {path}
        </span>
        <button
          type="button"
          className="btn ghost icon sm"
          aria-label={w.copyLink}
          title={w.copyLink}
          onClick={copyLink}
        >
          <Icon d={COPY} size={14} />
        </button>
      </div>
      <div className="file-bar">
        {views.length > 1 && !editing && (
          <fieldset className="seg" aria-label={w.viewAs}>
            {views.map((v) => (
              <button
                type="button"
                key={v}
                className={view === v ? "on" : ""}
                aria-pressed={view === v}
                onClick={() => onAt({ ...at, view: v })}
              >
                {w.views[v]}
              </button>
            ))}
          </fieldset>
        )}
        <span className="acts">
          {hash && !editing && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => onAt({ ...at, tab: "changes", turn: null, focus: path })}
            >
              {w.seeChanges}
            </button>
          )}
          {canWrite && hash && typeof content === "string" && !editing && (
            <button
              type="button"
              className="btn sm"
              onClick={() => setDraft({ text: content, base: hash })}
            >
              <Icon d={ICONS.pen} size={13} />
              {w.edit}
            </button>
          )}
        </span>
        {change && (
          <span className="meta small">
            {w.lastBy}{" "}
            <span className={change.by.kind === "agent" ? "serif by-agent" : "serif"}>
              {who(change)}
            </span>{" "}
            <span className="tnum">{copy.stream.turn(change.turn)}</span>
          </span>
        )}
      </div>
      {hash === null ? (
        <div className="work-empty">
          <p className="serif">{w.goneTitle(path)}</p>
          <p className="small muted">{past ? w.gonePast : w.goneLine}</p>
          <button
            type="button"
            className="btn sm"
            onClick={() => onAt({ ...at, tab: "changes", turn: null, focus: path })}
          >
            {w.seeChanges}
          </button>
        </div>
      ) : blobs.failed(hash) ? (
        <div className="work-empty" role="alert">
          <p className="small danger">{w.readFailed(path)}</p>
          <button type="button" className="btn sm" onClick={blobs.retry}>
            {w.retry}
          </button>
        </div>
      ) : content === undefined ? (
        <div className="work-wait">
          <Loader kind="shimmer" label={w.reading(path)} rows={5} />
        </div>
      ) : content === null ? (
        <div className="work-empty">
          <p className="serif">{w.notHeldTitle}</p>
          <p className="small muted">{w.notHeldLine}</p>
        </div>
      ) : draft ? (
        <Editor
          path={path}
          draft={draft.text}
          onDraft={(text) => setDraft({ ...draft, text })}
          saving={saving !== null}
          connected={connected}
          refused={refused}
          moved={moved ? (change ? w.movedBy(who(change), change.turn) : w.moved) : null}
          onRebase={() => setDraft({ ...draft, base: hash })}
          onSave={save}
          onCancel={() => {
            setDraft(null);
            setRefused(null);
          }}
        />
      ) : view === "document" ? (
        <DocumentView
          {...props}
          path={path}
          hash={hash}
          content={content}
          was={read !== undefined && read !== hash ? blobs.get(read) : undefined}
          unread={!past && read !== undefined && read !== hash}
          change={change ?? null}
          who={who}
        />
      ) : view === "preview" ? (
        <Preview projectId={projectId} s={s} path={path} html={content} />
      ) : (
        <Source text={content} label={w.sourceOf(path)} />
      )}
    </div>
  );
}

/** A file as its lines, numbered, in mono. */
function Source({ text, label }: { text: string; label: string }) {
  const lines = useMemo(() => linesOf(text), [text]);
  const shown = lines.length > MAX_SOURCE_LINES ? lines.slice(0, MAX_SOURCE_LINES) : lines;
  if (lines.length === 0) return <p className="work-note small muted">{copy.work.emptyFile}</p>;
  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable from the keyboard */}
      <section className="src" aria-label={label} tabIndex={0}>
        <ol className="lines">
          {shown.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a line is its position
            <li key={i}>
              <code>{l || " "}</code>
            </li>
          ))}
        </ol>
      </section>
      {lines.length > shown.length && (
        <p className="work-note small muted">{copy.work.sourceCut(shown.length, lines.length)}</p>
      )}
    </>
  );
}

// ---- the document -----------------------------------------------------------------------------

interface Passage {
  from: number;
  to: number;
}

const unitOf = (node: Node | null): HTMLElement | null => {
  const el = node instanceof HTMLElement ? node : (node?.parentElement ?? null);
  return el?.closest<HTMLElement>("[data-unit]") ?? null;
};

function DocumentView({
  projectId,
  s,
  me,
  past,
  at,
  onAt,
  onClose,
  layout,
  path,
  hash,
  content,
  was,
  unread,
  change,
  who,
  readOnly = false,
}: WorkPanelProps & {
  /** A copy that cannot be changed (a connected document): a passage can be asked about only. */
  readOnly?: boolean;
  path: string;
  hash: string;
  content: string;
  /** The version the reader last read, when it differs: undefined while it loads, null when it is not held. */
  was: string | null | undefined;
  unread: boolean;
  change: FileChange | null;
  who: Who;
}) {
  const w = copy.work;
  const blocks = useMemo(() => parseMarkdown(content, path), [content, path]);
  const added = useMemo(
    () => (unread && typeof was === "string" ? addedLines(was, content) : null),
    [unread, was, content],
  );
  const box = useRef<HTMLDivElement>(null);
  const [passage, setPassage] = useState<Passage | null>(null);
  const [changedUnits, setChangedUnits] = useState(0);

  // The passage a selection covers: the lines of the units it starts and ends in.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = () => {
      timer = null;
      const sel = document.getSelection();
      const root = box.current;
      if (!sel || !root || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) return;
      const a = unitOf(range.startContainer);
      // A selection that ends at the very start of the next unit ends in the one before it.
      const endNode =
        range.endOffset === 0 && range.endContainer !== range.startContainer
          ? (range.endContainer.previousSibling ?? range.endContainer.parentNode)
          : range.endContainer;
      const b = unitOf(endNode) ?? a;
      if (!a || !b) return;
      const from = Math.min(Number(a.dataset.from), Number(b.dataset.from));
      const to = Math.max(Number(a.dataset.to), Number(b.dataset.to));
      if (Number.isFinite(from) && Number.isFinite(to)) setPassage({ from, to });
    };
    const on = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(read, 120);
    };
    document.addEventListener("selectionchange", on);
    return () => {
      document.removeEventListener("selectionchange", on);
      if (timer) clearTimeout(timer);
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version or file drops the passage: its lines are another text's
  useEffect(() => setPassage(null), [hash, path]);

  // Marks: how many units are changed, and which of them have been on screen. Leaving a
  // version whose every changed passage was on screen counts as having read it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the marks are redrawn with the blocks
  useLayoutEffect(() => {
    const root = box.current;
    const marked = root ? Array.from(root.querySelectorAll<HTMLElement>(".changed")) : [];
    setChangedUnits(marked.length);
    if (!root || marked.length === 0 || typeof IntersectionObserver === "undefined") return;
    const left = new Set(marked);
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) left.delete(e.target as HTMLElement);
      },
      { root, threshold: 0.5 },
    );
    for (const el of marked) io.observe(el);
    return () => {
      io.disconnect();
      if (left.size === 0 && !past) markSeen(me.id, s.sessionId, s.branch, path, hash);
    };
  }, [blocks, added, past, me.id, s.sessionId, s.branch, path, hash]);

  // A link to `#heading` inside the document, or `other.md#heading` once that file is open.
  const toAnchor = useCallback((anchor: string) => {
    if (!anchor) return;
    requestAnimationFrame(() => {
      const el = box.current?.querySelector<HTMLElement>(`#${CSS.escape(`md-${slugOf(anchor)}`)}`);
      el?.scrollIntoView({ block: "start" });
      el?.focus({ preventScroll: true });
    });
  }, []);
  const ctx = useMemo(
    () => ({
      added,
      hasFile: (p: string) => p in s.workspace,
      hrefOf: (p: string) => paths.work(projectId, s.sessionId, { file: p }),
      onOpenFile: (p: string, anchor: string) => {
        if (p === path) toAnchor(anchor);
        else onAt({ ...at, tab: "files", path: p, view: null });
      },
    }),
    [added, s.workspace, s.sessionId, projectId, path, at, onAt, toAnchor],
  );

  // The keyboard's way to a passage: arrows walk the units, Shift extends, Enter goes to the actions.
  const anchor = useRef<number | null>(null);
  const bar = useRef<HTMLFieldSetElement>(null);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const root = box.current;
    const here =
      e.target instanceof HTMLElement ? e.target.closest<HTMLElement>("[data-unit]") : null;
    if (!root || !here || e.target !== here) return;
    const units = Array.from(root.querySelectorAll<HTMLElement>("[data-unit]"));
    const i = units.indexOf(here);
    const span = (el: HTMLElement) => ({
      from: Number(el.dataset.from),
      to: Number(el.dataset.to),
    });
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const next = units[i + (e.key === "ArrowDown" ? 1 : -1)];
      if (!next) return;
      e.preventDefault();
      next.focus();
      const now = span(next);
      if (e.shiftKey) {
        const start = anchor.current ?? span(here).from;
        anchor.current = start;
        const first = units.find((u) => span(u).from === start) ?? here;
        setPassage({
          from: Math.min(span(first).from, now.from),
          to: Math.max(span(first).to, now.to),
        });
      } else {
        anchor.current = now.from;
        setPassage(now);
      }
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setPassage((p) => p ?? span(here));
      requestAnimationFrame(() => bar.current?.querySelector<HTMLElement>("button")?.focus());
    } else if (e.key === "Escape" && passage) {
      e.preventDefault();
      e.stopPropagation();
      setPassage(null);
    }
  };

  const lines = useMemo(() => linesOf(content), [content]);
  const steer = (intent: "ask" | "change") => {
    if (!passage) return;
    const text = lines.slice(passage.from - 1, passage.to).join("\n");
    compose({
      text: passageRef({ intent, path, from: passage.from, to: passage.to, text }),
      scope: scopeOfPath(path),
    });
    document.getSelection()?.removeAllRanges();
    setPassage(null);
    // Over the stream the composer is under the sheet: put the sheet away so it can be typed in.
    if (layout.mode === "sheet") onClose();
  };
  // One tab stop for the document: the first unit; the arrows reach the rest.
  // biome-ignore lint/correctness/useExhaustiveDependencies: redone when the document is redrawn
  useLayoutEffect(() => {
    const first = box.current?.querySelector<HTMLElement>("[data-unit]");
    if (first) first.tabIndex = 0;
  }, [blocks, added]);

  return (
    <>
      {unread && (
        <p className="doc-news small" role="status">
          <i className="dot xs unread" aria-hidden="true" />
          <span className="grow">
            {was === null
              ? w.changedNotHeld
              : w.changedSince(changedUnits, change ? who(change) : null, change?.turn ?? null)}
          </span>
          {changedUnits > 0 && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => {
                const first = box.current?.querySelector<HTMLElement>(".changed");
                first?.scrollIntoView({ block: "center" });
                first?.focus({ preventScroll: true });
              }}
            >
              {w.showChanged}
            </button>
          )}
          <button
            type="button"
            className="btn sm"
            onClick={() => markSeen(me.id, s.sessionId, s.branch, path, hash)}
          >
            {w.markRead}
          </button>
        </p>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the arrows walk the document's units; each unit is the focus target */}
      <div className="doc" ref={box} onKeyDown={onKeyDown}>
        <article className="md" aria-label={w.documentOf(path)}>
          {blocks.length === 0 ? (
            <p className="muted">{w.emptyFile}</p>
          ) : (
            <MarkdownView blocks={blocks} ctx={ctx} />
          )}
        </article>
      </div>
      {passage && !past ? (
        <fieldset className="passage" ref={bar} aria-label={w.passageLabel}>
          <span className="where tnum">{w.linesOf(passage.from, passage.to)}</span>
          <button type="button" className="btn sm" onClick={() => steer("ask")}>
            {w.ask}
          </button>
          {!readOnly && (
            <button type="button" className="btn primary sm" onClick={() => steer("change")}>
              {w.change}
            </button>
          )}
          <button
            type="button"
            className="btn ghost icon sm"
            aria-label={w.clearPassage}
            onClick={() => {
              document.getSelection()?.removeAllRanges();
              setPassage(null);
            }}
          >
            <Icon d={ICONS.close} size={13} />
          </button>
        </fieldset>
      ) : (
        <p className="work-foot small faint">
          {past ? w.docFootPast : readOnly ? copy.gaps.connected.docFoot : w.docFoot}
        </p>
      )}
    </>
  );
}

// ---- a person's edit --------------------------------------------------------------------------

function Editor({
  path,
  draft,
  onDraft,
  saving,
  connected,
  refused,
  moved,
  onRebase,
  onSave,
  onCancel,
}: {
  path: string;
  draft: string;
  onDraft: (text: string) => void;
  saving: boolean;
  connected: boolean;
  refused: string | null;
  /** The file changed under the edit: who did it, in words; null while it has not. */
  moved: string | null;
  onRebase: () => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const w = copy.work;
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ta.current?.focus({ preventScroll: true }), []);
  const tooLong = draft.length > MAX_EDIT_CHARS;
  return (
    <form
      className="editor"
      aria-label={w.editing(path)}
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      {moved && (
        <div className="doc-news small" role="alert">
          <span className="grow">
            {moved} {w.movedLine}
          </span>
          <button type="button" className="btn sm" onClick={onRebase}>
            {w.keepMine}
          </button>
        </div>
      )}
      <textarea
        ref={ta}
        className="mono"
        aria-label={w.editing(path)}
        spellCheck={fileKind(path) === "document"}
        value={draft}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            onSave();
          }
          // Escape in the middle of an edit closes nothing: Cancel is the way out.
          if (e.key === "Escape") e.preventDefault();
        }}
      />
      {refused && (
        <p className="small danger" role="alert">
          {refused}
        </p>
      )}
      {tooLong && (
        <p className="small danger" role="alert">
          {w.tooLong(MAX_EDIT_CHARS)}
        </p>
      )}
      <div className="acts">
        <span className="small faint grow">{connected ? w.editFoot : w.editOffline}</span>
        <button type="button" className="btn ghost sm" onClick={onCancel} disabled={saving}>
          {w.cancel}
        </button>
        <button
          type="submit"
          className="btn primary sm"
          disabled={saving || !connected || tooLong || moved !== null}
        >
          {saving ? w.saving : w.save}
        </button>
      </div>
    </form>
  );
}

// ---- the preview ------------------------------------------------------------------------------

function Preview({
  projectId,
  s,
  path,
  html,
}: {
  projectId: string;
  s: SessionState;
  path: string;
  html: string;
}) {
  const w = copy.work;
  const needs = useMemo(() => previewNeeds(path, html), [path, html]);
  const hashes = needs.map((p) => s.workspace[p] ?? null);
  const blobs = useBlobs(projectId, s.sessionId, hashes);
  const waiting = needs.some((p) => {
    const h = s.workspace[p];
    return h !== undefined && blobs.get(h) === undefined && !blobs.failed(h);
  });
  const built = useMemo(
    () =>
      waiting
        ? null
        : previewDocument(path, html, (p) => {
            const h = s.workspace[p];
            const c = h === undefined ? null : blobs.get(h);
            return typeof c === "string" ? c : null;
          }),
    [waiting, path, html, s.workspace, blobs],
  );
  // A frame loads once for a srcdoc. A second load is the page leaving: the frame is put away.
  const [round, setRound] = useState(0);
  const [left, setLeft] = useState(false);
  const loads = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page or a reload starts the count again
  useEffect(() => {
    loads.current = 0;
    setLeft(false);
  }, [built?.srcdoc, round]);
  return (
    <div className="preview">
      <p className="preview-note small" role="note">
        <span className="pill">{w.staticPreview}</span>
        <span className="grow">{w.previewLine}</span>
        <button type="button" className="btn ghost sm" onClick={() => setRound((n) => n + 1)}>
          {w.reload}
        </button>
      </p>
      {built && built.missing.length > 0 && (
        <p className="small muted preview-missing">
          {w.notLoaded}
          {built.missing.map((m) => (
            <code key={m}>{m}</code>
          ))}
        </p>
      )}
      {!built ? (
        <div className="work-wait">
          <Loader kind="shimmer" label={w.reading(path)} rows={4} />
        </div>
      ) : left ? (
        <div className="work-empty">
          <p className="small muted">{w.pageLeft}</p>
          <button type="button" className="btn sm" onClick={() => setRound((n) => n + 1)}>
            {w.reload}
          </button>
        </div>
      ) : (
        <iframe
          key={round}
          title={w.previewOf(path)}
          sandbox={PREVIEW_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={built.srcdoc}
          onLoad={() => {
            loads.current += 1;
            if (loads.current > 1) setLeft(true);
          }}
        />
      )}
    </div>
  );
}

// ---- Changes ----------------------------------------------------------------------------------

function Changes({
  projectId,
  s,
  at,
  onAt,
  history,
  who,
  past,
}: WorkPanelProps & { history: FileChange[]; who: Who }) {
  const w = copy.work;
  const turns = useMemo(() => turnsWithChanges(history), [history]);
  const turn = at.turn !== null && turns.some((t) => t.turn === at.turn) ? at.turn : null;
  const groups = useMemo(() => changesIn(history, turn), [history, turn]);
  // Which files are folded shut; with many files only the first few start open.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const openByDefault = (i: number, path: string) =>
    groups.length <= 6 || i < 3 || path === at.focus;
  const isOpen = (i: number, path: string) => openByDefault(i, path) !== toggled.has(path);
  const hashes = groups.flatMap((g, i) =>
    isOpen(i, g.net.path) ? [g.net.before, g.net.after] : [],
  );
  const blobs = useBlobs(projectId, s.sessionId, hashes);
  const list = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: brought into view once per ask
  useEffect(() => {
    if (!at.focus) return;
    const el = list.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(at.focus)}"]`);
    el?.scrollIntoView({ block: "start" });
  }, [at.focus, turn]);
  const diffOf = (g: ChangeGroup) => {
    const a = blobs.get(g.net.before);
    const b = blobs.get(g.net.after);
    return a === undefined || b === undefined ? null : lineDiff(a, b);
  };
  return (
    <div className="work-body changes" ref={list}>
      <div className="changes-bar">
        <label className="small muted" htmlFor="work-span">
          {w.span}
        </label>
        <select
          id="work-span"
          className="select sm"
          value={turn === null ? "all" : String(turn)}
          onChange={(e) =>
            onAt({
              ...at,
              turn: e.target.value === "all" ? null : Number(e.target.value),
              focus: null,
            })
          }
        >
          <option value="all">{w.wholeSession}</option>
          {turns.map((t) => (
            <option key={t.turn} value={t.turn}>
              {w.turnOption(t.turn, t.files)}
            </option>
          ))}
        </select>
        <span className="small faint grow">{w.changedFiles(groups.length)}</span>
      </div>
      {groups.length === 0 && (
        <div className="work-empty">
          <p className="serif">{w.noChangesTitle}</p>
          <p className="small muted">{past ? w.noChangesPast : w.noChangesLine}</p>
        </div>
      )}
      {groups.map((g, i) => {
        const open = isOpen(i, g.net.path);
        const d = open ? diffOf(g) : null;
        const c = g.net;
        const state = c.before === null ? w.added : c.after === null ? w.deleted : null;
        return (
          <section
            className="change"
            key={c.path}
            data-path={c.path}
            aria-label={w.changeOf(c.path)}
          >
            <button
              type="button"
              className="change-head"
              aria-expanded={open}
              onClick={() =>
                setToggled((prev) => {
                  const next = new Set(prev);
                  if (next.has(c.path)) next.delete(c.path);
                  else next.add(c.path);
                  return next;
                })
              }
            >
              <Icon d={ICONS.chevron} size={11} className={`chev${open ? " open" : ""}`} />
              <span className="path mono ellipsis">{c.path}</span>
              {state && <span className="pill">{state}</span>}
              {d && !d.tooLarge && (
                <span
                  className="counts tnum"
                  role="img"
                  aria-label={w.countsLabel(d.plus, d.minus)}
                >
                  <b className="plus">+{d.plus}</b> <b className="minus">−{d.minus}</b>
                </span>
              )}
            </button>
            <p className="cause small">
              <span className={c.by.kind === "agent" ? "serif by-agent" : "serif"}>{who(c)}</span>
              <span className="mono">
                {turn === null && g.changes.length > 1
                  ? w.overTurns(g.changes.length, c.turn)
                  : copy.stream.turn(c.turn)}
              </span>
              <Cause c={c} s={s} />
            </p>
            {open &&
              (d === null ? (
                blobs.failed(c.before) || blobs.failed(c.after) ? (
                  <p className="small danger diff-note" role="alert">
                    {w.readFailed(c.path)}{" "}
                    <button type="button" className="linkish" onClick={blobs.retry}>
                      {w.retry}
                    </button>
                  </p>
                ) : (
                  <div className="work-wait">
                    <Loader kind="shimmer" label={w.reading(c.path)} rows={3} />
                  </div>
                )
              ) : blobs.get(c.before) === null && c.before !== null ? (
                <p className="small muted diff-note">{w.notHeldLine}</p>
              ) : blobs.get(c.after) === null && c.after !== null ? (
                <p className="small muted diff-note">{w.notHeldLine}</p>
              ) : d.tooLarge ? (
                <p className="small muted diff-note">{w.tooLarge(d.minus, d.plus)}</p>
              ) : d.hunks.length === 0 ? (
                <p className="small muted diff-note">{w.sameText}</p>
              ) : (
                <Diff hunks={d.hunks} label={w.diffOf(c.path)} />
              ))}
            {open && c.after !== null && (
              <p className="diff-foot small">
                <button
                  type="button"
                  className="linkish"
                  onClick={() => onAt({ ...at, tab: "files", path: c.path, view: null })}
                >
                  {w.openFile}
                </button>
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** What a change came from: the plan step it was written under, or the direction the turn started from. */
function Cause({ c, s }: { c: FileChange; s: SessionState }): ReactNode {
  const w = copy.work;
  const name = (id: string) => s.participants[id]?.actor.name ?? id;
  if (c.via === "merge") return <span className="why">{w.fromBranch(c.source ?? "")}</span>;
  if (c.step)
    return (
      <span className="why">
        {w.fromStep(c.step.index + 1, c.step.of)} <i>{c.step.title}</i>
      </span>
    );
  if (c.directive)
    return (
      <span className="why">
        {w.fromDirection(name(c.directive.author))} <i>{firstLine(c.directive.text)}</i>
      </span>
    );
  return c.by.kind === "human" ? <span className="why">{w.ownEdit}</span> : null;
}

/** A direction in a line: what the person asked, not the passage they quoted in front of it. */
const firstLine = (text: string) => {
  const said = parsePassageRef(text)?.note || text;
  const line = said.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 90 ? `${line.slice(0, 87)}…` : line;
};

/** A unified diff: both line numbers, the sign, the text; a rule between hunks. */
function Diff({ hunks, label }: { hunks: DiffHunk[]; label: string }) {
  const w = copy.work;
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable from the keyboard
    <section className="diff" aria-label={label} tabIndex={0}>
      <table>
        <caption className="sr-only">{label}</caption>
        <tbody>
          {hunks.map((h) => (
            <HunkRows key={`${h.aStart}:${h.bStart}`} h={h} word={w} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function HunkRows({ h, word }: { h: DiffHunk; word: typeof copy.work }) {
  return (
    <>
      <tr className="hunk">
        <td colSpan={4} className="mono">
          {word.hunk(h.aStart, h.aLines, h.bStart, h.bLines)}
        </td>
      </tr>
      {h.lines.map((l) => (
        <tr key={`${l.kind}:${l.a ?? ""}:${l.b ?? ""}`} className={l.kind}>
          <td className="no mono">{l.a ?? ""}</td>
          <td className="no mono">{l.b ?? ""}</td>
          <td className="sign mono">
            {l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}
            {l.kind !== "same" && (
              <span className="sr-only">
                {l.kind === "add" ? word.lineAdded : word.lineRemoved}
              </span>
            )}
          </td>
          <td className="text">
            <code>{l.text || " "}</code>
          </td>
        </tr>
      ))}
    </>
  );
}
