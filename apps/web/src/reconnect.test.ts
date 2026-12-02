/**
 * The wait before a re-dial, and the question asked meanwhile: during a long wait the client
 * asks the server's health route every two seconds and dials soon after it answers, so a
 * restart of two seconds does not cost a person the rest of a fifteen-second wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROBE_EVERY_MS, PROBE_SPREAD_MS, Reconnector } from "./reconnect.js";

const g = globalThis as Record<string, unknown>;
let saved: Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  saved = {
    addEventListener: g.addEventListener,
    removeEventListener: g.removeEventListener,
    document: g.document,
  };
  g.addEventListener = () => {};
  g.removeEventListener = () => {};
  g.document = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(g, saved);
});

describe("Reconnector", () => {
  it("dials soon after the server answers, not at the end of a long wait", async () => {
    let dials = 0;
    let up = false;
    const r = new Reconnector(
      () => {
        dials += 1;
      },
      async () => up,
    );
    r.hint(12_000);
    const delay = r.schedule();
    expect(delay).toBeGreaterThanOrEqual(9_000);

    // Down: asked once, no dial.
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS);
    expect(dials).toBe(0);
    // Up: the next question is answered yes, and the dial follows within the spread.
    up = true;
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS + PROBE_SPREAD_MS);
    expect(dials).toBe(1);
    // The long wait it replaced does not dial a second time.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(dials).toBe(1);
  });

  it("waits the whole delay while the server does not answer", async () => {
    let dials = 0;
    let asked = 0;
    const r = new Reconnector(
      () => {
        dials += 1;
      },
      async () => {
        asked += 1;
        return false;
      },
    );
    r.hint(8_000);
    const delay = r.schedule();
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(dials).toBe(0);
    expect(asked).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(dials).toBe(1);
  });

  it("does not ask during a short wait, and stops asking when cancelled", async () => {
    let asked = 0;
    const r = new Reconnector(
      () => {},
      async () => {
        asked += 1;
        return false;
      },
    );
    // The first dial after a drop is half a second away: nothing to ask.
    r.schedule();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(0);

    r.hint(12_000);
    r.schedule();
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS);
    expect(asked).toBe(1);
    r.cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toBe(1);
  });

  it("asks nothing while the tab is hidden", async () => {
    let asked = 0;
    (g.document as { visibilityState: string }).visibilityState = "hidden";
    const r = new Reconnector(
      () => {},
      async () => {
        asked += 1;
        return true;
      },
    );
    r.hint(12_000);
    r.schedule();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(asked).toBe(0);
    r.cancel();
  });
});
