/**
 * A server of workspaces on a temporary store with a few signed-in people, for the tests of
 * the desk and of private sessions: HTTP calls in a person's name, and sockets that remember
 * everything they were sent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, type Model } from "@henosis/runner";
import { expect } from "vitest";
import WebSocket from "ws";
import { HenosisServer, type ServerOptions } from "../src/server.js";

export type Sent = { type: string; [k: string]: unknown };

export class Socket {
  readonly ws: WebSocket;
  readonly msgs: Sent[] = [];
  constructor(base: string) {
    this.ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    this.ws.on("message", (raw) => this.msgs.push(JSON.parse(raw.toString()) as Sent));
    this.ws.on("error", () => {});
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once("open", () => r()));
  }
  send(m: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(m));
  }
  /** Every event this socket holds, of any log. */
  events(): { kind: string; actor: string; payload: Record<string, unknown> }[] {
    return this.msgs.flatMap((m) => {
      if (Array.isArray(m.events)) return m.events as never[];
      if (m.event) return [m.event as never];
      return [];
    });
  }
  errors(): string[] {
    return this.msgs.flatMap((m) => (m.type === "error" ? [String(m.message)] : []));
  }
  text(): string {
    return JSON.stringify(this.msgs);
  }
  async wait<T>(pick: () => T | null | undefined | false, ms = 5000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = pick();
      if (v) return v;
      await pause(15);
    }
    throw new Error(`timeout; errors: ${this.errors().join("; ")}`);
  }
  waitKind(kind: string, ms = 5000) {
    return this.wait(() => this.events().find((e) => e.kind === kind), ms);
  }
}

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Change people's rows as the store of a server of workspaces keeps them (a document per
 * workspace, `people.*`), then have the registry read them again: what a test does where a
 * sign-in would have named the person or given them an address.
 */
export function editPeople(
  server: HenosisServer,
  change: (row: { id: string; name: string; email?: string }) => void,
): void {
  for (const name of server.store.listDocs()) {
    if (!name.startsWith("people")) continue;
    const doc = server.store.readDoc(name) as {
      people: { id: string; name: string; email?: string }[];
    };
    for (const row of doc.people) change(row);
    server.store.writeDoc(name, doc);
  }
  server.orgs.reload();
}

export interface Harness {
  root: string;
  server: HenosisServer;
  base: string;
  call(
    method: string,
    path: string,
    user: string | null,
    body?: unknown,
  ): Promise<{ status: number; text: string; body: never }>;
  socket(): Promise<Socket>;
  /** Join a session over a socket of one's own; resolves once the snapshot or a refusal arrived. */
  join(
    user: string,
    name: string,
    projectId: string,
    sessionId: string,
    title?: string,
  ): Promise<Socket>;
  subscribe(user: string, projectId: string): Promise<Socket>;
  chat(user: string, name: string, orgId: string): Promise<Socket>;
  /** Make a workspace (its maker is the admin) and bring people into it as members. */
  workspace(name: string, admin: string, members?: string[]): Promise<void>;
  close(): Promise<void>;
}

export async function harness(model: Model, extra: Partial<ServerOptions> = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "henosis-desk-"));
  const server = new HenosisServer({
    root,
    model,
    tools: defaultTools(),
    tenancy: "workspaces",
    keysSecret: "a-test-secret-of-enough-length",
    envKey: false,
    offline: () => false,
    ...extra,
  });
  const base = `http://127.0.0.1:${await server.listen(0)}`;
  const sockets: Socket[] = [];
  const call: Harness["call"] = async (method, path, user, body) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${path}${user ? `${sep}user=${user}` : ""}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, text, body: parsed as never };
  };
  const socket = async () => {
    const s = new Socket(base);
    sockets.push(s);
    await s.open();
    return s;
  };
  return {
    root,
    server,
    base,
    call,
    socket,
    join: async (user, name, projectId, sessionId, title) => {
      const s = await socket();
      s.send({
        type: "join",
        sessionId,
        projectId,
        branch: "main",
        ...(title ? { title } : {}),
        actor: { id: user, kind: "human", name },
      });
      await s.wait(() => s.msgs.some((m) => m.type === "snapshot" || m.type === "error"));
      return s;
    },
    subscribe: async (user, projectId) => {
      const s = await socket();
      s.send({ type: "project.subscribe", projectId, userId: user });
      await s.wait(() => s.msgs.some((m) => m.type === "project.snapshot" || m.type === "error"));
      return s;
    },
    chat: async (user, name, orgId) => {
      const s = await socket();
      s.send({ type: "chat.subscribe", orgId, userId: user, name });
      await s.wait(() => s.msgs.some((m) => m.type === "chat.snapshot" || m.type === "error"));
      return s;
    },
    workspace: async (name, admin, members = []) => {
      expect((await call("POST", "/api/workspaces", admin, { name })).status).toBe(201);
      const orgId = name.toLowerCase();
      for (const who of members) {
        const made = await call("POST", `/api/workspaces/${orgId}/invites`, admin, {
          role: "member",
        });
        const token = (made.body as { token: string }).token;
        expect((await call("POST", `/api/invites/${token}/accept`, who, {})).status).toBe(200);
      }
    },
    close: async () => {
      for (const s of sockets) s.ws.close();
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
