/**
 * What waits on a person, said on the sockets they hold (you.ts): the three figures when one
 * changes, to that person only, at most once a second; the route a tab without a socket asks;
 * and that nobody is told anything of another workspace or without having said who they are.
 */
import { DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { YouFeed, type YouFigure, type YouMessage, type YouTopic } from "../src/you.js";
import { type Harness, harness, pause, type Socket } from "./harness.js";

type You = {
  type: "you";
  inbox: number;
  glance: number;
  chat: number;
  marks: Record<string, string>;
};
const yous = (s: Socket): You[] => s.msgs.filter((m) => m.type === "you") as unknown as You[];
const last = (s: Socket): You | undefined => yous(s)[yous(s).length - 1];
const ask = (s: Socket) => s.ws.send('{"type":"you"}');

describe("the feed", () => {
  it("tells a person's sockets when a mark moves, at most once per interval, and nobody else", () => {
    vi.useFakeTimers();
    try {
      const figures: Record<string, Record<YouTopic, YouFigure>> = {};
      const of = (userId: string) => {
        figures[userId] ??= {
          inbox: { count: 0, of: [] },
          glance: { count: 0, of: [] },
          chat: { count: 0, of: [] },
        };
        return figures[userId];
      };
      let reads = 0;
      const feed = new YouFeed({
        read: (userId, topic) => {
          reads += 1;
          return of(userId)[topic];
        },
        inOrg: (userId, orgId) => userId.startsWith(orgId),
        everyMs: 1000,
        settleMs: 30,
        now: () => Date.now(),
      });
      const ana1: YouMessage[] = [];
      const ana2: YouMessage[] = [];
      const bo: YouMessage[] = [];
      const off1 = feed.attach("acme-ana", (m) => ana1.push(m));
      feed.attach("acme-ana", (m) => ana2.push(m));
      feed.attach("beta-bo", (m) => bo.push(m));
      // Each socket is told the figures as they are when it starts listening.
      expect(ana1).toHaveLength(1);
      expect(ana2).toHaveLength(1);
      expect(bo).toHaveLength(1);
      expect(ana1[0]).toMatchObject({ type: "you", inbox: 0, glance: 0, chat: 0 });

      // A burst of changes for Ana is one message, to both her sockets and not to Bo.
      for (let i = 1; i <= 50; i++) {
        of("acme-ana").inbox = { count: i, of: [i] };
        feed.touch("acme-ana", "inbox");
      }
      vi.advanceTimersByTime(40);
      expect(ana1).toHaveLength(2);
      expect(ana2).toHaveLength(2);
      expect(ana1[1]?.inbox).toBe(50);
      expect(bo).toHaveLength(1);
      // Only what was touched was read again.
      const before = reads;
      of("acme-ana").inbox = { count: 51, of: [51] };
      feed.touch("acme-ana", "inbox");
      // Within the same second nothing more is sent, however many changes there are.
      vi.advanceTimersByTime(500);
      for (let i = 52; i <= 60; i++) {
        of("acme-ana").inbox = { count: i, of: [i] };
        feed.touch("acme-ana", "inbox");
      }
      expect(ana1).toHaveLength(2);
      vi.advanceTimersByTime(600);
      expect(ana1).toHaveLength(3);
      expect(ana1[2]?.inbox).toBe(60);
      expect(reads - before).toBe(1);

      // A touch that changes nothing sends nothing; the same count with other content does.
      vi.advanceTimersByTime(2000);
      feed.touch("acme-ana", "glance");
      vi.advanceTimersByTime(2000);
      expect(ana1).toHaveLength(3);
      of("acme-ana").inbox = { count: 60, of: ["another item, the same number"] };
      feed.touch("acme-ana", "inbox");
      vi.advanceTimersByTime(2000);
      expect(ana1).toHaveLength(4);
      expect(ana1[3]?.inbox).toBe(60);
      expect(ana1[3]?.marks.inbox).not.toBe(ana1[2]?.marks.inbox);
      expect(ana1[3]?.marks.glance).toBe(ana1[2]?.marks.glance);

      // Something in an organisation reaches the people of it who listen, and only them;
      // a thousand events are one look through the people.
      of("acme-ana").glance = { count: 2, of: ["two approvals"] };
      of("beta-bo").glance = { count: 9, of: ["never told: nothing happened in beta"] };
      for (let i = 0; i < 1000; i++) feed.touchOrg("acme", "glance");
      vi.advanceTimersByTime(2000);
      expect(ana1).toHaveLength(5);
      expect(ana1[4]?.glance).toBe(2);
      expect(bo).toHaveLength(1);

      // A socket that closed hears nothing more; the other still does.
      off1();
      of("acme-ana").chat = { count: 3, of: [3] };
      feed.touch("acme-ana", "chat");
      vi.advanceTimersByTime(2000);
      expect(ana1).toHaveLength(5);
      expect(ana2).toHaveLength(6);
      // Nobody listening for a person: a touch reads nothing.
      const quiet = reads;
      feed.touch("acme-nobody");
      vi.advanceTimersByTime(2000);
      expect(reads).toBe(quiet);
      feed.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the figures over the socket and the route", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness(new ScriptedModel(), { youEveryMs: 150 });
    await h.workspace("Acme", "ana", ["bo"]);
    await h.workspace("Beta", "zed");
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers the route to the person and to nobody unsigned", async () => {
    const mine = await h.call("GET", "/api/you", "bo");
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ inbox: 0, glance: 0, chat: 0 });
    const marks = (mine.body as { marks: Record<string, string> }).marks;
    expect(Object.keys(marks).sort()).toEqual(["chat", "glance", "inbox"]);
    expect((await h.call("GET", "/api/you", null)).status).toBe(401);
  });

  it("tells a socket nothing before it said who it is", async () => {
    const s = await h.socket();
    ask(s);
    await pause(200);
    expect(s.msgs).toEqual([]);
    // A subscription to a workspace the person is not in is refused, and nothing is told
    // of that workspace after it: the figures are the person's own, of their own places.
    s.send({ type: "chat.subscribe", orgId: "acme", userId: "zed", name: "Zed" });
    await s.wait(() => s.msgs.some((m) => m.type === "error"));
    ask(s);
    await pause(200);
    for (const y of yous(s)) expect(y).toMatchObject({ inbox: 0, glance: 0, chat: 0 });
  });

  it("says the figures on a person's sockets when a mention arrives, and only theirs", async () => {
    const ana = await h.chat("ana", "Ana", "acme");
    const bo = await h.chat("bo", "Bo", "acme");
    const zed = await h.chat("zed", "Zed", "beta");
    // Bo also has a session open: the same figures arrive on both of his sockets.
    const project = h.server.orgs.projectsFor("bo")[0]?.projectId as string;
    const boSession = await h.join("bo", "Bo", project, "you-s1", "Notes");
    for (const s of [ana, bo, zed, boSession]) ask(s);
    await bo.wait(() => last(bo));
    await boSession.wait(() => last(boSession));
    await zed.wait(() => last(zed));
    expect(last(bo)).toMatchObject({ inbox: 0, chat: 0 });
    // Asking twice does not make a socket hear everything twice.
    ask(bo);
    await pause(100);
    expect(yous(bo)).toHaveLength(1);

    ana.send({ type: "chat.create", name: "Rollout", members: [{ kind: "human", userId: "bo" }] });
    const group = await ana.wait(() =>
      ana.events().find((e) => e.kind === "group.created" && e.payload.name === "Rollout"),
    );
    const groupId = String(group.payload.groupId);
    const zedBefore = yous(zed).length;
    ana.send({ type: "chat.say", groupId, text: "@bo can you look at the invoice run" });
    await bo.wait(() => (last(bo)?.inbox ?? 0) >= 1 && (last(bo)?.chat ?? 0) >= 1);
    await boSession.wait(() => (last(boSession)?.inbox ?? 0) >= 1);
    expect(last(bo)).toMatchObject({ inbox: 1, chat: 1 });
    expect(last(boSession)).toMatchObject({ inbox: 1, chat: 1 });
    // The route answers the same reading.
    const route = (await h.call("GET", "/api/you", "bo")).body as You;
    expect(route.marks).toEqual(last(bo)?.marks);
    // A burst is not a message each: ten more lines within the interval are one or two.
    const heard = yous(bo).length;
    for (let i = 0; i < 10; i++) ana.send({ type: "chat.say", groupId, text: `line ${i}` });
    await bo.wait(() => last(bo)?.chat === 11);
    expect(yous(bo).length - heard).toBeLessThanOrEqual(3);
    // Reading the group brings the figure down, on his other socket too.
    bo.send({ type: "chat.read", groupId });
    await boSession.wait(() => last(boSession)?.chat === 0);
    // Marking the mention read moves the inbox.
    const inbox = (await h.call("GET", "/api/notifications", "bo")).body as {
      notifications: { id: string }[];
    };
    await h.call("POST", "/api/notifications", "bo", {
      read: inbox.notifications.map((n) => n.id),
    });
    await bo.wait(() => last(bo)?.inbox === 0);

    // Zed, in another workspace, heard nothing of any of it; nor is anything of Acme in
    // what he was told.
    await pause(300);
    expect(yous(zed).length).toBe(zedBefore);
    expect(JSON.stringify(yous(zed))).not.toContain("Rollout");
    expect((await h.call("GET", "/api/you", "zed")).body).toMatchObject({ inbox: 0, chat: 0 });
    // The sockets carry what they always did besides.
    expect(bo.events().some((e) => e.kind === "message.posted")).toBe(true);
  });

  it("moves the needs-you figure of the people of a workspace when an approval waits", async () => {
    const project = h.server.orgs.projectsFor("ana")[0]?.projectId as string;
    const ana = await h.subscribe("ana", project);
    ask(ana);
    await ana.wait(() => last(ana));
    expect(last(ana)?.glance).toBe(0);
    // Bo's agent asks for an approval in a session of the project: it waits on Ana too.
    const bo = await h.socket();
    bo.send({
      type: "join",
      sessionId: "you-s2",
      projectId: project,
      branch: "main",
      title: "Build",
      actor: { id: "bo", kind: "human", name: "Bo" },
      policy: {
        ...DEFAULT_SESSION_POLICY,
        approvals: {
          read: "none",
          write: "contributor",
          exec: "contributor",
          external: "contributor",
          irreversible: "contributor",
        },
      },
    });
    await bo.wait(() => bo.msgs.some((m) => m.type === "snapshot"));
    bo.send({
      type: "directive",
      input: {
        text: "Build a greeter",
        mode: "steer",
        scope: "goal",
        supersedes: [],
        interrupt: false,
      },
    });
    const asked = await bo.waitKind("approval.requested");
    await ana.wait(() => last(ana)?.glance === 1, 8000);
    // Ana approves from her own socket in the session; nothing waits on her after.
    const anaIn = await h.join("ana", "Ana", project, "you-s2");
    expect(asked.payload.approvalId).toBeTruthy();
    // The turn asks more than once; she answers each, and the figure is 0 when none is left.
    const voted = new Set<string>();
    await ana.wait(() => {
      for (const e of anaIn.events()) {
        const id = String(e.payload.approvalId ?? "");
        if (e.kind !== "approval.requested" || voted.has(id)) continue;
        voted.add(id);
        anaIn.send({ type: "vote", approvalId: id, vote: "approve" });
      }
      return anaIn.events().some((e) => e.kind === "agent.turn.ended") && last(ana)?.glance === 0;
    }, 15000);
    expect(voted.size).toBeGreaterThan(0);
  });
});
