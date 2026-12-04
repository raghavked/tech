import { describe, expect, it } from "vitest";
import { type DirectoryToken, liveTokens, scimBaseUrl } from "./directory.js";
import { capText, type MoneySpend, moneyChange, moneyRows, parseUsd, usdField } from "./money.js";

const use = (cost: number | null = null) => ({ limit: null, used: 0, cost });
const periods = (day: number | null = null, month: number | null = null) => ({
  day: use(day),
  month: use(month),
});

const view = (money?: MoneySpend["policy"]["money"]): MoneySpend => ({
  policy: money ? { money } : {},
  canManage: true,
  workspace: periods(1.5, 20),
  mine: periods(),
  people: [{ id: "bo", name: "Bo", ...periods(0.2, 3) }],
  providers: [{ provider: "openai", ...periods() }],
  teams: [{ id: "t1", name: "Payments", ...periods(null, 7) }],
  projects: [{ id: "p1", name: "API", teamId: "t1", ...periods() }],
  estimate: { asOf: null },
});

const none = { day: null, month: null };
const caps = (over: Partial<NonNullable<MoneySpend["policy"]["money"]>> = {}) => ({
  workspace: none,
  person: none,
  people: {},
  providers: {},
  teams: {},
  projects: {},
  ...over,
});

describe("a limit of a hundred dollars or more with cents", () => {
  it("is said to the cent, as it was typed", () => {
    const words = { day: "a day", month: "a month" };
    expect(capText({ day: null, month: 150.5 }, words)).toBe("$150.50 a month");
    expect(capText({ day: 50, month: 1200 }, words)).toBe("$50.00 a day, $1,200 a month");
    expect(capText({ day: 12.5, month: 1234.56 }, words)).toBe("$12.50 a day, $1,234.56 a month");
  });
});

describe("limits typed as money", () => {
  it("reads dollars as a person types them", () => {
    expect(parseUsd("")).toBeNull();
    expect(parseUsd("  ")).toBeNull();
    expect(parseUsd("50")).toBe(50);
    expect(parseUsd("$1,250.50")).toBe(1250.5);
    expect(parseUsd(".5")).toBe(0.5);
    expect(parseUsd("0")).toBeNull();
    // Not an amount: more than cents, a word, a negative, tokens' shorthand, too much.
    expect(parseUsd("12.345")).toBeUndefined();
    expect(parseUsd("fifty")).toBeUndefined();
    expect(parseUsd("-5")).toBeUndefined();
    expect(parseUsd("2M")).toBeUndefined();
    expect(parseUsd("99999999999")).toBeUndefined();
    expect(usdField(null)).toBe("");
    expect(usdField(50)).toBe("50");
    expect(usdField(12.5)).toBe("12.50");
  });

  it("says a limit as a sentence does", () => {
    const words = { day: "a day", month: "a month" };
    expect(capText({ day: 50, month: null }, words)).toBe("$50.00 a day");
    expect(capText({ day: 5, month: 1200 }, words)).toBe("$5.00 a day, $1,200 a month");
  });

  it("lists the limits that are set, with what the period has cost by estimate", () => {
    expect(moneyRows(view())).toEqual([]);
    const rows = moneyRows(
      view(
        caps({
          workspace: { day: null, month: 500 },
          person: { day: 5, month: null },
          people: { bo: { day: 9, month: null }, gone: { day: 1, month: null } },
          teams: { t1: { day: null, month: 100 } },
          providers: { openai: { day: 2, month: null } },
        }),
      ),
    );
    expect(rows.map((r) => [r.kind, r.id, r.name])).toEqual([
      ["workspace", "", null],
      ["person", "", null],
      ["people", "bo", "Bo"],
      // A person the view no longer lists is named by their id.
      ["people", "gone", "gone"],
      ["teams", "t1", "Payments"],
      ["providers", "openai", "openai"],
    ]);
    expect(rows[0]?.cost).toEqual({ day: 1.5, month: 20 });
    expect(rows[1]?.cost).toBeNull();
    expect(rows[2]?.cost).toEqual({ day: 0.2, month: 3 });
  });

  it("changes one limit and keeps the others of its kind", () => {
    const v = view(caps({ teams: { t1: { day: null, month: 100 } } }));
    expect(moneyChange(v, "workspace", "", { day: 5, month: null })).toEqual({
      money: { workspace: { day: 5, month: null } },
    });
    expect(moneyChange(v, "teams", "t2", { day: 3, month: null })).toEqual({
      money: { teams: { t1: { day: null, month: 100 }, t2: { day: 3, month: null } } },
    });
    // An empty limit takes it away.
    expect(moneyChange(v, "teams", "t1", none)).toEqual({ money: { teams: {} } });
    expect(moneyChange(view(), "people", "bo", { day: 1, month: null })).toEqual({
      money: { people: { bo: { day: 1, month: null } } },
    });
  });
});

describe("the small parts of directory sync", () => {
  it("gives the identity provider the address the API is served at", () => {
    expect(scimBaseUrl("/api/scim/v2", "https://henosis.example.com/")).toBe(
      "https://henosis.example.com/api/scim/v2",
    );
    expect(scimBaseUrl("/api/scim/v2", "http://127.0.0.1:4173")).toBe(
      "http://127.0.0.1:4173/api/scim/v2",
    );
    // The desktop shell knows its server's own address: that is the one to give.
    expect(scimBaseUrl("/api/scim/v2", "tauri://localhost", "https://henosis.example.com")).toBe(
      "https://henosis.example.com/api/scim/v2",
    );
  });

  it("lists the tokens that still work, newest first", () => {
    const t = (id: string, createdAt: string, revokedAt: string | null = null): DirectoryToken => ({
      id,
      label: id,
      createdBy: "ana",
      createdByName: "Ana",
      createdAt,
      lastUsedAt: null,
      revokedAt,
    });
    expect(
      liveTokens([
        t("old", "2026-11-01T00:00:00.000Z"),
        t("revoked", "2026-11-20T00:00:00.000Z", "2026-11-21T00:00:00.000Z"),
        t("new", "2026-12-01T00:00:00.000Z"),
      ]).map((x) => x.id),
    ).toEqual(["new", "old"]);
  });
});
