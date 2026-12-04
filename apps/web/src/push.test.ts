import { describe, expect, it } from "vitest";
import { copy } from "./copy.js";
import { deviceLabel, keyBytes, pushSupported } from "./push.js";

describe("this device, as the list names it", () => {
  it("reads a browser and a system out of a user agent", () => {
    const cases: [string, string][] = [
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
        "Chrome on macOS",
      ],
      [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
        "Edge on Windows",
      ],
      [
        "Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0",
        "Firefox on Linux",
      ],
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
        "Safari on macOS",
      ],
      [
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
        "Safari on iPhone",
      ],
      [
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
        "Chrome on Android",
      ],
      ["something else entirely", "A browser"],
    ];
    for (const [ua, label] of cases) expect(deviceLabel(ua), ua).toBe(label);
  });

  it("turns the server's public key into the bytes the browser subscribes with", () => {
    // 65 bytes of an uncompressed P-256 point, base64url without padding.
    const key =
      "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";
    const bytes = keyBytes(key);
    expect(bytes).toHaveLength(65);
    expect(bytes[0]).toBe(4);
    expect(Buffer.from(bytes).toString("base64url")).toBe(key);
  });

  it("says a place with no service worker cannot be reached, without asking it anything", () => {
    // vitest has no window: the same answer the desktop shell's webview gets.
    expect(pushSupported()).toBe(false);
  });
});

describe("the words of Settings, Notifications", () => {
  it("are plain sentences: no dashes for effect, no exclamation marks", () => {
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") strings.push(v);
      else if (typeof v === "function")
        strings.push(String((v as (...a: string[]) => string)("a", "b", "c")));
      else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
    };
    walk(copy.push);
    expect(strings.length).toBeGreaterThan(30);
    for (const s of strings) expect(s, s).not.toMatch(/[—–!]/);
    // The button is named exactly as a person is told to look for it.
    expect(copy.push.turnOn).toBe("Turn on notifications on this device");
    expect(copy.push.turnOff).toBe("Turn off on this device");
  });
});
