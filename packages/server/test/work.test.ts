/**
 * The work beside the agent, on the server: file contents by hash for the Work panel, what a
 * project's sessions produced, a person's write over the session socket (who may, and the
 * project's claims), files in search, and the tenancy line on every one of them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobHash } from "@henosis/kernel";
import type { Actor, SessionEvent } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { SearchResult } from "../src/search.js";
import { HenosisServer } from "../src/server.js";
import type { BlobsResponse, ProjectWork } from "../src/workApi.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };

type Incoming =
  | { type: "event"; event: SessionEvent }
  | { type: "snapshot"; events: SessionEvent[] }
  | { type: "error"; message: string }
  | { type: string };

class Socket {
  readonly ws: WebSocket;
  readonly msgs: Incoming[] = [];
  constructor(base: string) {
    this.ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    this.ws.on("message", (raw) => this.msgs.push(JSON.parse(raw.toString()) as Incoming));
    this.ws.on("error", () => {});
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once("open", () => r()));
  }
  send(m: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(m));
  }
  events(): SessionEvent[] {
    return this.msgs.flatMap((m) =>
      "events" in m ? m.events : "event" in m ? [m.event as SessionEvent] : [],
    );
  }
  errors(): string[] {
    return this.msgs.flatMap((m) => (m.type === "error" && "message" in m ? [m.message] : []));
  }
  async wait<T>(pick: () => T | null | undefined | false, ms = 5000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const v = pick();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timeout; errors: ${this.errors().join("; ")}`);
  }
}

describe("the work routes and a person's write", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  const sockets: Socket[] = [];

  const join_ = async (user: string, name: string, sessionId: string) => {
    const s = new Socket(base);
    sockets.push(s);
    await s.open();
    s.send({
      type: "join",
      sessionId,
      projectId: "default",
      branch: "main",
      actor: { id: user, kind: "human", name },
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot" || m.type === "error"));
    return s;
  };
  const get = async <T>(path: string) => {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: (res.ok ? await res.json() : null) as T };
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-work-"));
    server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    const s = server.host("guide", "Onboarding guide", "default", "ana").session;
    s.join("main", ana, "owner");
    s.writeFile("main", "agent", "docs/guide.md", "# Guide\n\nAsk for access on day one.\n");
    s.writeFile("main", "agent", "src/app.mjs", "export const x = 1;\n");
    s.fork("main", "ana", "try/idea");
    s.writeFile("try/idea", "ana", "docs/guide.md", "# Guide\n\nOn the branch.\n");
    const other = server.host("other", "Other work", "default", "bo").session;
    other.join("main", { id: "bo", kind: "human", name: "Bo" }, "owner");
    other.writeFile("main", "bo", "notes.md", "Private to the other session.\n");
  });
  afterAll(async () => {
    for (const s of sockets) s.ws.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("answers file contents by hash, for every branch, and only for hashes the session names", async () => {
    const main = blobHash("# Guide\n\nAsk for access on day one.\n");
    const branch = blobHash("# Guide\n\nOn the branch.\n");
    const foreign = blobHash("Private to the other session.\n");
    const never = "f".repeat(64);
    const r = await get<BlobsResponse>(
      `/api/projects/default/sessions/guide/blobs?h=${[main, branch, foreign, never, "not-a-hash"].join(",")}`,
    );
    expect(r.status).toBe(200);
    expect(r.body.blobs[main]).toBe("# Guide\n\nAsk for access on day one.\n");
    expect(r.body.blobs[branch]).toBe("# Guide\n\nOn the branch.\n");
    // Another session's content is not read through this one, even with its hash in hand.
    expect(r.body.blobs[foreign]).toBeNull();
    expect(r.body.blobs[never]).toBeNull();
    expect(Object.keys(r.body.blobs)).toHaveLength(4);
    expect(r.body.more).toEqual([]);
    expect((await get("/api/projects/default/sessions/none/blobs?h=x")).status).toBe(404);
    expect((await get("/api/projects/no-such/sessions/guide/blobs?h=x")).status).toBe(404);
  });

  it("lists what the project's sessions produced, each file with its session and its last writer", async () => {
    const r = await get<ProjectWork>("/api/projects/default/work");
    expect(r.status).toBe(200);
    const guide = r.body.files.find((f) => f.path === "docs/guide.md");
    expect(guide).toMatchObject({
      kind: "document",
      sessionId: "guide",
      title: "Onboarding guide",
      by: { id: "agent", kind: "agent" },
      hash: blobHash("# Guide\n\nAsk for access on day one.\n"),
    });
    // The time is this server's own (the blob file's), within the last minute.
    expect(Math.abs((guide?.at ?? 0) - r.body.at)).toBeLessThan(60_000);
    expect(r.body.files.map((f) => `${f.sessionId}:${f.path}`).sort()).toEqual([
      "guide:docs/guide.md",
      "guide:src/app.mjs",
      "other:notes.md",
    ]);
    expect(r.body.sessions.find((s) => s.sessionId === "guide")).toMatchObject({
      title: "Onboarding guide",
      ownerId: "ana",
      ownerName: "Ana",
      resume: { turn: 0, status: "idle", files: 2 },
    });
    expect((await get("/api/projects/no-such/work")).status).toBe(404);
  });

  it("records a contributor's write in their name and refuses an observer's", async () => {
    const a = await join_("ana", "Ana", "guide");
    const dee = await join_("dee", "Dee", "guide");
    const cy = await join_("cy", "Cy", "guide");
    server.host("guide").session.setRole("main", "ana", "cy", "observer");

    const opened = blobHash("# Guide\n\nAsk for access on day one.\n");
    dee.send({
      type: "write",
      path: "docs/guide.md",
      content: "# Guide\n\nAsk Lee for access on day one.\n",
      base: opened,
    });
    const wrote = await a.wait(() =>
      a.events().find((e) => e.kind === "workspace.changed" && e.actor === "dee"),
    );
    expect(wrote.kind === "workspace.changed" && wrote.payload.changes).toEqual({
      "docs/guide.md": blobHash("# Guide\n\nAsk Lee for access on day one.\n"),
    });
    expect(server.host("guide").session.readFile("main", "docs/guide.md")).toContain("Ask Lee");
    // The agent is not woken by a person's edit: no goal was set and no turn starts.
    expect(a.events().some((e) => e.kind === "agent.turn.started")).toBe(false);

    // Cy observes: the write is refused and the file is as Dee left it.
    cy.send({ type: "write", path: "docs/guide.md", content: "Cy was here" });
    await cy.wait(() => cy.errors().some((m) => m.includes("observer")));
    // An edit from a version the file has moved on from is refused, not merged over.
    a.send({ type: "write", path: "docs/guide.md", content: "Ana's stale edit", base: opened });
    await a.wait(() => a.errors().some((m) => m.includes("changed since you opened it")));
    // A path that leaves the workspace is refused by the protocol's own rule.
    a.send({ type: "write", path: "../outside.md", content: "x" });
    await a.wait(() => a.errors().some((m) => m.includes("not a path in the workspace")));
    expect(server.host("guide").session.readFile("main", "docs/guide.md")).toBe(
      "# Guide\n\nAsk Lee for access on day one.\n",
    );
  });

  it("holds a person's write to the project's claims, as it holds the agent's", async () => {
    // The other session holds `shared/` (a claim its owner made); the guide session writes there.
    const project = server.project("default");
    project.claimFor("bo", "other", { type: "path", pattern: "shared/" }, "exclusive", "mine");
    const a = await join_("ana", "Ana", "guide");
    a.send({ type: "write", path: "shared/plan.md", content: "Ana's plan" });
    await a.wait(() => a.errors().some((m) => m.includes("is held by")));
    const blocked = await a.wait(() => a.events().find((e) => e.kind === "workspace.blocked"));
    expect(blocked.kind === "workspace.blocked" && blocked.payload).toMatchObject({
      path: "shared/plan.md",
      holderSessionId: "other",
    });
    expect(server.host("guide").session.readFile("main", "shared/plan.md")).toBeUndefined();
    // Where nobody holds the path the write goes through, and the session now holds it.
    a.send({ type: "write", path: "free/notes.md", content: "Ana's notes", base: null });
    await a.wait(() =>
      a
        .events()
        .find((e) => e.kind === "workspace.changed" && "free/notes.md" in e.payload.changes),
    );
    expect(
      Object.values(project.state().claims).some(
        (c) => c.sessionId === "guide" && c.status === "active",
      ),
    ).toBe(true);
  });

  it("finds a file by its path and by what it says, and opens it in its session", async () => {
    const byPath = await get<SearchResult>("/api/search?q=guide.md&kind=files");
    expect(byPath.body.hits.map((h) => [h.kind, h.title, h.where])).toEqual([
      ["file", "docs/guide.md", "in Onboarding guide"],
    ]);
    expect(byPath.body.hits[0]?.route).toBe("#/p/default/s/guide?file=docs%2Fguide.md");
    expect(byPath.body.counts.file).toBe(1);

    const byContent = await get<SearchResult>("/api/search?q=private to the other");
    const hit = byContent.body.hits.find((h) => h.kind === "file");
    expect(hit).toMatchObject({ title: "notes.md", sessionId: "other", who: "Bo" });
    expect(hit?.snippet).toContain("Private to the other session.");
    expect(byContent.body.total).toBe(
      Object.values(byContent.body.counts).reduce((n, c) => n + c, 0),
    );
    // `from:` reads the last writer; a query for something no file says finds none.
    const fromBo = await get<SearchResult>("/api/search?q=from:bo kind:files");
    expect(fromBo.body.hits.map((h) => h.title)).toEqual(["notes.md"]);
    expect((await get<SearchResult>("/api/search?q=zzzznothing")).body.counts.file).toBe(0);
  });
});

describe("the work routes on a server of workspaces", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  const sockets: Socket[] = [];

  const call = async (method: string, path: string, user: string | null, body?: unknown) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${path}${user ? `${sep}user=${user}` : ""}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    return { status: res.status, text };
  };
  const join_ = async (user: string, name: string, projectId: string, sessionId: string) => {
    const s = new Socket(base);
    sockets.push(s);
    await s.open();
    s.send({
      type: "join",
      sessionId,
      projectId,
      branch: "main",
      actor: { id: user, kind: "human", name },
    });
    await s.wait(() => s.msgs.some((m) => m.type === "snapshot" || m.type === "error"));
    return s;
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-work-tenancy-"));
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      keysSecret: "a-test-secret-of-enough-length",
      envKey: false,
      offline: () => true,
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    expect((await call("POST", "/api/workspaces", "ana", { name: "Acme" })).status).toBe(201);
    expect((await call("POST", "/api/workspaces", "bo", { name: "Beta" })).status).toBe(201);
  });
  afterAll(async () => {
    for (const s of sockets) s.ws.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("answers a file, the project's work and a file search to the workspace's people only", async () => {
    const secret = "The launch price is 9 dollars.\n";
    const a = await join_("ana", "Ana", "acme-main", "acme-plan");
    a.send({ type: "write", path: "docs/pricing.md", content: secret, base: null });
    await a.wait(() => a.events().find((e) => e.kind === "workspace.changed"));
    const hash = blobHash(secret);
    const blobs = `/api/projects/acme-main/sessions/acme-plan/blobs?h=${hash}`;

    // Ana, in the workspace, reads all three.
    const mine = await call("GET", blobs, "ana");
    expect(mine.status).toBe(200);
    expect(mine.text).toContain("launch price");
    expect((await call("GET", "/api/projects/acme-main/work", "ana")).text).toContain(
      "docs/pricing.md",
    );
    expect((await call("GET", "/api/search?q=launch price&org=acme", "ana")).text).toContain(
      "docs/pricing.md",
    );

    // Bo is in another workspace, Zed in none, and nobody is signed in at all: to each of them
    // the project does not exist, with the hash in hand or without.
    for (const who of ["bo", "zed"]) {
      for (const path of [blobs, "/api/projects/acme-main/work"]) {
        const r = await call("GET", path, who);
        expect(r.status).toBe(404);
        expect(r.text).not.toContain("launch");
        expect(r.text).not.toContain("pricing");
      }
      // The same answer as for a project nobody has.
      expect((await call("GET", "/api/projects/no-such/work", who)).status).toBe(404);
      // Search reads the asker's own workspace whatever `org` it is handed.
      const found = await call("GET", "/api/search?q=launch price&org=acme", who);
      expect(found.text).not.toContain("pricing");
      expect(found.text).not.toContain("launch price is");
    }
    expect((await call("GET", blobs, null)).status).toBe(401);
    expect((await call("GET", "/api/projects/acme-main/work", null)).status).toBe(401);
    // Through his own project and session, the hash opens nothing either.
    const b = await join_("bo", "Bo", "beta-main", "beta-work");
    const across = await call(
      "GET",
      `/api/projects/beta-main/sessions/beta-work/blobs?h=${hash}`,
      "bo",
    );
    expect(across.status).toBe(200);
    expect(across.text).not.toContain("launch");
    // Acme's session id under Bo's own project is not found: a session is read through its project.
    expect(
      (await call("GET", `/api/projects/beta-main/sessions/acme-plan/blobs?h=${hash}`, "bo"))
        .status,
    ).toBe(404);

    // And he cannot write there: the join is refused, so no write is ever heard.
    const intruder = await join_("bo", "Bo", "acme-main", "acme-plan");
    expect(intruder.errors().length).toBeGreaterThan(0);
    intruder.send({ type: "write", path: "docs/pricing.md", content: "free" });
    await new Promise((r) => setTimeout(r, 150));
    expect(
      server
        .project("acme-main")
        .hosts.get("acme-plan")
        ?.session.readFile("main", "docs/pricing.md"),
    ).toBe(secret);
    expect(b.errors()).toEqual([]);
  });
});
