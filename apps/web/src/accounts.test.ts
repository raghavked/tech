import { describe, expect, it } from "vitest";
import { AccountRefusal, resetTokenOf } from "./accounts.js";
import { parseHash } from "./router.js";

describe("built-in accounts in the browser", () => {
  it("reads a reset link's token from the address, and nothing else as one", () => {
    const token = "Zk3v9Qw1_-abcdefghijklmnopqrstuvwxyz0123456";
    expect(resetTokenOf(`#/reset/${token}`)).toBe(token);
    for (const hash of [
      "#/",
      "#/reset/",
      "#/reset/short",
      `#/reset/${token}/more`,
      `#/join/${token}`,
    ])
      expect(resetTokenOf(hash)).toBeNull();
    // The router sends an address it does not know home, where the sign-in step reads the link.
    expect(parseHash(`#/reset/${token}`)).toEqual({ name: "home" });
  });

  it("carries the field a refusal is about, so the form can tie the sentence to it", () => {
    const refused = new AccountRefusal("That email already has an account.", 409, "email");
    expect(refused).toMatchObject({ status: 409, field: "email" });
    expect(refused.message).toBe("That email already has an account.");
  });
});
