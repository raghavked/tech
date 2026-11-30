/**
 * The firewall in the stream and the client's helpers: a step the firewall refused reads as
 * refused (not done, not failed) with a notice a person can act on; a link from a notification
 * names the workspace and the host to fill in.
 */
import { Session } from "@henosis/kernel";
import { DEFAULT_SESSION_POLICY, MAIN_BRANCH, type ToolCall } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { allowFromHash, allowHref, isAllowed, type NetworkView, webTarget } from "./network.js";
import { BlockFolder, blocksOf, describeCall, stepLine } from "./stream/blocks.js";

const M = MAIN_BRANCH;

function refusedSession() {
  const s = Session.create("s", "Demo", DEFAULT_SESSION_POLICY);
  s.join(M, { id: "ana", kind: "human", name: "Ana" }, "owner");
  s.join(M, { id: "agent", kind: "agent", name: "Agent" }, "contributor");
  s.directive(M, "ana", { text: "Summarise https://docs.example.com/pricing" });
  s.turnStarted(M, "agent");
  const fetch: ToolCall = {
    id: "c1",
    name: "web.fetch",
    args: { url: "https://docs.example.com/pricing" },
    risk: "read",
  };
  const write: ToolCall = {
    id: "c2",
    name: "workspace.write",
    args: { path: "a.md", content: "x" },
    risk: "write",
  };
  s.modelCompleted(M, "agent", "Reading.", [fetch, write], "scripted-v1");
  const reason =
    "docs.example.com is not on Acme's allowed list. An admin can allow it in Settings, Workspace.";
  s.toolRequested(M, "agent", fetch);
  s.recordEgressRefused(M, "agent", {
    callId: "c1",
    host: "docs.example.com",
    code: "not_allowed",
    reason,
  });
  s.toolCompleted(M, "agent", { callId: "c1", ok: false, output: reason });
  s.toolRequested(M, "agent", write);
  s.toolCompleted(M, "agent", { callId: "c2", ok: false, output: "disk full" });
  return { s, reason };
}

describe("a refused step in the stream", () => {
  it("reads as refused, never as done or failed, and is followed by the notice", () => {
    const { s, reason } = refusedSession();
    const events = s.log.eventsOf(M);
    const blocks = blocksOf(events, s.state(M), "ana");
    const agent = blocks.find((b) => b.kind === "agent");
    if (agent?.kind !== "agent") throw new Error("no agent block");
    const [fetched, wrote] = agent.steps;
    expect(fetched).toMatchObject({ ok: false, why: "refused", result: "refused" });
    expect(stepLine(fetched as never)).toBe("Read docs.example.com/pricing");
    // A tool that failed on its own still says failed.
    expect(wrote).toMatchObject({ ok: false, why: "failed", result: "failed" });
    const notice = blocks.find((b) => b.kind === "egress");
    expect(notice).toMatchObject({
      kind: "egress",
      callId: "c1",
      host: "docs.example.com",
      code: "not_allowed",
      reason,
    });
    // The incremental fold gives the same rows as the whole-log fold.
    const folder = new BlockFolder();
    for (let i = 1; i <= events.length; i++) folder.sync(events.slice(0, i), s.state(M), "ana");
    expect(folder.blocks).toEqual(blocks);
  });

  it("words the web tools as a person would", () => {
    const call = (name: string, args: Record<string, unknown>): ToolCall => ({
      id: "x",
      name,
      args,
      risk: "read",
    });
    expect(
      describeCall(call("web.fetch", { url: "https://docs.example.com/pricing" })),
    ).toMatchObject({
      ask: "read docs.example.com/pricing",
      doing: "Reading docs.example.com/pricing",
      done: "Read docs.example.com/pricing",
      verb: "read",
      object: "docs.example.com/pricing",
    });
    expect(
      describeCall(call("web.send", { url: "https://hooks.example.com/in", body: "{}" })),
    ).toMatchObject({
      ask: "send data to hooks.example.com/in",
      doing: "Sending to hooks.example.com/in",
      tried: "Send to hooks.example.com/in",
    });
    // A long path is left off: the host says where.
    expect(webTarget(`https://example.com/${"a".repeat(60)}?token=1`)).toBe("example.com");
    expect(webTarget("https://example.com/")).toBe("example.com");
    expect(webTarget("nonsense")).toBe("nonsense");
  });
});

describe("the link into the setting", () => {
  it("names the workspace and the host to fill in", () => {
    const href = allowHref("acme", "api.example.com:8443");
    expect(href).toBe("#/settings?workspace=acme&allow=api.example.com%3A8443");
    expect(allowFromHash(href)).toEqual({ workspace: "acme", host: "api.example.com:8443" });
    expect(allowFromHash("#/settings?allow=example.com")).toEqual({
      workspace: null,
      host: "example.com",
    });
    expect(allowFromHash("#/settings")).toBeNull();
    expect(allowFromHash("#/settings?allow=")).toBeNull();
    expect(allowFromHash("#/inbox?allow=example.com")).toBeNull();
  });

  it("knows when the entry a refusal asked for is on the list", () => {
    const view = { egress: { mode: "allowlist", hosts: ["docs.example.com"] } } as NetworkView;
    expect(isAllowed(view, "docs.example.com")).toBe(true);
    expect(isAllowed(view, "other.example.com")).toBe(false);
    expect(isAllowed(null, "docs.example.com")).toBe(false);
  });
});
