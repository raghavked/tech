/**
 * The desk (docs/25_desk_and_followups.md): one agent that looks answers up in what the asker
 * may read, asks a named person when the record lacks one, and follows up on what waits on a
 * person. Ana is the workspace's admin; Bo, Cy and Dee are members; Zed is in another workspace.
 */
import { type Model, type ModelRequest, type ModelResponse, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_FOLLOWUPS,
  type DeskAnswer,
  DeskError,
  deskMessage,
  type FollowupPolicy,
  keywords,
  MAX_OPEN_PER_ASKER,
  NOT_FOUND,
  parseFollowups,
  type QuestionView,
  type StaleView,
  sameQuestionKey,
  statusSubject,
  waitedHours,
} from "../src/desk.js";
import type { Notification } from "../src/notify.js";
import { type Harness, harness, pause } from "./harness.js";

const P = "acme-main";
const HOUR = 3_600_000;

/** Asks for a deploy when told to (a release gate then waits); otherwise the scripted stand-in. */
const model: Model = {
  name: "probe-model",
  async complete(req: ModelRequest): Promise<ModelResponse> {
    const goal = req.intent.goal?.text ?? "";
    if (/^deploy/i.test(goal) && req.transcript.length === 0)
      return {
        text: "Asking to deploy.",
        toolCalls: [
          { id: `d${req.turn}`, name: "deploy", args: { env: "prod" }, risk: "irreversible" },
        ],
        done: false,
      };
    if (/^deploy/i.test(goal)) return { text: "Deploy asked for.", toolCalls: [], done: true };
    return new ScriptedModel().complete(req);
  },
};

describe("the desk's words", () => {
  it("keeps the words that carry a question", () => {
    expect(keywords("Which database do we use for the billing service?")).toEqual([
      "database",
      "billing",
      "service",
    ]);
    expect(sameQuestionKey("Which region do we deploy to?")).toBe(
      sameQuestionKey("which REGION do we deploy to"),
    );
    expect(keywords("is it?")).toEqual([]);
  });

  it("reads a status question's subject", () => {
    expect(statusSubject("where is Billing page?")).toBe("Billing page");
    expect(statusSubject("What's the status of the Checkout project")).toBe("Checkout");
    expect(statusSubject("which database do we use")).toBeNull();
  });

  it("counts working hours Monday to Friday, nine to five, on the workspace's clock", () => {
    const p: FollowupPolicy = { ...DEFAULT_FOLLOWUPS };
    const fri16 = Date.UTC(2026, 10, 27, 16, 0);
    const mon10 = Date.UTC(2026, 10, 30, 10, 0);
    expect(waitedHours(fri16, mon10, p)).toBe(2);
    expect(waitedHours(fri16, mon10, { ...p, workingHours: false })).toBe(66);
    // Two hours east, nine o'clock comes two hours sooner.
    expect(waitedHours(fri16, mon10, { ...p, utcOffsetMinutes: 120 })).toBe(3);
    expect(waitedHours(mon10, fri16, p)).toBe(0);
  });

  it("refuses a schedule that is out of order or out of range", () => {
    expect(() => parseFollowups({ firstHours: 9, secondHours: 8 }, DEFAULT_FOLLOWUPS)).toThrow(
      DeskError,
    );
    expect(() => parseFollowups({ firstHours: 0 }, DEFAULT_FOLLOWUPS)).toThrow(DeskError);
    expect(parseFollowups({ firstHours: 2, enabled: false }, DEFAULT_FOLLOWUPS)).toMatchObject({
      firstHours: 2,
      secondHours: 8,
      enabled: false,
    });
  });

  it("carries its sources in a chat message as lines that link", () => {
    const text = deskMessage({
      text: "Postgres 16. [1]",
      sources: [
        {
          n: 1,
          kind: "memory",
          label: "memory db.engine",
          where: "org-wide",
          route: "#/memory/acme",
          snippet: "",
        },
      ],
    });
    expect(text).toBe("Postgres 16. [1]\n\nSources:\n[1] memory db.engine <#/memory/acme>");
  });
});

describe("the desk in a workspace", () => {
  let h: Harness;
  const ask = async (user: string, question: string) =>
    (await h.call("POST", "/api/desk/acme/ask", user, { question })).body as DeskAnswer;
  const inbox = async (user: string) =>
    ((await h.call("GET", "/api/notifications", user)).body as { notifications: Notification[] })
      .notifications;
  const questions = async (user: string) =>
    (await h.call("GET", "/api/desk/acme/questions", user)).body as {
      toMe: QuestionView[];
      mine: QuestionView[];
    };
  const group = async (name: string, by: string, members: string[], projectId?: string) => {
    const s = await h.chat(by, by, "acme");
    s.send({
      type: "chat.create",
      name,
      ...(projectId ? { scope: { projectId } } : {}),
      members: members.map((userId) => ({ kind: "human", userId })),
    });
    const made = await s.wait(() =>
      s.events().find((e) => e.kind === "group.created" && e.payload.name === name),
    );
    return { socket: s, groupId: made.payload.groupId as string };
  };
  const messages = (groupId: string) => h.server.chat("acme").state().messages[groupId] ?? [];
  const deskSaid = async (groupId: string, after = 0) => {
    for (let i = 0; i < 200; i++) {
      const said = messages(groupId).filter((m) => m.author.kind === "agent" && m.seq > after);
      if (said.length) return said[said.length - 1]?.text ?? "";
      await pause(15);
    }
    throw new Error("the desk said nothing");
  };

  /** Answer every question still open, so a test of the watcher starts with nothing waiting. */
  const closeAll = async () => {
    for (const w of h.server.desk.waiting("acme"))
      if (w.kind === "question")
        await h.call("POST", `/api/desk/acme/questions/${w.key.slice(9)}/answer`, w.on[0] ?? "", {
          answer: "closed",
          remember: false,
        });
  };

  beforeAll(async () => {
    h = await harness(model);
    await h.workspace("Acme", "ana", ["bo", "cy", "dee"]);
    await h.workspace("Zeta", "zed");
    // The clock of this workspace counts every hour, so a test can move it by hand.
    expect(
      (await h.call("PUT", "/api/desk/acme/followups", "ana", { workingHours: false })).status,
    ).toBe(200);
    const memory = h.server.memory("acme");
    memory.remember({
      scope: { orgId: "acme" },
      kind: "fact",
      key: "db.staging",
      content: "The staging database is Postgres 16 on the host pg-staging.",
      attribution: { userId: "bo", userName: "Bo" },
    });
    memory.remember({
      scope: { orgId: "acme" },
      kind: "fact",
      key: "cy.note",
      content: "The staging rotation password hint is TULIP.",
      tags: ["private"],
      attribution: { userId: "cy", userName: "Cy" },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers from team memory and says where each fact came from", async () => {
    const a = await ask("ana", "What is the staging database?");
    expect(a.found).toBe(true);
    expect(a.by).toBe("record");
    expect(a.text).toContain("Postgres 16");
    expect(a.text).toContain("[1]");
    expect(a.sources[0]).toMatchObject({ kind: "memory", label: "memory db.staging" });
    expect(a.sources[0]?.route).toBe("#/memory/acme");
    expect(a.asked).toBeNull();
  });

  it("answers from what the asker may read and nothing else", async () => {
    // A group Bo is not in, a private memory entry of Cy's, and a private session of Cy's.
    const ops = await group("ops", "cy", ["ana"]);
    ops.socket.send({
      type: "chat.say",
      groupId: ops.groupId,
      text: "the TULIP rotation is on Friday",
    });
    await ops.socket.waitKind("message.posted");
    expect(
      (
        await h.call("PUT", `/api/projects/${P}/sessions/cy-private/privacy`, "cy", {
          private: true,
        })
      ).status,
    ).toBe(200);
    const mine = await h.join("cy", "Cy", P, "cy-private", "Rotation runbook");
    mine.send({ type: "note", text: "TULIP rotation runbook: restart the vault on Friday" });
    await mine.waitKind("note.posted");

    const bo = await ask("bo", "When is the TULIP rotation?");
    const said = JSON.stringify(bo);
    expect(said).not.toContain("Friday");
    expect(said).not.toContain("password hint");
    expect(said).not.toContain("runbook");
    expect(bo.sources).toEqual([]);
    expect(bo.text.startsWith(NOT_FOUND)).toBe(true);

    // Cy reads all three, so the desk answers her from them, each with its link.
    const cy = await ask("cy", "When is the TULIP rotation?");
    expect(cy.found).toBe(true);
    expect(JSON.stringify(cy)).toContain("Friday");
    expect(cy.sources.map((s) => s.route)).toContain(`#/c/acme/${ops.groupId}`);
    expect(cy.sources.some((s) => s.route.startsWith(`#/p/${P}/s/cy-private`))).toBe(true);
    expect(cy.sources.some((s) => s.kind === "memory")).toBe(true);

    // Asked in a group, the answer is read by the group: it holds only what all of it may read.
    const all = await group("everyone", "cy", ["ana", "bo", "dee"]);
    const before = h.server.chat("acme").state().seq;
    all.socket.send({
      type: "chat.say",
      groupId: all.groupId,
      text: "@desk when is the TULIP rotation?",
    });
    const reply = await deskSaid(all.groupId, before);
    expect(reply).not.toContain("Friday");
    expect(reply).not.toContain("password hint");
    expect(reply).not.toContain("runbook");
    expect(reply.startsWith(NOT_FOUND)).toBe(true);
    // And what is said in that group is found there.
    all.socket.send({
      type: "chat.say",
      groupId: all.groupId,
      text: "The canteen opens at 11:30 every day",
    });
    await pause(40);
    const seq = h.server.chat("acme").state().seq;
    all.socket.send({
      type: "chat.say",
      groupId: all.groupId,
      text: "@the desk when does the canteen open?",
    });
    const found = await deskSaid(all.groupId, seq);
    expect(found).toContain("11:30");
    expect(found).toMatch(/Sources:\n\[1\] .* <#\/c\/acme\//);
  });

  it("asks the person the record points at, says why, and answers from memory the next time", async () => {
    const cy = await h.join("cy", "Cy", P, "billing", "Billing service");
    cy.send({ type: "note", text: "kickoff notes for the billing service" });
    await cy.waitKind("note.posted");

    const first = await ask("bo", "Which region do we deploy the billing service to?");
    expect(first.found).toBe(false);
    expect(first.text.startsWith(NOT_FOUND)).toBe(true);
    expect(first.asked).toMatchObject({ to: "cy" });
    expect(first.asked?.why).toMatch(/owns the session Billing service/);
    expect(first.text).toContain(first.asked?.why ?? "~");

    // It is in Cy's inbox as a question, with what her card needs.
    const card = (await questions("cy")).toMe.find((q) => q.id === first.asked?.questionId);
    expect(card).toMatchObject({
      question: "Which region do we deploy the billing service to?",
      canRemember: true,
    });
    expect(card?.asker.userId).toBe("bo");
    expect((await inbox("cy")).some((n) => n.kind === "question" && n.ref === card?.id)).toBe(true);
    expect((await questions("bo")).mine.map((q) => q.id)).toContain(card?.id);
    // Nobody answers a question that is not theirs.
    for (const other of ["bo", "ana"]) {
      const res = await h.call("POST", `/api/desk/acme/questions/${card?.id}/answer`, other, {
        answer: "us-east-1",
      });
      expect(res.status).toBe(404);
    }
    const answered = await h.call("POST", `/api/desk/acme/questions/${card?.id}/answer`, "cy", {
      answer: "We deploy the billing service to eu-west-1.",
    });
    expect(answered.body).toMatchObject({ ok: true, remembered: true });
    // The answer goes back to Bo, the question closes, and team memory keeps it in Cy's name.
    const back = (await inbox("bo")).find((n) => n.kind === "answer");
    expect(back?.what).toContain("eu-west-1");
    expect((await questions("cy")).toMe.map((q) => q.id)).not.toContain(card?.id);
    expect((await inbox("cy")).find((n) => n.ref === card?.id)?.read).toBe(true);
    const entry = Object.values(h.server.memory("acme").state().entries).find((e) =>
      e.content.includes("eu-west-1"),
    );
    expect(entry?.attribution.userId).toBe("cy");
    expect(
      (
        await h.call("POST", `/api/desk/acme/questions/${card?.id}/answer`, "cy", {
          answer: "again",
        })
      ).status,
    ).toBe(409);

    // The same question, from anyone, is now answered from memory: nobody is asked.
    for (const who of ["bo", "dee"]) {
      const again = await ask(who, "Which region do we deploy the billing service to?");
      expect(again.found).toBe(true);
      expect(again.text).toContain("eu-west-1");
      expect(again.asked).toBeNull();
    }
    expect((await questions("cy")).toMe).toEqual([]);
  });

  it("lets a session's agent ask a named person, and steers the session with the answer in their name", async () => {
    const ana = await h.join("ana", "Ana", P, "cutover", "Cutover");
    ana.send({
      type: "directive",
      input: { text: "Ask cy: what is the cutover date?", mode: "steer" },
    });
    await ana.waitKind("agent.turn.ended");
    const q = (await questions("cy")).toMe.find((x) => x.question === "what is the cutover date?");
    expect(q).toMatchObject({ from: "agent", place: "Cutover" });
    expect(q?.asker.userId).toBe("ana");
    const ended = ana.events().filter((e) => e.kind === "agent.turn.ended").length;
    await h.call("POST", `/api/desk/acme/questions/${q?.id}/answer`, "cy", {
      answer: "The ninth of March.",
    });
    // The answer is a steer from Cy, and the agent goes on with it.
    const steer = await ana.wait(() =>
      ana.events().find((e) => e.kind === "directive.submitted" && e.actor === "cy"),
    );
    expect(JSON.stringify(steer.payload)).toContain("The ninth of March.");
    await ana.wait(() => ana.events().filter((e) => e.kind === "agent.turn.ended").length > ended);
    expect(ana.text()).toContain("DONE Done: cy answers");

    // A second session asks Cy the same thing: memory answers, and Cy is not asked again.
    const dee = await h.join("dee", "Dee", P, "cutover-2", "Cutover plan");
    dee.send({
      type: "directive",
      input: { text: "Ask cy: What is the cutover date", mode: "steer" },
    });
    await dee.waitKind("agent.turn.ended");
    expect(dee.text()).toContain("already answered this");
    expect(dee.text()).toContain("The ninth of March.");
    expect((await questions("cy")).toMe).toEqual([]);
  });

  it("does not let an agent spam a person, or ask someone who is not here", async () => {
    const desk = h.server.desk.accessFor("acme", P, "cutover");
    const at = { branch: "main", turn: 1 };
    for (let i = 0; i < MAX_OPEN_PER_ASKER; i++)
      expect(desk.ask({ to: "dee", question: `what about thing number ${i}?`, ...at })).toMatch(
        /^Asked dee/,
      );
    expect(() => desk.ask({ to: "dee", question: "and one more thing?", ...at })).toThrow(
      /already has 2 questions waiting from here/,
    );
    expect(() => desk.ask({ to: "zed", question: "are you there?", ...at })).toThrow(
      /Nobody in this workspace is called zed/,
    );
    // What an agent looks up is what every person of its session may read.
    const found = desk.search("staging database");
    expect(String(found)).toContain("Postgres 16");
    expect(String(desk.search("TULIP rotation"))).not.toMatch(/Friday|password hint|runbook/);
    for (const q of (await questions("dee")).toMe)
      await h.call("POST", `/api/desk/acme/questions/${q.id}/answer`, "dee", {
        answer: "noted",
        remember: false,
      });
  });

  it("says where a project and a session are, from the ledger", async () => {
    const name = h.server.orgs.project(P)?.name ?? "";
    const project = await ask("bo", `where is ${name}?`);
    expect(project.found).toBe(true);
    expect(project.text).toMatch(/open sessions/);
    expect(project.text).toContain("Billing service: cy drives");
    expect(project.sources.map((s) => s.route)).toContain(`#/p/${P}/s/billing`);
    // Cy's private session is not Bo's to hear of; the admin is told only that one exists.
    expect(project.text).not.toContain("Rotation runbook");
    expect(project.text).not.toContain("private");
    expect((await ask("ana", `where is ${name}?`)).text).toMatch(
      /1 private one you are not on the list of/,
    );
    const session = await ask("bo", "status of Cutover plan");
    expect(session.text).toContain("Cutover plan: dee drives");
    expect(session.sources[0]?.route).toBe(`#/p/${P}/s/cutover-2`);
  });

  it("posts a project's digest in the project's group", async () => {
    const none = await h.call("POST", "/api/desk/acme/digest", "bo", { projectId: P });
    expect(none.body).toMatchObject({ groupId: null });
    const g = await group("main-room", "bo", ["ana", "cy"], P);
    const res = await h.call("POST", "/api/desk/acme/digest", "bo", { projectId: P });
    expect(res.body).toMatchObject({ groupId: g.groupId });
    const said = messages(g.groupId).pop()?.text ?? "";
    expect(said).toContain("this week");
    expect(said).toContain("Billing service");
    expect(said).not.toContain("Rotation runbook");
    expect(
      (await h.call("POST", "/api/desk/acme/digest", "bo", { projectId: "zeta-main" })).status,
    ).toBe(404);
  });

  it("reminds once per step, tells the lead at the last one, and never of a thing decided", async () => {
    await closeAll();
    const t0 = Date.now();
    const notices = async (user: string) =>
      (await inbox(user)).filter((n) => n.kind === "followup");
    // Three things start to wait: a release gate on Bo, a question for Dee, a mention of Dee.
    const bo = await h.join("bo", "Bo", P, "release", "Zeppelin launch");
    bo.send({ type: "directive", input: { text: "deploy the release", mode: "steer" } });
    const gate = await bo.waitKind("approval.requested");
    const asked = await ask("cy", "What is the budget code for the Zeppelin launch?");
    expect(asked.asked?.to).toBe("bo");
    const room = await group("launch", "cy", ["dee", "ana"]);
    room.socket.send({
      type: "chat.say",
      groupId: room.groupId,
      text: "@dee can you confirm the launch date?",
    });
    await room.socket.waitKind("message.posted");
    const sweep = (hours: number) => h.server.desk.sweepOrg("acme", t0 + hours * HOUR);

    expect(sweep(1)).toBe(0);
    expect(await notices("bo")).toEqual([]);
    // Past the first threshold: each person is reminded once, in the inbox and in the group.
    expect(sweep(5)).toBe(3);
    expect((await notices("bo")).map((n) => n.what).sort()).toEqual([
      "a question from cy: “What is the budget code for the Zeppelin launch?”.",
      "an approval to deploy to prod.",
    ]);
    expect((await notices("dee")).map((n) => n.verb)).toEqual(["reminds you of"]);
    expect(messages(room.groupId).pop()?.text).toMatch(/^@dee, this still waits on you/);
    expect(sweep(5.5)).toBe(0);
    expect(sweep(7)).toBe(0);
    // The second step, once.
    expect(sweep(9)).toBe(3);
    expect((await notices("dee")).map((n) => n.verb)).toEqual(["reminds you again of"]);
    expect(sweep(10)).toBe(0);

    // The manager's view: what is stale and who was reminded; a member reads only their own.
    const lead = (await h.call("GET", "/api/desk/acme/followups", "ana")).body as {
      stale: StaleView[];
      mine: StaleView[];
      canEdit: boolean;
    };
    expect(lead.canEdit).toBe(true);
    const staleGate = lead.stale.find((s) => s.kind === "approval");
    expect(staleGate).toMatchObject({ where: "Zeppelin launch", on: [{ id: "bo" }] });
    expect(staleGate?.reminded.map((r) => `${r.who}:${r.step}`)).toEqual(["bo:1", "bo:2"]);
    const member = (await h.call("GET", "/api/desk/acme/followups", "bo")).body as typeof lead;
    expect(member.stale).toEqual([]);
    expect(member.canEdit).toBe(false);
    expect(member.mine.map((s) => s.kind).sort()).toEqual(["approval", "question"]);

    // Bo decides the gate: it is never reminded again, and its notice goes read.
    bo.send({ type: "vote", approvalId: gate.payload.approvalId, vote: "deny" });
    await bo.wait(() => bo.events().some((e) => e.kind === "approval.voted"));
    await pause(40);
    expect((await notices("bo")).find((n) => n.what.startsWith("an approval"))?.read).toBe(true);
    // The last step: the lead is told instead. The question is handed to her whole.
    expect(sweep(17)).toBe(2);
    expect((await questions("ana")).toMe.map((q) => q.id)).toContain(asked.asked?.questionId);
    expect((await questions("bo")).toMe).toEqual([]);
    const told = (await notices("ana")).map((n) => n.what);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^dee has not answered: cy's question: /);
    expect(told.join(" ")).not.toContain("deploy");
    expect(sweep(40)).toBe(0);
    expect(sweep(400)).toBe(0);
    expect((await h.call("GET", "/api/desk/acme/followups", "ana")).text).not.toContain(
      "an approval to deploy",
    );
  });

  it("snoozes for a day, and hands a thing that is not yours to the lead", async () => {
    await closeAll();
    const t0 = Date.now();
    const room = await group("snooze-room", "ana", ["bo", "cy"]);
    room.socket.send({
      type: "chat.say",
      groupId: room.groupId,
      text: "@bo is the invoice export ready?",
    });
    await pause(30);
    room.socket.send({
      type: "chat.say",
      groupId: room.groupId,
      text: "@cy do you own the tax table?",
    });
    await pause(60);
    const mine = async (user: string) =>
      ((await h.call("GET", "/api/desk/acme/followups", user)).body as { mine: StaleView[] }).mine;
    const waiting = h.server.desk.waiting("acme");
    const forBo = waiting.find(
      (w) => w.kind === "mention" && w.on[0] === "bo" && w.groupId === room.groupId,
    );
    const forCy = waiting.find(
      (w) => w.kind === "mention" && w.on[0] === "cy" && w.groupId === room.groupId,
    );
    // Nobody acts on a thing that waits on someone else.
    expect(
      (
        await h.call("POST", "/api/desk/acme/followups/act", "dee", {
          key: forBo?.key,
          action: "snooze",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.call("POST", "/api/desk/acme/followups/act", "bo", {
          key: forBo?.key,
          action: "snooze",
        })
      ).status,
    ).toBe(200);
    const before = (await inbox("ana")).filter((n) => n.kind === "followup").length;
    expect(
      (
        await h.call("POST", "/api/desk/acme/followups/act", "cy", {
          key: forCy?.key,
          action: "notMine",
        })
      ).status,
    ).toBe(200);
    // Not mine: the lead is told at once, and Cy is not reminded of it after.
    const told = (await inbox("ana")).filter((n) => n.kind === "followup");
    expect(told.length).toBe(before + 1);
    expect(told.pop()?.what).toMatch(/^cy says this is not theirs/);
    const sentAt5 = h.server.desk.sweepOrg("acme", t0 + 5 * HOUR);
    expect(sentAt5).toBe(0);
    expect((await mine("cy")).map((s) => s.key)).not.toContain(forCy?.key);
    // The snooze ends after a day: Bo is reminded then.
    expect(h.server.desk.sweepOrg("acme", t0 + 30 * HOUR)).toBe(1);
    expect((await inbox("bo")).some((n) => n.kind === "followup" && n.ref === forBo?.key)).toBe(
      true,
    );
    // Bo answers in the group: nothing waits, nothing is reminded.
    const bo = await h.chat("bo", "Bo", "acme");
    bo.send({ type: "chat.say", groupId: room.groupId, text: "yes, it is ready" });
    await pause(60);
    expect(h.server.desk.waiting("acme").map((w) => w.key)).not.toContain(forBo?.key);
    expect(h.server.desk.sweepOrg("acme", t0 + 31 * HOUR)).toBe(0);
  });

  it("keeps the follow-up settings in its own field of the policy document, for a lead to set", async () => {
    const store = h.server.store;
    store.writeDoc("policy", {
      ...(store.readDoc("policy") as object),
      egress: { acme: { mode: "open", hosts: [] } },
    });
    expect((await h.call("PUT", "/api/desk/acme/followups", "bo", { firstHours: 2 })).status).toBe(
      403,
    );
    const bad = await h.call("PUT", "/api/desk/acme/followups", "ana", {
      firstHours: 30,
      secondHours: 20,
    });
    expect(bad.status).toBe(400);
    const ok = await h.call("PUT", "/api/desk/acme/followups", "ana", {
      firstHours: 2,
      weeklyDigest: false,
    });
    expect((ok.body as { policy: FollowupPolicy }).policy).toMatchObject({
      firstHours: 2,
      secondHours: 8,
      workingHours: false,
      weeklyDigest: false,
    });
    const doc = store.readDoc("policy") as { egress: unknown; followups: Record<string, unknown> };
    expect(doc.egress).toEqual({ acme: { mode: "open", hosts: [] } });
    expect(Object.keys(doc.followups)).toEqual(["acme"]);
    // Off means off: nothing is reminded.
    await h.call("PUT", "/api/desk/acme/followups", "ana", { enabled: false });
    expect(h.server.desk.sweepOrg("acme", Date.now() + 500 * HOUR)).toBe(0);
  });

  it("is nothing to a person outside the workspace", async () => {
    const q = (await questions("ana")).toMe[0];
    const probes: [string, string, unknown?][] = [
      ["POST", "/api/desk/acme/ask", { question: "What is the staging database?" }],
      ["GET", "/api/desk/acme/questions"],
      ["POST", `/api/desk/acme/questions/${q?.id ?? "q1"}/answer`, { answer: "x" }],
      ["GET", "/api/desk/acme/followups"],
      ["PUT", "/api/desk/acme/followups", { enabled: false }],
      ["POST", "/api/desk/acme/followups/act", { key: "k", action: "snooze" }],
      ["POST", "/api/desk/acme/followups/sweep", {}],
      ["POST", "/api/desk/acme/digest", { projectId: P }],
    ];
    for (const [method, path, body] of probes) {
      const res = await h.call(method, path, "zed", body);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
      expect(res.text).not.toContain("Postgres");
      const nobody = await h.call(method, path, null, body);
      expect(nobody.status).toBe(401);
    }
    // In his own workspace the desk knows nothing of Acme's record.
    const own = (
      await h.call("POST", "/api/desk/zeta/ask", "zed", {
        question: "What is the staging database?",
      })
    ).body as DeskAnswer;
    expect(JSON.stringify(own)).not.toContain("Postgres");
    expect(own.found).toBe(false);
  });
});

describe("the desk on a workspace's own model key", () => {
  let h: Harness;
  const calls: ModelRequest[] = [];
  let reply = "The staging database is Postgres 16. [1]";

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      checkKey: async () => ({ ok: true }),
      listModels: async () => [],
      buildKeyed: (_key, id) => ({
        name: id,
        async complete(req: ModelRequest) {
          if (!req.system) return new ScriptedModel().complete(req);
          calls.push(req);
          return {
            text: reply,
            toolCalls: [],
            done: true,
            usage: { input: 321, output: 12, cacheRead: 0, cacheWrite: 0 },
          };
        },
      }),
    });
    await h.workspace("Acme", "ana", ["bo"]);
    const key = await h.call("PUT", "/api/workspaces/acme/model", "ana", {
      key: "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme",
    });
    expect(key.status).toBe(200);
    h.server.memory("acme").remember({
      scope: { orgId: "acme" },
      kind: "fact",
      key: "db.staging",
      content: "The staging database is Postgres 16 on the host pg-staging.",
      attribution: { userId: "bo", userName: "Bo" },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it("has the workspace's model write the answer from the search results, bounded", async () => {
    const a = (
      await h.call("POST", "/api/desk/acme/ask", "ana", {
        question: "What is the staging database?",
      })
    ).body as DeskAnswer;
    expect(a).toMatchObject({
      found: true,
      by: "model",
      text: "The staging database is Postgres 16. [1]",
    });
    expect(a.sources.map((s) => s.n)).toEqual([1]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tools).toEqual([]);
    expect(calls[0]?.system).toContain("Use only the numbered sources");
    expect(calls[0]?.intentText).toContain("[1] (memory db.staging");
    expect((calls[0]?.intentText ?? "").length).toBeLessThan(4000);
    // The call ran on the workspace's key: its tokens are counted for the person who asked.
    expect(h.server.glance("ana").tokensToday.input).toBe(321);
  });

  it("asks a person when the model says the sources do not answer, and never guesses", async () => {
    reply = NOT_FOUND;
    const a = (
      await h.call("POST", "/api/desk/acme/ask", "ana", {
        question: "What is the staging database port?",
      })
    ).body as DeskAnswer;
    expect(a.found).toBe(false);
    expect(a.text.startsWith(NOT_FOUND)).toBe(true);
    // Bo wrote the entry the question is nearest to: he is the one asked.
    expect(a.asked).toMatchObject({ to: "bo" });
    expect(a.asked?.why).toMatch(/wrote the memory entry db.staging/);
  });
});
