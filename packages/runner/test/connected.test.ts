/**
 * What a connector's answer carried (src/connected.ts): which shapes are a document, and what
 * of an answer is named for the audit trail without any of its content.
 */
import { describe, expect, it } from "vitest";
import {
  bareAddress,
  documentsOf,
  MAX_DOCUMENTS_PER_CALL,
  MAX_RETURNED_IDS,
  returnedOf,
} from "../src/connected.js";
import { toolResultText } from "../src/mcp.js";

describe("what the agent is handed", () => {
  it("includes the text of an embedded resource, and a word for what is not text", () => {
    const said = toolResultText({
      content: [
        { type: "text", text: "The page follows." },
        { type: "resource", resource: { uri: "https://d.example/1", text: "# Plan" } },
        { type: "resource", resource: { uri: "file:///a.png", blob: "AAAA" } },
      ],
    });
    expect(said).toEqual({
      text: "The page follows.\n# Plan\n(resource, not shown as text)",
      isError: false,
    });
  });
});

describe("the documents an answer carried", () => {
  it("reads an embedded resource with text, and takes a title of last resort from its address", () => {
    const result = {
      content: [
        { type: "text", text: "Here it is." },
        {
          type: "resource",
          resource: { uri: "https://docs.example.com/d/plan.md?sig=abc", text: "# Plan" },
        },
        { type: "resource", resource: { uri: "file:///a.png", blob: "AAAA" } },
      ],
    };
    expect(documentsOf(result)).toEqual([
      { title: "plan.md", uri: "https://docs.example.com/d/plan.md?sig=abc", text: "# Plan" },
    ]);
  });

  it("reads an object with a text and a link, in structured content, a list, or JSON text", () => {
    const page = { title: "Roadmap", url: "https://notion.example/p/1", markdown: "Now, next." };
    const want = [{ title: "Roadmap", uri: "https://notion.example/p/1", text: "Now, next." }];
    expect(documentsOf({ structuredContent: page })).toEqual(want);
    expect(documentsOf({ structuredContent: { results: [page] } })).toEqual(want);
    expect(documentsOf({ structuredContent: [page] })).toEqual(want);
    expect(documentsOf({ content: [{ type: "text", text: JSON.stringify(page) }] })).toEqual(want);
  });

  it("does not call prose, a list of names or a text without a link a document", () => {
    expect(documentsOf({ content: [{ type: "text", text: "Ticket 42: login fails." }] })).toEqual(
      [],
    );
    expect(documentsOf({ content: [{ type: "text", text: "{ not json" }] })).toEqual([]);
    expect(
      documentsOf({ structuredContent: { results: [{ id: "1", title: "A", url: "https://a" }] } }),
    ).toEqual([]);
    expect(documentsOf({ structuredContent: { title: "A", text: "words, and no link" } })).toEqual(
      [],
    );
    expect(documentsOf(null)).toEqual([]);
  });

  it("takes a bounded number of documents from one answer", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      title: `D${i}`,
      url: `https://d.example/${i}`,
      text: "t",
    }));
    expect(documentsOf({ structuredContent: many })).toHaveLength(MAX_DOCUMENTS_PER_CALL);
  });
});

describe("what came back, by name", () => {
  it("names each item by its title and its address, and never by what it says", () => {
    const result = {
      content: [
        {
          type: "resource",
          resource: {
            uri: "https://user:pw@docs.example.com/d/plan?sig=SECRET#frag",
            title: "Plan",
            text: "THE CONTENT",
          },
        },
        { type: "resource_link", uri: "notion://page/9?token=SECRET", name: "Page nine" },
      ],
    };
    const back = returnedOf(result);
    expect(back).toEqual({
      count: 2,
      ids: ["Plan · https://docs.example.com/d/plan", "Page nine · notion://page/9"],
    });
    expect(JSON.stringify(back)).not.toContain("THE CONTENT");
    expect(JSON.stringify(back)).not.toContain("SECRET");
  });

  it("counts every listed item and keeps a bounded number of names", () => {
    const rows = Array.from({ length: 75 }, (_, i) => ({
      id: i,
      name: `Row ${i}`,
      body: "CONTENT",
    }));
    const back = returnedOf({ structuredContent: { items: rows } });
    expect(back.count).toBe(75);
    expect(back.ids).toHaveLength(MAX_RETURNED_IDS);
    expect(back.ids[0]).toBe("Row 0 · 0");
    expect(JSON.stringify(back)).not.toContain("CONTENT");
  });

  it("counts the parts of an answer that names nothing", () => {
    expect(returnedOf({ content: [{ type: "text", text: "Ticket 42: login fails." }] })).toEqual({
      count: 1,
      ids: [],
    });
    expect(returnedOf({})).toEqual({ count: 0, ids: [] });
  });

  it("bounds the length of one name", () => {
    const back = returnedOf({ structuredContent: { title: "T".repeat(900), id: "1" } });
    expect(back.ids[0]?.length).toBeLessThanOrEqual(200);
  });
});

describe("an address without what may carry a credential", () => {
  it("drops the query, the fragment and any name and password", () => {
    expect(bareAddress("https://u:p@a.example/x/y?token=1#z")).toBe("https://a.example/x/y");
    expect(bareAddress("notion://page/1?secret=2")).toBe("notion://page/1");
    expect(bareAddress("not an address?x=1")).toBe("not an address");
  });
});
