/**
 * The project page's Work section (docs/23_work_panel.md): every file and document the
 * project's sessions produced, each with the session that last wrote it, by whom and when,
 * and the two ways back: Open (the session with the Work panel on that file) and Resume (the
 * session with the recap line up and the cursor in the composer).
 *
 * Read from `GET /api/projects/:project/work` (packages/server/src/workApi.ts), which answers
 * only to a person in the project's workspace.
 */
import type { ChangeAuthor, FileKind, ResumeFacts, SessionStatus } from "@henosis/kernel";
import { useState } from "react";
import { getJson, useFetch } from "../api.js";
import { copy } from "../copy.js";
import { paths } from "../router.js";
import { ICONS, Icon, Loader } from "../ui.js";

interface WorkFile {
  path: string;
  kind: FileKind;
  sessionId: string;
  title: string;
  hash: string;
  by: ChangeAuthor;
  turn: number;
  seq: number;
  at: number | null;
}

interface WorkSession {
  sessionId: string;
  title: string;
  ownerId: string | null;
  ownerName: string | null;
  status: SessionStatus;
  resume: ResumeFacts;
}

interface ProjectWorkAnswer {
  files: WorkFile[];
  sessions: WorkSession[];
  at: number;
}

/** How many rows show before "Show all". */
const FIRST = 8;

export function ProjectWork({
  projectId,
  seq,
}: {
  projectId: string;
  /** The project ledger's seq: the list is read again when the project moves. */
  seq: number;
}) {
  const w = copy.work.project;
  const work = useFetch(
    () => getJson<ProjectWorkAnswer>(`/api/projects/${encodeURIComponent(projectId)}/work`),
    `${projectId}:work:${seq}`,
  );
  const [all, setAll] = useState(false);
  const files = work.data?.files ?? [];
  const sessions = new Map((work.data?.sessions ?? []).map((s) => [s.sessionId, s]));
  const shown = all ? files : files.slice(0, FIRST);
  const withFiles = new Set(files.map((f) => f.sessionId)).size;
  const who = (f: WorkFile) =>
    f.by.kind === "agent"
      ? copy.team.agentOf(sessions.get(f.sessionId)?.ownerName ?? f.title)
      : f.by.name;
  return (
    <section className="group pwork" aria-label={w.title}>
      <div className="row group-head">
        <h2 className="grow">
          {w.title}
          {work.data && files.length > 0 && (
            <span className="count-word">{w.count(files.length, withFiles)}</span>
          )}
        </h2>
      </div>
      {!work.data && !work.error && <Loader kind="shimmer" label={copy.loading} rows={2} />}
      {work.error && !work.data && (
        <p className="small danger" role="alert">
          {w.loadFailed}{" "}
          <button type="button" className="linkish" onClick={work.reload}>
            {copy.work.retry}
          </button>
        </p>
      )}
      {work.data && files.length === 0 && (
        <p className="small muted lead">
          <b>{w.empty}</b> {w.emptyLine}
        </p>
      )}
      {files.length > 0 && (
        <>
          <p className="small muted lead">{w.line}</p>
          <div className="rows">
            {shown.map((f) => {
              const session = sessions.get(f.sessionId);
              const age = f.at !== null && work.data ? w.ago(work.data.at - f.at) : null;
              return (
                <div className="prow" key={`${f.sessionId}:${f.path}`}>
                  <span className="what">
                    <Icon d={f.kind === "document" ? ICONS.brief : ICONS.file} size={15} />
                    <span className="path mono" title={f.path}>
                      {f.path}
                    </span>
                    <span className="pill">{w.kinds[f.kind] ?? f.kind}</span>
                  </span>
                  <span className="from">
                    <span className="serif">{f.title}</span>
                    <span className="s">
                      {w.by(who(f), f.turn)}
                      {" · "}
                      <span className="mono" title={w.agoTitle}>
                        {age ?? w.noTime}
                      </span>
                    </span>
                  </span>
                  <span className="acts">
                    <a
                      className="btn sm"
                      href={paths.work(projectId, f.sessionId, { file: f.path })}
                      aria-label={w.openLabel(f.path, f.title)}
                    >
                      {w.open}
                    </a>
                    <a
                      className="btn ghost sm"
                      href={paths.work(projectId, f.sessionId, { file: f.path, resume: true })}
                      aria-label={w.resumeLabel(f.title)}
                      title={
                        session
                          ? copy.work.recap({ ...session.resume, status: session.resume.status })
                          : undefined
                      }
                    >
                      {w.resume}
                    </a>
                  </span>
                </div>
              );
            })}
          </div>
          {files.length > FIRST && (
            <button type="button" className="btn ghost sm more" onClick={() => setAll((v) => !v)}>
              {all ? w.showFewer : w.showAll(files.length)}
            </button>
          )}
        </>
      )}
    </section>
  );
}
