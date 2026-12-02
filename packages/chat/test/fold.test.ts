/**
 * The chat fold is linear and deterministic: a log folded in one pass, one event at a time or
 * in two halves gives the same state; a state handed out earlier is not changed by a later
 * event; an event copies only what it touches; and the log itself is never written to.
 */
import { describe, expect, it } from "vitest";
import type { ChatEvent, CouncilMember } from "../src/events.js";
import { type ChatState, foldChat, initialChatState, reduceChat } from "../src/state.js";
import { Chat, type ChatDirectory } from "../src/store.js";

const people: Record<string, string> = { ana: "Ana", bo: "Bo", dee: "Dee", cy: "Cy" };
const profiles: Record<string, { name: string; ownerId: string | null }> = {
  "agent:ana": { name: "Ana's agent", ownerId: "ana" },
  "agent:bo": { name: "Bo's agent", ownerId: "bo" },
};
const directory: ChatDirectory = {
  person: (id) => (people[id] ? { id, name: people[id] as string } : null),
  agent: (projectId, sessionId) =>
    sessionId === "s-ana" && projectId === "billing"
      ? { projectId, sessionId, title: "Ana's agent", ownerId: "ana" }
      : null,
  isLead: (id) => id === "dee",
  profile: (id) =>
    profiles[id] ? { id, ...(profiles[id] as { name: string; ownerId: string | null }) } : null,
};
const model = (profileId: string): CouncilMember => ({
  kind: "agent",
  userId: profiles[profileId]?.ownerId ?? null,
  profileId,
  name: profiles[profileId]?.name ?? profileId,
});
const usage = (n: number) => ({ input: n, output: n, cacheRead: 0, cacheWrite: 0 });

/** A log that uses every kind of chat event at least once. */
function variedLog(): ChatEvent[] {
  let clock = 1_700_000_000_000;
  const chat = Chat.create("northwind", { directory, now: () => (clock += 60_000) });
  const g = chat.createGroup("ana", {
    name: "Invoice rollout",
    scope: { projectId: "billing" },
    purpose: "Ship the PDF invoices",
    members: [{ kind: "human", userId: "bo" }],
  });
  const other = chat.createGroup("dee", { name: "Leads", members: [] });
  chat.addMember("ana", g.id, { kind: "human", userId: "cy" });
  chat.addMember("ana", g.id, { kind: "agent", projectId: "billing", sessionId: "s-ana" });
  chat.setRole("ana", g.id, "bo", "host");
  chat.rename("ana", g.id, "Invoices", "PDF invoices by Friday");
  const first = chat.post("ana", g.id, "Where are we, @Bo?").message;
  chat.post("bo", g.id, "Half way", first.id);
  chat.agentReply("billing", "s-ana", g.id, first.id, "The PDF renders; tax lines are next.", 2);
  chat.read("cy", g.id);
  chat.post("dee", other.id, "Leads only");
  chat.removeMember("ana", g.id, { kind: "human", userId: "cy" });
  chat.setRole("ana", g.id, "bo", "member");

  const ana = model("agent:ana");
  const bo = model("agent:bo");
  const c = chat.convene("bo", g.id, { task: "Ship by Friday", members: [ana, bo], budget: 9000 });
  chat.startRound(c.id, { round: "individual", index: 0 });
  chat.instruct("bo", c.id, "agent:bo", "Push for the smallest slice");
  chat.said(c.id, { round: "individual", index: 0 }, ana, { text: "A", usage: usage(10) });
  chat.said(c.id, { round: "individual", index: 0 }, bo, { text: "B", usage: usage(20) });
  chat.startRound(c.id, { round: "discussion", index: 0 });
  for (const m of [ana, bo])
    chat.said(c.id, { round: "discussion", index: 0 }, m, { text: "agree", stance: "agree" });
  chat.startRound(c.id, { round: "synthesis", index: 0 });
  chat.synthesise(
    c.id,
    "plan_1",
    [
      { id: "s1", title: "Write the PDF", detail: "", estTokens: 500, risk: "write", owner: ana },
      { id: "s2", title: "Test it", detail: "", estTokens: 300, risk: "exec", owner: bo },
    ],
    [{ member: bo, text: "I would cut the scope further" }],
  );
  chat.startRound(c.id, { round: "vote", index: 0 });
  chat.assign(c.id, "s1", "billing", "s-ana");
  chat.assign(c.id, "s2", "billing", "s-bo");
  chat.report(c.id, "s1", "done", "PDF written", usage(100));
  chat.report(c.id, "s2", "blocked", "needs a fixture", usage(40));
  chat.report(c.id, "s2", "done", "fixture added", usage(60));
  chat.conclude(c.id, "done", "Shipped");
  chat.post("ana", g.id, "Thanks all");
  return chat.events();
}

describe("the chat fold", () => {
  it("gives the same state in one pass, one event at a time and in two halves", () => {
    const events = variedLog();
    // Every kind of chat event there is: nine for groups and messages, eight for councils.
    expect(new Set(events.map((e) => e.kind)).size).toBe(17);
    const once = foldChat(events);
    let stepped = initialChatState();
    for (const e of events) stepped = reduceChat(stepped, e);
    const mid = Math.floor(events.length / 2);
    const half = foldChat(events.slice(0, mid));
    const halves = foldChat(events.slice(mid), half);
    let byChunk = initialChatState();
    for (let at = 0; at < events.length; at += 3)
      byChunk = foldChat(events.slice(at, at + 3), byChunk);
    for (const s of [stepped, halves, byChunk]) {
      expect(s).toEqual(once);
      expect(JSON.stringify(s)).toBe(JSON.stringify(once));
    }
  });

  it("leaves a state handed out earlier as it was, and never writes to the log", () => {
    const events = variedLog();
    const log = JSON.stringify(events);
    const kept: { state: ChatState; was: string }[] = [];
    let s = initialChatState();
    for (const e of events) {
      s = reduceChat(s, e);
      kept.push({ state: s, was: JSON.stringify(s) });
    }
    for (const k of kept) expect(JSON.stringify(k.state)).toBe(k.was);
    // The same for a fold that starts from a state: `from` is not the draft.
    const mid = Math.floor(events.length / 2);
    const from = foldChat(events.slice(0, mid));
    const was = JSON.stringify(from);
    foldChat(events.slice(mid), from);
    expect(JSON.stringify(from)).toBe(was);
    expect(JSON.stringify(events)).toBe(log);
  });

  it("an event copies what it touches and shares the rest", () => {
    const events = variedLog();
    const before = foldChat(events.slice(0, -1));
    const after = reduceChat(before, events[events.length - 1] as ChatEvent);
    const [touched, untouched] = Object.keys(before.groups);
    expect(after).not.toBe(before);
    expect(after.groups[touched as string]).not.toBe(before.groups[touched as string]);
    expect(after.groups[untouched as string]).toBe(before.groups[untouched as string]);
    expect(after.messages[untouched as string]).toBe(before.messages[untouched as string]);
    expect(after.councils).toBe(before.councils);
  });

  it("folds a long log in time that grows with the log, not with its square", () => {
    const chat = Chat.create("northwind", { directory });
    const groups = Array.from({ length: 20 }, (_, i) =>
      chat.createGroup("ana", { name: `group ${i}`, members: [{ kind: "human", userId: "bo" }] }),
    );
    const N = 12_000;
    for (let i = 0; i < N; i++)
      chat.post(i % 2 ? "ana" : "bo", (groups[i % 20] as { id: string }).id, `message ${i}`);
    const events = chat.events();
    const t0 = performance.now();
    const state = foldChat(events);
    const ms = performance.now() - t0;
    expect(Object.values(state.messages).reduce((n, list) => n + list.length, 0)).toBe(N);
    // Copying the whole state per event took about a minute at this size; this takes
    // tens of milliseconds, and the bound leaves room for a busy machine.
    expect(ms).toBeLessThan(3000);
  }, 60_000);
});
