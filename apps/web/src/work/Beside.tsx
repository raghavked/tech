/**
 * The Work panel's rows and faces for what is not a workspace file (beside.ts): the documents
 * the agent read through a connector, and the code the model provider ran in its own sandbox.
 * A connected document is read-only: it is what the connector returned, not the document's
 * own editor, and the view says so.
 */
import { linesOf } from "@henosis/kernel";
import type { ReactNode } from "react";
import { copy } from "../copy.js";
import { ago } from "../inbox.js";
import { ICONS, Icon, Loader } from "../ui.js";
import {
  type CodeRun,
  type ConnectedDoc,
  type ConnectedRow,
  codePath,
  connectedPath,
  providerWord,
  safeLink,
  useConnected,
} from "./beside.js";

const c = copy.gaps;

/** "6 min ago" from an ISO time; empty when it does not read as one. */
function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : ago(at);
}

/** The two lists under the file tree. Nothing is drawn for a list that is empty. */
export function BesideLists({
  connected,
  runs,
  onOpen,
}: {
  connected: readonly ConnectedRow[];
  runs: readonly CodeRun[];
  onOpen: (path: string) => void;
}) {
  if (connected.length === 0 && runs.length === 0) return null;
  return (
    <>
      {connected.length > 0 && (
        <section className="beside" aria-labelledby="beside-connected">
          <h3 id="beside-connected">{c.connected.title}</h3>
          <ul className="tree">
            {connected.map((d) => (
              <li key={d.hash}>
                <button
                  type="button"
                  className="trow file"
                  aria-label={c.connected.row(d.title, d.connector, when(d.at))}
                  onClick={() => onOpen(connectedPath(d.hash))}
                >
                  <Icon d={ICONS.brief} size={14} />
                  <span className="name">{d.title}</span>
                  <span className="by">
                    <span>{d.connector}</span>
                    <span className="tnum turn">{when(d.at)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="work-foot small faint">{c.connected.foot}</p>
        </section>
      )}
      {runs.length > 0 && (
        <section className="beside" aria-labelledby="beside-code">
          <h3 id="beside-code">{c.code.listTitle}</h3>
          <ul className="tree">
            {runs.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  className="trow file"
                  aria-label={c.code.row(firstLine(r.code), copy.stream.turn(r.turn), stateWord(r))}
                  onClick={() => onOpen(codePath(r.id))}
                >
                  <Icon d={ICONS.terminal} size={14} />
                  <span className="name mono">{firstLine(r.code)}</span>
                  <span className="by">
                    <span>{stateWord(r)}</span>
                    <span className="tnum turn">{copy.stream.turn(r.turn)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="work-foot small faint">{c.code.listFoot}</p>
        </section>
      )}
    </>
  );
}

const firstLine = (code: string) => code.split("\n")[0]?.slice(0, 120) || c.code.noCode;
const stateWord = (r: CodeRun) =>
  r.ok === null ? c.code.state.waiting : r.ok ? c.code.state.ran : c.code.state.failed;

function Head({ title, mono, onBack }: { title: string; mono?: boolean; onBack: () => void }) {
  return (
    <div className="file-head">
      <button type="button" className="btn ghost sm back" onClick={onBack}>
        <Icon d={ICONS.back} size={14} />
        {copy.work.files}
      </button>
      <span className={`path ellipsis${mono ? " mono" : ""}`} title={title}>
        {title}
      </span>
    </div>
  );
}

/**
 * One connected document: its title, where it came from and when, and the text the connector
 * returned, drawn by `children` the way the panel draws a document.
 */
export function ConnectedFace({
  projectId,
  sessionId,
  hash,
  row,
  onBack,
  children,
}: {
  projectId: string;
  sessionId: string;
  hash: string;
  /** What the log says of it; null when this person's log does not name it. */
  row: ConnectedRow | null;
  onBack: () => void;
  children: (doc: ConnectedDoc) => ReactNode;
}) {
  const read = useConnected(projectId, sessionId, hash);
  const title = read.state === "ready" ? read.doc.title : (row?.title ?? c.connected.untitled);
  return (
    <div className="work-body file connected">
      <Head title={title} onBack={onBack} />
      {read.state === "loading" ? (
        <p className="work-wait small muted">
          <Loader kind="orbit" label={c.connected.reading} />
          {c.connected.reading}
        </p>
      ) : read.state === "missing" ? (
        <p className="work-note small" role="status">
          {c.connected.missing}
        </p>
      ) : read.state === "failed" ? (
        <p className="work-note small row">
          <span className="danger" role="alert">
            {c.connected.failed}
          </span>
          <button type="button" className="btn sm" onClick={read.retry}>
            {c.connected.retry}
          </button>
        </p>
      ) : (
        <>
          <ConnectedMeta doc={read.doc} />
          {children(read.doc)}
        </>
      )}
    </div>
  );
}

function ConnectedMeta({ doc }: { doc: ConnectedDoc }) {
  const link = safeLink(doc.uri);
  return (
    <div className="beside-meta small">
      <p>
        {c.connected.notice(doc.connector, when(doc.at))}
        {doc.personal ? ` ${c.connected.personal}` : ""}
      </p>
      {doc.cut && <p role="status">{c.connected.cut(doc.text.length, doc.chars)}</p>}
      <p className="beside-source">
        {link ? (
          <a href={link} target="_blank" rel="noreferrer noopener">
            {c.connected.source}
          </a>
        ) : doc.uri ? (
          <span className="mono">{doc.uri}</span>
        ) : (
          <span className="muted">{c.connected.noSource}</span>
        )}
      </p>
    </div>
  );
}

/** One code run: where it ran, the code, and what it printed. */
export function CodeRunFace({ run, onBack }: { run: CodeRun | null; onBack: () => void }) {
  if (!run)
    return (
      <div className="work-body file">
        <Head title={c.code.listTitle} onBack={onBack} />
        <p className="work-note small" role="status">
          {c.code.missing}
        </p>
      </div>
    );
  const where = providerWord(run.provider);
  return (
    <div className="work-body file coderun">
      <Head title={firstLine(run.code)} mono onBack={onBack} />
      <div className="beside-meta small">
        <p>{c.code.notice(where, copy.stream.turn(run.turn))}</p>
      </div>
      <div className="beside-scroll">
        <h4>{c.code.codeTitle}</h4>
        <Mono text={run.code} label={c.code.codeTitle} />
        <h4>
          {c.code.outputTitle}
          <span className={`pill${run.ok === false ? " danger" : ""}`}>{stateWord(run)}</span>
        </h4>
        {run.ok === null ? (
          <p className="small muted">{c.code.waiting}</p>
        ) : (
          <Mono text={run.output} label={c.code.outputTitle} />
        )}
      </div>
      <p className="work-foot small faint">{c.code.foot}</p>
    </div>
  );
}

function Mono({ text, label }: { text: string; label: string }) {
  const lines = linesOf(text);
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable from the keyboard
    <section className="beside-code" aria-label={label} tabIndex={0}>
      <pre>
        <code>{lines.length ? lines.join("\n") : " "}</code>
      </pre>
    </section>
  );
}
