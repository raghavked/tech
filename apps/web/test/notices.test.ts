import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearNotices,
  coveredBy,
  decisionNotice,
  dismissNotice,
  getNotices,
  isPaused,
  MAX_SHOWN,
  NOTICE_MS,
  type Notice,
  notice,
  pauseNotice,
  resumeNotice,
  setNoticeOutcome,
  shownNotices,
  subscribeNotices,
} from "../src/toast.js";

const base = (id: string, patch: Partial<Notice> = {}): Notice => ({
  id,
  kind: "mention",
  who: "Cy",
  verb: "mentioned you in",
  what: "#billing",
  where: "#billing",
  route: "#/c/default/grp_1",
  sticky: false,
  at: Number(id.replace(/\D/g, "")) || 1,
  ...patch,
});

describe("typed notices", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearNotices();
  });
  afterEach(() => {
    clearNotices();
    vi.useRealTimers();
  });

  it("drains news over NOTICE_MS and keeps a decision until it is answered", () => {
    const seen: number[] = [];
    const off = subscribeNotices(() => seen.push(getNotices().length));
    notice(base("n1"));
    notice(base("n2", { kind: "approval", sticky: true, at: 2 }));
    expect(getNotices().map((n) => n.id)).toEqual(["n1", "n2"]);
    vi.advanceTimersByTime(NOTICE_MS - 1);
    expect(getNotices()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(getNotices().map((n) => n.id)).toEqual(["n2"]);
    vi.advanceTimersByTime(NOTICE_MS * 10);
    expect(getNotices().map((n) => n.id)).toEqual(["n2"]);
    expect(decisionNotice()?.id).toBe("n2");
    dismissNotice("n2");
    expect(getNotices()).toEqual([]);
    expect(seen).toEqual([1, 2, 1, 0]);
    off();
  });

  it("replaces a repeat with the same id in place rather than stacking", () => {
    notice(base("n1", { what: "#billing" }));
    notice(base("n3", { at: 3 }));
    notice(base("n1", { what: "#payments" }));
    expect(getNotices().map((n) => `${n.id}:${n.what}`)).toEqual(["n1:#payments", "n3:#billing"]);
  });

  it("shows three and folds the rest into the tail, decisions outranking news", () => {
    notice(base("n1", { at: 1 }));
    notice(base("n2", { at: 2 }));
    notice(base("n3", { at: 3 }));
    notice(base("n4", { at: 4 }));
    const { shown, tail } = shownNotices();
    expect(shown.map((n) => n.id)).toEqual(["n2", "n3", "n4"]);
    expect(tail).toBe(1);
    expect(shown).toHaveLength(MAX_SHOWN);
    notice(base("d1", { kind: "approval", sticky: true, at: 0 }));
    const next = shownNotices();
    expect(next.shown.map((n) => n.id)).toEqual(["n3", "n4", "d1"]);
    expect(next.tail).toBe(2);
  });

  it("shows one approval at a time and folds the others into the queue's tail", () => {
    // Three sessions each ask for an approval: stacked, they covered the page they were over.
    notice(base("a1", { kind: "approval", sticky: true, at: 1 }));
    notice(base("a2", { kind: "gate", sticky: true, at: 2 }));
    notice(base("a3", { kind: "approval", sticky: true, at: 3 }));
    const three = shownNotices();
    expect(three.shown.map((n) => n.id)).toEqual(["a3"]);
    expect(three).toMatchObject({ tail: 2, queued: 2 });
    // `y` / `n` answer the one in view, never one folded away.
    expect(decisionNotice()?.id).toBe("a3");
    // A baton offer and a mention are not the queue's: they show beside the one approval.
    notice(base("h1", { kind: "handoff", sticky: true, at: 4 }));
    notice(base("m1", { at: 5 }));
    const mixed = shownNotices();
    expect(mixed.shown.map((n) => n.id)).toEqual(["a3", "h1", "m1"]);
    expect(mixed).toMatchObject({ tail: 2, queued: 2 });
    // An approval being answered keeps its card (the outcome word lands on it) while the next shows.
    setNoticeOutcome("a3", { busy: true });
    expect(shownNotices().shown.map((n) => n.id)).toContain("a2");
    expect(shownNotices().shown.map((n) => n.id)).toContain("a3");
  });

  it("shows one toast at all on a phone, a decision before news", () => {
    notice(base("m1", { at: 1 }));
    notice(base("a1", { kind: "approval", sticky: true, at: 2 }));
    notice(base("m2", { at: 3 }));
    const { shown, tail, queued } = shownNotices(getNotices(), 1);
    expect(shown.map((n) => n.id)).toEqual(["a1"]);
    expect(tail).toBe(2);
    expect(queued).toBe(0);
    expect(decisionNotice(getNotices(), 1)?.id).toBe("a1");
  });

  it("raises nothing over the page that already shows it", () => {
    const approval = base("a1", { kind: "approval", sticky: true, route: "#/p/e2e-gate/s/s-1" });
    // The open session's own approval is the card in its stream.
    expect(coveredBy(approval, "#/p/e2e-gate/s/s-1")).toBe(true);
    expect(coveredBy(approval, "#/p/e2e-gate/s/s-1?title=Invoice")).toBe(true);
    expect(
      coveredBy({ ...approval, route: "#/p/e2e-gate/s/s-1?title=x" }, "#/p/e2e-gate/s/s-1"),
    ).toBe(true);
    // Another session, the project page, home: the corner is where it is heard.
    expect(coveredBy(approval, "#/p/e2e-gate/s/s-2")).toBe(false);
    expect(coveredBy(approval, "#/p/e2e-gate")).toBe(false);
    expect(coveredBy(approval, "#/")).toBe(false);
    expect(coveredBy(approval, "")).toBe(false);
    // The queue lists approvals, gates and plans; the inbox lists everything.
    expect(coveredBy(approval, "#/approvals")).toBe(true);
    expect(coveredBy(base("g1", { kind: "gate" }), "#/approvals")).toBe(true);
    expect(coveredBy(base("p1", { kind: "plan" }), "#/approvals")).toBe(true);
    expect(coveredBy(base("h1", { kind: "handoff", route: "#/p/a/s/b" }), "#/approvals")).toBe(
      false,
    );
    expect(coveredBy(base("m1"), "#/inbox")).toBe(true);
    expect(coveredBy(base("h1", { kind: "handoff", route: "#/p/a/s/b" }), "#/inbox")).toBe(true);
    // A mention is covered by the chat it was said in, and by nothing else.
    expect(coveredBy(base("m1"), "#/c/default/grp_1")).toBe(true);
    expect(coveredBy(base("m1"), "#/c/default/grp_2")).toBe(false);
  });

  it("pauses the life line on hover and resumes the rest of it", () => {
    notice(base("n1"));
    vi.advanceTimersByTime(NOTICE_MS / 2);
    pauseNotice("n1");
    expect(isPaused("n1")).toBe(true);
    vi.advanceTimersByTime(NOTICE_MS * 2);
    expect(getNotices()).toHaveLength(1);
    resumeNotice("n1");
    expect(isPaused("n1")).toBe(false);
    vi.advanceTimersByTime(NOTICE_MS / 2 - 1);
    expect(getNotices()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getNotices()).toHaveLength(0);
  });

  it("carries the outcome of pressing it, and y/n skip a notice that is already answered", () => {
    notice(base("d1", { kind: "handoff", sticky: true, at: 1 }));
    notice(base("d2", { kind: "approval", sticky: true, at: 2 }));
    setNoticeOutcome("d2", { busy: true });
    expect(getNotices().find((n) => n.id === "d2")?.outcome).toEqual({ busy: true });
    expect(decisionNotice()?.id).toBe("d1");
    setNoticeOutcome("d2", undefined);
    expect(getNotices().find((n) => n.id === "d2")?.outcome).toBeUndefined();
    expect(decisionNotice()?.id).toBe("d2");
  });
});
