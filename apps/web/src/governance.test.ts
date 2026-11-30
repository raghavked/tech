import { describe, expect, it } from "vitest";
import {
  type AuditRow,
  auditHref,
  auditQuery,
  capTone,
  filterCount,
  NO_FILTERS,
  nearOrOver,
  parseTokens,
  rowTotals,
  tokensField,
} from "./governance.js";
import { parseHash } from "./router.js";

describe("a spend limit as a person types it", () => {
  it("reads tokens in the words the app shows them in", () => {
    expect(parseTokens("2M")).toBe(2_000_000);
    expect(parseTokens("150k")).toBe(150_000);
    expect(parseTokens("0.5m")).toBe(500_000);
    expect(parseTokens("2,000,000")).toBe(2_000_000);
    expect(parseTokens(" 300 ")).toBe(300);
  });

  it("takes empty and zero as no limit, and refuses what is not a number of tokens", () => {
    expect(parseTokens("")).toBeNull();
    expect(parseTokens("0")).toBeNull();
    expect(parseTokens("lots")).toBeUndefined();
    expect(parseTokens("-5")).toBeUndefined();
    expect(parseTokens("2 million")).toBeUndefined();
    expect(parseTokens("9999999999999b")).toBeUndefined();
  });

  it("shows a limit the way it is read back", () => {
    expect(tokensField(null)).toBe("");
    expect(tokensField(2_000_000)).toBe("2M");
    expect(parseTokens(tokensField(150_000))).toBe(150_000);
  });
});

describe("where a cap stands", () => {
  it("is near from 80% and over at the limit", () => {
    expect(capTone({ limit: null, used: 10 })).toBe("none");
    expect(capTone({ limit: 100, used: 79 })).toBe("under");
    expect(capTone({ limit: 100, used: 80 })).toBe("near");
    expect(capTone({ limit: 100, used: 100 })).toBe("over");
  });

  it("lists who is near or over, the ones over first, once each", () => {
    const person = (id: string, day: number, month: number) => ({
      id,
      name: id,
      own: false,
      day: { limit: 100, used: day },
      month: { limit: 1000, used: month },
    });
    const rows = nearOrOver({
      people: [person("cy", 85, 100), person("ana", 10, 10), person("bo", 120, 990)],
    });
    expect(rows.map((r) => [r.id, r.tone, r.period])).toEqual([
      ["bo", "over", "day"],
      ["cy", "near", "day"],
    ]);
    expect(nearOrOver({ people: [person("dee", 5, 1000)] })[0]).toMatchObject({
      tone: "over",
      period: "month",
    });
  });
});

describe("the audit page's query", () => {
  it("sends only the filters that are set, and the page", () => {
    expect(auditQuery(NO_FILTERS)).toBe("");
    const f = { ...NO_FILTERS, person: "bo", dest: " example.com ", changed: true };
    expect(auditQuery(f, { limit: 50, offset: 100 })).toBe(
      "person=bo&dest=example.com&changed=1&limit=50&offset=100",
    );
    expect(filterCount(f)).toBe(3);
    expect(filterCount(NO_FILTERS)).toBe(0);
  });

  it("counts what a row touched and changed", () => {
    const counts = {
      filesRead: 2,
      memoryRead: 1,
      hosts: 1,
      connectorsRead: 0,
      skillsRead: 1,
      filesChanged: 3,
      commands: 1,
      sends: 0,
      memoryWritten: 1,
      planSteps: 2,
    };
    expect(rowTotals({ counts } as AuditRow)).toEqual({ touched: 5, changed: 7 });
  });

  it("has an address of its own, with a session when one is named", () => {
    expect(auditHref("acme")).toBe("#/audit/acme");
    expect(auditHref("acme", "plan 1")).toBe("#/audit/acme?session=plan%201");
    expect(parseHash("#/audit/acme?session=plan%201")).toEqual({
      name: "audit",
      orgId: "acme",
      session: "plan 1",
    });
    expect(parseHash("#/audit")).toEqual({ name: "audit", orgId: null, session: null });
  });
});
