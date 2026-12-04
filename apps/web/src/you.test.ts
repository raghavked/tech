/**
 * What waits on the person, said by the server (you.ts): a list is read again only when its
 * mark moved, a socket that says the figures stops the tab asking, and a tab with no socket
 * asks the one route seldom.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyYou, resetYou, watchYou, YOU_FALLBACK_MS, youLive, youOnSocket } from "./you.js";

const figures = (inbox: string, glance: string, chat: string) => ({
  type: "you",
  inbox: 0,
  glance: 0,
  chat: 0,
  marks: { inbox, glance, chat },
});

/** A socket as the browser gives one: listeners, a state, and what was sent on it. */
class FakeSocket extends EventTarget {
  readyState = 1;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  say(data: unknown): void {
    const e = new Event("message") as Event & { data: string };
    e.data = typeof data === "string" ? data : JSON.stringify(data);
    this.dispatchEvent(e);
  }
  shut(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

describe("the figures the server says", () => {
  let asked: string[];
  let answer: unknown;
  beforeEach(() => {
    vi.useFakeTimers();
    resetYou();
    asked = [];
    answer = figures("i0", "g0", "c0");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        asked.push(String(url));
        return new Response(JSON.stringify(answer), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });
  afterEach(() => {
    resetYou();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads a list again only when its mark moved", () => {
    const read = { inbox: 0, glance: 0, chat: 0 };
    watchYou("inbox", "ana", () => {
      read.inbox += 1;
    });
    watchYou("glance", "ana", () => {
      read.glance += 1;
    });
    watchYou("chat", "ana", () => {
      read.chat += 1;
    });
    // The first reading has nothing to compare with: every list is read once.
    expect(applyYou(figures("i1", "g1", "c1"))).toEqual(["inbox", "glance", "chat"]);
    expect(read).toEqual({ inbox: 1, glance: 1, chat: 1 });
    // The same reading again reads nothing.
    expect(applyYou(figures("i1", "g1", "c1"))).toEqual([]);
    expect(read).toEqual({ inbox: 1, glance: 1, chat: 1 });
    // One mark moved: one list.
    expect(applyYou(figures("i2", "g1", "c1"))).toEqual(["inbox"]);
    expect(read).toEqual({ inbox: 2, glance: 1, chat: 1 });
    // What is not a reading is left alone.
    expect(applyYou({ type: "you" })).toEqual([]);
    expect(applyYou(null)).toEqual([]);
    expect(read).toEqual({ inbox: 2, glance: 1, chat: 1 });
  });

  it("asks a socket once to be told, and does not ask the route while one tells", async () => {
    let read = 0;
    const stop = watchYou("inbox", "ana", () => {
      read += 1;
    });
    const ws = new FakeSocket();
    youOnSocket(ws as unknown as WebSocket);
    expect(ws.sent).toEqual(['{"type":"you"}']);
    // Nothing said yet: the tab still asks for itself.
    expect(youLive()).toBe(false);
    ws.say({ type: "event", event: { kind: "note.added" } });
    expect(read).toBe(0);
    ws.say(figures("i1", "g1", "c1"));
    expect(youLive()).toBe(true);
    expect(read).toBe(1);
    await vi.advanceTimersByTimeAsync(YOU_FALLBACK_MS * 4);
    expect(asked).toEqual([]);
    ws.say(figures("i2", "g1", "c1"));
    expect(read).toBe(2);

    // The socket closes: the route is asked at its slow pace, and a list is read when a
    // mark moved while nobody was telling.
    ws.shut();
    expect(youLive()).toBe(false);
    answer = figures("i2", "g1", "c1");
    await vi.advanceTimersByTimeAsync(YOU_FALLBACK_MS + 10);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("/api/you?user=ana");
    expect(read).toBe(2);
    answer = figures("i3", "g1", "c1");
    await vi.advanceTimersByTimeAsync(YOU_FALLBACK_MS);
    expect(asked).toHaveLength(2);
    expect(read).toBe(3);

    // Nothing on screen needs the figures any more: nobody asks.
    stop();
    await vi.advanceTimersByTimeAsync(YOU_FALLBACK_MS * 3);
    expect(asked).toHaveLength(2);
  });
});
