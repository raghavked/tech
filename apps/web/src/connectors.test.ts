/**
 * Connectors in the client: which connectors each Settings card lists, and how the stream
 * words a connector set aside and a result the reader may not see (docs/24_connectors.md).
 */
import { Session } from "@henosis/kernel";
import { DEFAULT_SESSION_POLICY, MAIN_BRANCH, type ToolCall } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import {
  type ConnectorsListing,
  type ConnectorView,
  connectorsOf,
  othersPersonal,
} from "./connectors.js";
import { copy } from "./copy.js";
import { blocksOf } from "./stream/blocks.js";

const M = MAIN_BRANCH;

const connector = (over: Partial<ConnectorView>): ConnectorView => ({
  id: "c1",
  name: "Tracker",
  label: "Tracker",
  slug: "tracker",
  url: "",
  host: "tracker.example.com",
  scope: "workspace",
  owner: null,
  ownerName: null,
  sharedWith: [],
  auth: null,
  addedBy: "ana",
  addedByName: "Ana",
  addedAt: "2026-01-01T00:00:00.000Z",
  status: "ok",
  statusNote: "",
  checkedAt: null,
  tools: [],
  mine: false,
  canManage: false,
  ...over,
});

describe("which connectors a card lists", () => {
  const listing: ConnectorsListing = {
    connectors: [
      connector({}),
      connector({ id: "c2", name: "Mailbox", scope: "personal", owner: "ana", ownerName: "Ana" }),
      connector({
        id: "c3",
        name: "Calendar",
        scope: "personal",
        owner: "bo",
        ownerName: "Bo",
        sharedWith: [{ id: "ana", name: "Ana" }],
      }),
      connector({ id: "c4", name: "Notes", scope: "personal", owner: "cy", ownerName: "Cy" }),
    ],
    canManage: true,
    configured: true,
    strict: true,
    people: [],
    max: 40,
  };

  it("the workspace card lists the workspace's; a person's own card theirs and the ones shared with them", () => {
    expect(connectorsOf(listing, "workspace", "ana").map((c) => c.name)).toEqual(["Tracker"]);
    expect(connectorsOf(listing, "personal", "ana").map((c) => c.name)).toEqual([
      "Mailbox",
      "Calendar",
    ]);
    expect(connectorsOf(listing, "personal", "bo").map((c) => c.name)).toEqual(["Calendar"]);
    expect(connectorsOf(null, "personal", "ana")).toEqual([]);
  });

  it("an admin sees that other people's own connectors exist, apart from the ones shared with them", () => {
    expect(othersPersonal(listing, "ana").map((c) => c.name)).toEqual(["Notes"]);
    expect(othersPersonal(listing, "cy").map((c) => c.name)).toEqual(["Mailbox", "Calendar"]);
  });
});

describe("connectors in the stream", () => {
  it("says once that a connector is set aside, and marks a result the reader may not see", () => {
    const s = Session.create("s", "Demo", DEFAULT_SESSION_POLICY);
    s.join(M, { id: "ana", kind: "human", name: "Ana" }, "owner");
    s.join(M, { id: "agent", kind: "agent", name: "Agent" }, "contributor");
    s.directive(M, "ana", { text: "Read the latest message in Mailbox" });
    s.turnStarted(M, "agent");
    const call: ToolCall = { id: "c1", name: "mailbox.latest_message", args: {}, risk: "read" };
    s.modelCompleted(M, "agent", "Reading.", [call], "scripted-v1");
    s.toolRequested(M, "agent", call);
    const mailbox = { id: "cn1", owner: "ana", label: "Ana's Mailbox" };
    // The copy of the result the server sends a person without the connector.
    s.toolCompleted(M, "agent", {
      callId: "c1",
      ok: true,
      output: "From Ana's Mailbox, which is not shared with you.",
      connector: mailbox,
      withheld: "Ana's Mailbox",
    });
    s.turnEnded(M, "agent", "done", "DONE");
    s.join(M, { id: "bo", kind: "human", name: "Bo" }, "contributor");
    const text = "Bo joined. Ana's Mailbox is set aside while Bo is here.";
    s.connectorsChanged(M, [{ connector: mailbox, because: ["Bo"] }], text);
    // Only who it is set aside for changed: recorded, with nothing new to say.
    s.connectorsChanged(M, [{ connector: mailbox, because: ["Bo", "Cy"] }], "");
    const state = s.state(M);
    expect(state.connectorsAside).toEqual([{ connector: mailbox, because: ["Bo", "Cy"] }]);
    const blocks = blocksOf(s.events(M), state, "bo");
    expect(blocks.filter((b) => b.kind === "divider").map((b) => b.text)).toEqual([text]);
    const agent = blocks.find((b) => b.kind === "agent");
    const step = agent?.kind === "agent" ? agent.steps[0] : undefined;
    expect(step).toMatchObject({
      ok: true,
      result: copy.connectors.withheld,
      output: "From Ana's Mailbox, which is not shared with you.",
    });
  });
});
