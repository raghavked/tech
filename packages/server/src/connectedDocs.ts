/**
 * A connected document beside the chat (docs/23_work_panel.md, "A connected document").
 *
 * When a connector's answer carries a document (packages/runner/src/connected.ts says what
 * counts as one), its text is kept the way a file's content is: in the session's blobs, by
 * hash, which on a database is the store and not this server's disk. The log's result names
 * the document (`documents` on `agent.tool.completed`: title, source link, hash, size, when).
 * What the model was handed is in the result's `output` as it always was, cut at 20,000
 * characters; the document is kept whole here, up to `CONNECTED_DOC_LIMIT`.
 *
 *   GET /api/projects/:project/sessions/:session/connected/:hash  -> { document: ConnectedView }
 *
 * WHO MAY READ ONE
 *
 *   The person must have the connector it came from, by the same rule that decides whether an
 *   agent may use it in front of them (`ConnectorRegistry.has`): any member for a workspace
 *   connector, the owner and the people it is shared with for a personal one. To anyone else
 *   the document does not exist: the route answers 404, and the log they are sent has no
 *   mention of it (`viewEvents` in connectors.ts takes `documents` off the result). The route
 *   sits under a session of a project, so a person outside the workspace, a person off a
 *   private session's list and a person who has not signed in get what every such route gives.
 *
 * It is a view of what the connector returned when the agent read it. It is not the
 * document's own editor, it does not follow the document afterwards, and it cannot be edited.
 */
import { type BlobStore, KernelError, type Session } from "@henosis/kernel";
import type { ConnectedDocument, ConnectorRef } from "@henosis/protocol";
import type { CarriedDocument } from "@henosis/runner";
import type { ProjectHost } from "./projectHost.js";

/** How much of a document's text is kept, in characters: what a file edited in the panel holds. */
export const CONNECTED_DOC_LIMIT = 120_000;

/** Keep the text of each carried document in a session's blobs; the records name it by hash. */
export function keepDocuments(
  store: BlobStore,
  docs: readonly CarriedDocument[],
  now: Date,
): ConnectedDocument[] {
  const at = now.toISOString();
  return docs.map((d) => ({
    title: d.title.slice(0, 200),
    uri: d.uri.slice(0, 2000),
    hash: store.put(d.text.slice(0, CONNECTED_DOC_LIMIT)),
    chars: d.text.length,
    cut: d.text.length > CONNECTED_DOC_LIMIT,
    at,
  }));
}

/** A connected document as the panel shows it. */
export interface ConnectedView extends ConnectedDocument {
  /** The connector it came from, as a person names it ("Ana's Drive"). */
  connector: string;
  /** Whether the connector is a person's own; a workspace connector is every member's. */
  personal: boolean;
  /** The text the connector returned, as kept. */
  text: string;
}

/** Every time a session's log names a document by this hash, with the connector it came from. */
export function connectedIn(
  session: Session,
  hash: string,
): { doc: ConnectedDocument; connector: ConnectorRef }[] {
  const out: { doc: ConnectedDocument; connector: ConnectorRef }[] = [];
  for (const branch of session.branches())
    for (const e of session.log.ownEvents(branch)) {
      if (e.kind !== "agent.tool.completed") continue;
      const { connector, documents } = e.payload.result;
      if (!connector || !documents) continue;
      for (const doc of documents) if (doc.hash === hash) out.push({ doc, connector });
    }
  return out;
}

export interface ConnectedApiSource {
  project: (projectId: string) => ProjectHost;
  /** Whether the person asking has a connector (connectors.ts `has`), in the project's workspace. */
  has: (projectId: string, ref: ConnectorRef) => boolean;
}

const CONNECTED = /^\/api\/projects\/([^/]+)\/sessions\/([^/]+)\/connected\/([0-9a-f]{64})$/;
const NO_DOCUMENT = "That document does not exist.";

/** Handle the connected-document route; false when `url` is not it. */
export function handleConnectedApi(
  url: URL,
  src: ConnectedApiSource,
  json: (code: number, body: unknown) => boolean,
): boolean {
  const m = url.pathname.match(CONNECTED);
  if (!m) return false;
  const [, projectId, sessionId, hash] = m as unknown as [string, string, string, string];
  const project = decodeURIComponent(projectId);
  // A session is read through its own project: the same id under another project is not found.
  const host = src.project(project).open(decodeURIComponent(sessionId));
  if (!host) throw new KernelError("not_found", `unknown session ${sessionId}`);
  // The newest reading the person may see; a document they have no connector for is no document.
  const mine = connectedIn(host.session, hash).filter((x) => src.has(project, x.connector));
  const hit = mine[mine.length - 1];
  const text = hit ? (host.session.store.get(hash) ?? null) : null;
  if (!hit || text === null) return json(404, { error: NO_DOCUMENT });
  const document: ConnectedView = {
    ...hit.doc,
    connector: hit.connector.label,
    personal: hit.connector.owner !== null,
    text,
  };
  return json(200, { document });
}
