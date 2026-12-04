/**
 * Model providers in the web app: what a member model is said to run on in the convene sheet
 * and the room, and the spend rows by provider on the manager's page.
 */
import type { UsageReport } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import type { ModelRow } from "./api.js";
import { copy } from "./copy.js";
import { modelWord, saidModelWord } from "./council.js";
import { pairReading, personProviderRows, providerRows } from "./views/ProviderSpend.js";

const row = (over: Partial<ModelRow> = {}): ModelRow => ({
  profileId: "agent:bo",
  name: "Bo's agent",
  ownerId: "bo",
  provider: "openai",
  model: "",
  ...over,
});

describe("what a member model runs on", () => {
  it("is the provider's name and the model id the workspace resolves, not the profile's own words", () => {
    expect(
      modelWord(row({ runs: { provider: "openai", label: "OpenAI", model: "small-model" } })),
    ).toBe("OpenAI · small-model");
    // A custom endpoint is called what its workspace named it.
    expect(
      modelWord(
        row({
          provider: "custom",
          runs: { provider: "custom", label: "Our Ollama", model: "open-model:8b" },
        }),
      ),
    ).toBe("Our Ollama · open-model:8b");
    // The stand-in is called what it is, whatever the profile asked for.
    expect(
      modelWord(
        row({
          provider: "google",
          runs: { provider: "demo", label: "Demo model", model: "scripted-v1" },
        }),
      ),
    ).toBe("scripted");
    // An older server names only the profile.
    expect(modelWord(row({ provider: "claude", model: "claude-x" }))).toBe("claude · claude-x");
    expect(modelWord(undefined)).toBe("");
  });

  it("says of an answer what the log recorded with it, else what the member runs on now", () => {
    const now = row({ runs: { provider: "anthropic", label: "Anthropic", model: "new-model" } });
    // Answered on OpenAI before the profile was moved: the answer keeps saying so.
    expect(saidModelWord({ provider: "openai", model: "small-model" }, now)).toBe(
      "OpenAI · small-model",
    );
    const custom = row({
      runs: { provider: "custom", label: "Our Ollama", model: "open-model:8b" },
    });
    expect(saidModelWord({ provider: "custom", model: "coder-model:7b" }, custom)).toBe(
      "Our Ollama · coder-model:7b",
    );
    expect(saidModelWord({ provider: "custom", model: "coder-model:7b" }, now)).toBe(
      "Custom endpoint · coder-model:7b",
    );
    // An older log recorded neither.
    expect(saidModelWord({}, now)).toBe("Anthropic · new-model");
    expect(saidModelWord({ model: "scripted-v1" }, undefined)).toBe("");
  });

  it("names every provider a row can carry", () => {
    expect(
      ["anthropic", "openai", "google", "custom", "demo", "server", "unrecorded", "else"].map(
        copy.providers.label,
      ),
    ).toEqual([
      "Anthropic",
      "OpenAI",
      "Google Gemini",
      "Custom endpoint",
      "Demo model",
      "Server's model",
      "Not recorded",
      "else",
    ]);
  });
});

describe("spend by provider", () => {
  const u = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
  const usage: Pick<UsageReport, "byProvider"> = {
    byProvider: [
      {
        provider: "openai",
        usage: u(900, 100),
        calls: 4,
        models: [
          { model: "small-model", usage: u(600, 60), calls: 3 },
          { model: "vendor/large-model", usage: u(300, 40), calls: 1 },
        ],
        users: [
          { userId: "bo", name: "Bo", usage: u(700, 80) },
          { userId: "ana", name: "Ana", usage: u(200, 20) },
        ],
      },
      {
        provider: "anthropic",
        usage: u(400, 50),
        calls: 2,
        models: [{ model: "house-model", usage: u(400, 50), calls: 2 }],
        users: [{ userId: "ana", name: "Ana", usage: u(400, 50) }],
      },
      {
        provider: "unrecorded",
        usage: u(10, 1),
        calls: 0,
        models: [{ model: "", usage: u(10, 1), calls: 0 }],
        users: [{ userId: "cy", name: "", usage: u(10, 1) }],
      },
    ],
  };

  it("draws one bar per provider, with the models called there", () => {
    expect(providerRows(usage).map((r) => [r.key, r.label, r.sub, r.input, r.output])).toEqual([
      ["openai", "OpenAI", "small-model, vendor/large-model", 900, 100],
      ["anthropic", "Anthropic", "house-model", 400, 50],
      ["unrecorded", "Not recorded", undefined, 10, 1],
    ]);
    expect(providerRows(null)).toEqual([]);
    expect(copy.providers.spendModels(["a", "b", "c", "d"])).toBe("a, b +2");
  });

  it("draws one bar per person and provider, the largest first", () => {
    expect(
      personProviderRows(usage).map((r) => [r.key, r.label, r.sub, r.input + r.output]),
    ).toEqual([
      ["bo/openai", "Bo", "OpenAI", 780],
      ["ana/anthropic", "Ana", "Anthropic", 450],
      ["ana/openai", "Ana", "OpenAI", 220],
      ["cy/unrecorded", "cy", "Not recorded", 11],
    ]);
    expect(pairReading(personProviderRows(usage))).toBe("Bo on OpenAI took 53% of the tokens.");
    expect(pairReading(personProviderRows(usage).slice(1, 2))).toBe(
      "All of it was Ana on Anthropic.",
    );
    expect(pairReading([])).toBe("Nothing counted yet.");
    // The rows are each provider's heaviest people: the share is of everything the report
    // counted, and one row of several pairs is not "only".
    const rows = personProviderRows(usage);
    const total = rows.reduce((n, r) => n + r.input + r.output, 0);
    expect(pairReading(rows.slice(0, 1), { total: total * 2, pairs: 40 })).not.toBe(
      pairReading(rows.slice(0, 1)),
    );
  });
});
