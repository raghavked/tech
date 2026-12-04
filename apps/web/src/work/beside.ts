/**
 * What sits beside a session's own files in the Work panel (docs/23_work_panel.md): the
 * documents the agent read through a connector, and the code the model provider ran in its own
 * sandbox. Both are read from the events the browser already holds:
 *
 *   - a connected document is named by a connector's result (`documents` on
 *     `agent.tool.completed`); its text is asked of the server by hash, and the server answers
 *     only a person who has that connector. A person without it is never sent the result's
 *     `documents` at all, so the list is empty for them and nothing here has to hide anything;
 *   - a code run is a call named `provider.code` with its result.
 *
 * Neither is a file of the workspace. In the panel's address they are told apart by a path no
 * workspace file can have (a workspace path never starts with a slash).
 */
import type { SessionEvent } from "@henosis/protocol";
import { useEffect, useState } from "react";
import { getJson, HttpError } from "../api.js";
import { copy } from "../copy.js";

export const CONNECTED_PREFIX = "/connected/";
export const CODE_PREFIX = "/code/";
/** The name a provider's execution is recorded under (packages/runner/src/providerCode.ts). */
export const PROVIDER_CODE_TOOL = "provider.code";

export interface ConnectedRow {
  hash: string;
  title: string;
  /** The source link as the connector gave it; empty when it gave none. */
  uri: string;
  chars: number;
  cut: boolean;
  /** When the connector answered (ISO). */
  at: string;
  /** The connector as a person names it ("Ana's Drive"). */
  connector: string;
  personal: boolean;
  turn: number;
  seq: number;
}

export interface CodeRun {
  id: string;
  provider: string;
  code: string;
  /** Null while the provider has not handed the output back. */
  ok: boolean | null;
  output: string;
  turn: number;
  seq: number;
}

/** A provider as a sentence names it ("Anthropic", "the demo stand-in"). */
export function providerWord(provider: string): string {
  const known = copy.gaps.code.providers;
  return known[provider as keyof typeof known] ?? (provider || known.other);
}

export const connectedPath = (hash: string) => `${CONNECTED_PREFIX}${hash}`;
export const codePath = (id: string) => `${CODE_PREFIX}${encodeURIComponent(id)}`;

/** What a panel path names beside the workspace's files, or null for a file. */
export function besideOf(path: string | null): { kind: "connected" | "code"; id: string } | null {
  if (!path) return null;
  if (path.startsWith(CONNECTED_PREFIX))
    return { kind: "connected", id: path.slice(CONNECTED_PREFIX.length) };
  if (path.startsWith(CODE_PREFIX))
    return { kind: "code", id: decodeURIComponent(path.slice(CODE_PREFIX.length)) };
  return null;
}

/** The documents the agent read through connectors, newest first; one row per text. */
export function connectedRows(events: readonly SessionEvent[]): ConnectedRow[] {
  const byHash = new Map<string, ConnectedRow>();
  for (const e of events) {
    if (e.kind !== "agent.tool.completed") continue;
    const { connector, documents } = e.payload.result;
    if (!connector || !documents) continue;
    for (const d of documents)
      byHash.set(d.hash, {
        hash: d.hash,
        title: d.title,
        uri: d.uri,
        chars: d.chars,
        cut: d.cut,
        at: d.at,
        connector: connector.label,
        personal: connector.owner !== null,
        turn: e.payload.turn,
        seq: e.seq,
      });
  }
  return [...byHash.values()].sort((a, b) => b.seq - a.seq);
}

/** The code the provider ran, oldest first. */
export function codeRuns(events: readonly SessionEvent[]): CodeRun[] {
  const out: CodeRun[] = [];
  const byId = new Map<string, CodeRun>();
  for (const e of events) {
    if (e.kind === "agent.tool.requested" && e.payload.call.name === PROVIDER_CODE_TOOL) {
      const a = e.payload.call.args;
      const run: CodeRun = {
        id: e.payload.call.id,
        provider: typeof a.provider === "string" ? a.provider : "",
        code: typeof a.code === "string" ? a.code : "",
        ok: null,
        output: "",
        turn: e.payload.turn,
        seq: e.seq,
      };
      byId.set(run.id, run);
      out.push(run);
    } else if (e.kind === "agent.tool.completed") {
      const run = byId.get(e.payload.result.callId);
      if (!run) continue;
      run.ok = e.payload.result.ok;
      run.output = e.payload.result.output;
    }
  }
  return out;
}

/** A source link a person may follow: an http or https address, and nothing else. */
export function safeLink(uri: string): string | null {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/** A connected document as the server answers it (packages/server/src/connectedDocs.ts). */
export interface ConnectedDoc {
  title: string;
  uri: string;
  hash: string;
  chars: number;
  cut: boolean;
  at: string;
  connector: string;
  personal: boolean;
  text: string;
}

export type ConnectedRead =
  | { state: "loading" }
  | { state: "ready"; doc: ConnectedDoc }
  /** `missing`: it does not exist for this person. `failed`: the server did not answer. */
  | { state: "missing" }
  | { state: "failed" };

const held = new Map<string, ConnectedDoc>();

/** One connected document's text, asked once and kept: a hash never means another text. */
export function useConnected(
  projectId: string,
  sessionId: string,
  hash: string,
): ConnectedRead & { retry: () => void } {
  const key = `${projectId}/${sessionId}/${hash}`;
  const [tries, setTries] = useState(0);
  const [read, setRead] = useState<ConnectedRead>(() => {
    const doc = held.get(key);
    return doc ? { state: "ready", doc } : { state: "loading" };
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tries` asks again
  useEffect(() => {
    const doc = held.get(key);
    if (doc) {
      setRead({ state: "ready", doc });
      return;
    }
    let live = true;
    setRead({ state: "loading" });
    const enc = encodeURIComponent;
    getJson<{ document: ConnectedDoc }>(
      `/api/projects/${enc(projectId)}/sessions/${enc(sessionId)}/connected/${enc(hash)}`,
    )
      .then((r) => {
        held.set(key, r.document);
        if (live) setRead({ state: "ready", doc: r.document });
      })
      .catch((err: unknown) => {
        if (!live) return;
        setRead({ state: err instanceof HttpError && err.status === 404 ? "missing" : "failed" });
      });
    return () => {
      live = false;
    };
  }, [key, tries]);
  return { ...read, retry: () => setTries((n) => n + 1) };
}
