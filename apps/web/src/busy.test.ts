import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getJson, HttpError, sendJson } from "./api.js";
import { busyLine, busyRefusal, busyState, fetchRead, kindOf, resetBusy, waitOf } from "./busy.js";

/** A 503 as the server sends it while it loads or while its database is away. */
const busy = (body: unknown, retryAfter: string | null = "1") =>
  new Response(JSON.stringify(body), {
    status: 503,
    headers: {
      "content-type": "application/json",
      ...(retryAfter ? { "retry-after": retryAfter } : {}),
    },
  });
const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const read = busyState;

describe("the server says it is busy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetBusy();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads how long to wait from Retry-After, within a second and half a minute", () => {
    expect(waitOf("3")).toBe(3000);
    expect(waitOf("0")).toBe(1000);
    expect(waitOf("600")).toBe(30000);
    expect(waitOf(null)).toBe(2000);
    expect(waitOf("soon")).toBe(2000);
    const now = Date.parse("2026-12-02T10:00:00Z");
    expect(waitOf("Wed, 02 Dec 2026 10:00:05 GMT", now)).toBe(5000);
  });

  it("names what is going on from the body, and says when it tries again", () => {
    expect(kindOf({ ok: false, loading: true })).toBe("loading");
    expect(kindOf({ ok: false, database: "away" })).toBe("database");
    expect(kindOf(null)).toBe("busy");
    const at = 1_000_000;
    expect(busyLine({ kind: "loading", retryAt: at + 3000 }, at)).toBe(
      "The server is starting up. Trying again in 3 seconds.",
    );
    expect(busyLine({ kind: "database", retryAt: at + 900 }, at)).toBe(
      "The server cannot reach its database right now. Trying again in 1 second.",
    );
    expect(busyLine({ kind: "busy", retryAt: at - 5 }, at)).toBe(
      "The server is busy. Trying again now.",
    );
  });

  it("a read waits out a 503 and asks again by itself: the caller sees only the answer", async () => {
    const answers = [
      busy({ ok: false, loading: true }),
      busy({ ok: false, loading: true }),
      ok({ n: 7 }),
    ];
    const fetchMock = vi.fn(async () => answers.shift() as Response);
    vi.stubGlobal("fetch", fetchMock);
    let got: unknown = null;
    let failed: unknown = null;
    void getJson<{ n: number }>("/api/rail?user=ana")
      .then((v) => {
        got = v;
      })
      .catch((e: unknown) => {
        failed = e;
      });
    await vi.advanceTimersByTimeAsync(0);
    // The first 503: the line is up, nothing was thrown, nothing answered yet.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(read()?.kind).toBe("loading");
    expect(got).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(got).toEqual({ n: 7 });
    expect(failed).toBeNull();
    // The first answer takes the line down.
    expect(read()).toBeNull();
  });

  it("passes anything that is not a 503 straight through", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 404, statusText: "Not Found" })),
    );
    expect((await fetchRead("/api/projects/nope")).status).toBe(404);
    await expect(getJson("/api/projects/nope")).rejects.toMatchObject({ status: 404 });
    expect(read()).toBeNull();
  });

  it("a write that meets a busy server is not sent twice and fails with a sentence, not a status", async () => {
    const fetchMock = vi.fn(async () => busy({ ok: false, database: "away" }, "5"));
    vi.stubGlobal("fetch", fetchMock);
    const err = await sendJson("POST", "/api/workspaces?user=ana", { name: "Acme" }).catch(
      (e: unknown) => e,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as Error).message).toBe(
      "The server cannot reach its database right now. Nothing was changed. Try again in a moment.",
    );
    expect((err as Error).message).not.toMatch(/503|Service Unavailable/);
    expect(busyRefusal({ loading: true })).toContain("starting up");
    // The line is up until a read is answered.
    expect(read()?.kind).toBe("database");
  });
});
