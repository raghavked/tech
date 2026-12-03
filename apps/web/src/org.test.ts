import { describe, expect, it } from "vitest";
import { costAt, rangeOf, toneOf, usd, usedOf } from "./org.js";

describe("the small parts of the organisation cards", () => {
  it("says an estimate as money", () => {
    expect(usd(12.4)).toBe("$12.40");
    expect(usd(0)).toBe("$0.00");
    expect(usd(0.004)).toBe("under $0.01");
    expect(usd(1250.4)).toBe("$1,250");
  });

  it("prices tokens at a blended rate, and says nothing without one", () => {
    expect(costAt(2_000_000, 3.5)).toBe(7);
    expect(costAt(2_000_000, null)).toBeNull();
  });

  it("says a use against its limit, and where it stands", () => {
    expect(usedOf({ limit: null, used: 4800, cost: null })).toBe("4.8k");
    expect(usedOf({ limit: 2000, used: 2400, cost: 0.004 })).toBe("2.4k of 2k");
    expect(toneOf({ limit: null, used: 4800, cost: null })).toBe("none");
    expect(toneOf({ limit: 1000, used: 100, cost: null })).toBe("ok");
    expect(toneOf({ limit: 1000, used: 800, cost: null })).toBe("near");
    expect(toneOf({ limit: 1000, used: 1000, cost: null })).toBe("over");
  });

  it("says where a page of people stands", () => {
    const people = Array.from({ length: 6 }, (_, i) => ({
      id: `p${i}`,
      name: `P ${i}`,
      email: null,
      role: "member" as const,
      teams: [],
    }));
    expect(rangeOf({ offset: 25, total: 31, people })).toEqual({ from: 26, to: 31, total: 31 });
    expect(rangeOf({ offset: 0, total: 0, people: [] })).toEqual({ from: 0, to: 0, total: 0 });
  });
});
