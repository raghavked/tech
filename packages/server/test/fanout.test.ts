/**
 * Fan-out in one session with many people (host.ts): an event is written out once for
 * everyone, an arrival is told in one presence message, and a client that asked for presence
 * as changes is sent who changed, not the whole list again.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PresenceEntry, ServerMessage, SessionPolicy } from "@henosis/protocol";
import { DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClientLink } from "../src/host.js";
import { ProjectHost } from "../src/projectHost.js";
import { harness } from "./harness.js";

const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: { read: "none", write: "none", exec: "none", external: "none", irreversible: "none" },
};

interface Probe extends ClientLink {
  got: ServerMessage[];
  raw: string[];
}

function probe(id: string, opts: { deltas?: boolean; raw?: boolean } = {}): Probe {
  const got: ServerMessage[] = [];
  const raw: string[] = [];
  return {
    actor: { id, kind: "human", name: id },
    branch: "main",
    status: "",
    got,
    raw,
    deltas: opts.deltas,
    send: (m) => got.push(m),
    ...(opts.raw === false
      ? {}
      : {
          sendRaw: (text: string) => {
            raw.push(text);
            got.push(JSON.parse(text) as ServerMessage);
          },
        }),
  };
}

/** The presence list a client holds after applying everything it was sent. */
function held(p: Probe): PresenceEntry[] {
  const list = new Map<string, PresenceEntry>();
  for (const m of p.got) {
    if (m.type === "presence") {
      list.clear();
      for (const e of m.entries) list.set(e.actor.id, e);
    }
    if (m.type === "presence.delta") {
      for (const id of m.remove) list.delete(id);
      for (const e of m.upsert) list.set(e.actor.id, e);
    }
  }
  return [...list.values()].sort((a, b) => a.actor.id.localeCompare(b.actor.id));
}

describe("fan-out to many people in one session", () => {
  let root: string;
  let host: ProjectHost;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-fan-"));
    host = new ProjectHost({
      root,
      projectId: "ops",
      orgId: "nw",
      teamId: "sre",
      name: "Ops",
      model: new ScriptedModel(),
      tools: defaultTools(),
      sessionPolicy: policy,
    });
  });
  afterEach(() => {
    host.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("an event is written out once and every client is handed the same text", () => {
    const sh = host.session("incident", { title: "Incident", ownerId: "ana" });
    const people = ["ana", "bo", "cy", "dee"].map((id) => probe(id));
    for (const p of people) sh.join(p);
    for (const p of people) p.raw.length = 0;
    sh.handle(people[0] as Probe, { type: "note", text: "paging the database owner" });
    const texts = people.map((p) => p.raw.find((t) => t.includes("paging the database owner")));
    expect(texts[0]).toBeDefined();
    // The same string, not four that say the same: it was stringified once.
    for (const t of texts) expect(t).toBe(texts[0]);
    expect(JSON.parse(texts[0] as string)).toMatchObject({
      type: "event",
      event: { kind: "note.posted" },
    });
    // A client without the raw path is sent the message itself, as before.
    const plain = probe("eve", { raw: false });
    sh.join(plain);
    sh.handle(people[0] as Probe, { type: "note", text: "second line" });
    expect(plain.got.some((m) => m.type === "event" && m.event.kind === "note.posted")).toBe(true);
  });

  it("an arrival is one presence message, and a client that asked for changes is sent only who changed", () => {
    const sh = host.session("incident", { title: "Incident", ownerId: "ana" });
    const full = probe("ana");
    const delta = probe("bo", { deltas: true });
    sh.join(full);
    sh.join(delta);
    // The newcomer is sent the whole list once, whatever it asked for.
    expect(delta.got.filter((m) => m.type === "presence").length).toBe(1);
    expect(held(delta).map((e) => e.actor.id)).toEqual(["ana", "bo"]);
    const fullBefore = full.got.filter((m) => m.type === "presence").length;
    const watchers = [];
    for (let i = 0; i < 20; i++) {
      const w = probe(`w${String(i).padStart(2, "0")}`, { deltas: true });
      watchers.push(w);
      sh.joinWithRole(w, "observer");
    }
    // One presence message per arrival (it was two), each the whole list for a client that
    // did not ask for changes.
    const fulls = full.got.filter((m) => m.type === "presence").slice(fullBefore);
    expect(fulls.length).toBe(20);
    expect(fulls.at(-1)?.type === "presence" && fulls.at(-1)?.entries.length).toBe(22);
    // The client that asked for changes: twenty messages of one entry each, and no list.
    const deltas = delta.got.filter((m) => m.type === "presence.delta");
    expect(deltas.length).toBe(20);
    for (const m of deltas)
      expect(m.type === "presence.delta" && [m.upsert.length, m.remove.length]).toEqual([1, 0]);
    expect(delta.got.filter((m) => m.type === "presence").length).toBe(1);
    // Both hold the same list in the end, and it is the host's.
    expect(held(delta)).toEqual(held(full));
    expect(held(delta)).toEqual(sh.presence());
    // A status change is one entry; a departure is the entry going offline.
    sh.handle(watchers[0] as Probe, { type: "presence", status: "reading the timeline" });
    const status = delta.got.at(-1);
    expect(status?.type === "presence.delta" && status.upsert.map((e) => e.status)).toEqual([
      "reading the timeline",
    ]);
    sh.leave(watchers[1] as Probe);
    expect(held(delta)).toEqual(sh.presence());
    expect(held(delta).find((e) => e.actor.id === "w01")?.online).toBe(false);
    // The bytes: the changes one arrival cost the delta client, against the list it cost the other.
    const deltaBytes = JSON.stringify(deltas.at(-1)).length;
    const fullBytes = JSON.stringify(fulls.at(-1)).length;
    expect(deltaBytes * 10).toBeLessThan(fullBytes);
  });

  it("over the socket: a join with presence delta gets the list once, then changes", async () => {
    const h = await harness(new ScriptedModel());
    try {
      await h.workspace("Acme", "ana", ["bo"]);
      const ana = await h.socket();
      ana.send({
        type: "join",
        sessionId: "inc",
        projectId: "acme-main",
        branch: "main",
        title: "Incident",
        presence: "delta",
        actor: { id: "ana", kind: "human", name: "Ana" },
      });
      await ana.wait(() => ana.msgs.some((m) => m.type === "presence"));
      const bo = await h.join("bo", "Bo", "acme-main", "inc");
      await ana.wait(() => ana.msgs.some((m) => m.type === "presence.delta"));
      expect(ana.msgs.filter((m) => m.type === "presence").length).toBe(1);
      const change = ana.msgs.find((m) => m.type === "presence.delta") as never as {
        upsert: PresenceEntry[];
      };
      expect(change.upsert.map((e) => e.actor.id)).toEqual(["bo"]);
      // Bo did not ask: he is sent whole lists and never a change.
      expect(bo.msgs.some((m) => m.type === "presence.delta")).toBe(false);
      expect(bo.msgs.filter((m) => m.type === "presence").length).toBe(1);
    } finally {
      await h.close();
    }
  });
});
