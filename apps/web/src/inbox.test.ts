/**
 * The inbox's pure half: what "Mark all read" may settle, and the chip counts under a scope.
 */
import { describe, expect, it } from "vitest";
import type { Notification } from "./api.js";
import { filterCounts, groupOf, unreadNews } from "./inbox.js";

const item = (id: string, kind: Notification["kind"], read = false): Notification => ({
  id,
  userId: "ana",
  kind,
  title: id,
  body: "Checkout · for you",
  link: "henosis://p/billing/s/checkout",
  at: 1,
  read,
});

describe("mark all read", () => {
  const items = [
    item("a1", "approval"),
    item("p1", "plan"),
    item("h1", "handoff"),
    item("c1", "contention"),
    item("m1", "mention"),
    item("d1", "done"),
    item("j1", "joined"),
    item("m0", "mention", true),
  ];

  it("settles the unread news and leaves every decision waiting", () => {
    expect(unreadNews(items).map((n) => n.id)).toEqual(["m1", "d1", "j1"]);
    // what stops until Ana acts is still hers afterwards: the page cannot say "Nothing new."
    const after = items.map((n) =>
      unreadNews(items).some((x) => x.id === n.id) ? { ...n, read: true } : n,
    );
    expect(after.filter((n) => groupOf(n) === "needs-you").map((n) => n.id)).toEqual([
      "a1",
      "p1",
      "h1",
      "c1",
    ]);
  });

  it("has nothing to offer when only decisions are unread", () => {
    expect(unreadNews([item("a1", "approval"), item("m0", "mention", true)])).toEqual([]);
  });
});

describe("the chips count the rows they open", () => {
  it("under Unread a chip counts the unread rows only", () => {
    const items = [
      item("a1", "approval"),
      item("a2", "approval", true),
      item("a3", "approval", true),
      item("m1", "mention", true),
    ];
    const unread = items.filter((n) => !n.read);
    expect(filterCounts(unread)).toMatchObject({ approvals: 1, mentions: 0, "needs-you": 1 });
    expect(filterCounts(items)).toMatchObject({ approvals: 3, mentions: 1, done: 3 });
  });
});
