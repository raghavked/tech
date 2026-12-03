/**
 * What a provider charges for a model, for the estimate Settings shows beside tokens
 * (docs/26_governance.md, "Estimated cost"). This is the one place prices live.
 *
 * The figures are the providers' published list prices in US dollars per million tokens on the
 * date each row carries. They are an estimate and never a bill: a workspace's own contract,
 * a batch discount, a long-prompt tier or a price change since the date all make the invoice
 * differ. A model no row matches has no price, and its tokens are shown without a cost.
 *
 * A row prices the model it names and a dated snapshot of it (`<id>-20250101`, `<id>-2025-01-01`,
 * `<id>@20250101`), and nothing else: a newer model whose name merely begins the same way
 * (`<id>-pro`, `<id>.5`) is a different price and stays unpriced until it has a row of its
 * own. Whoever runs the server can replace or extend the
 * table (`ServerOptions.prices`, `HENOSIS_PRICES_FILE`): their rows are looked at first, and
 * each of theirs prices every model id that begins with its name.
 */
import type { Usage } from "@henosis/protocol";

export interface PriceRow {
  /** `anthropic`, `openai`, `google`, `custom`. */
  provider: string;
  /** The start of the model id this row prices. */
  model: string;
  /** US dollars per million input tokens. */
  input: number;
  /** US dollars per million output tokens. */
  output: number;
  /** Per million tokens read from the provider's cache; a tenth of `input` when absent. */
  cacheRead?: number | undefined;
  /** Per million tokens written to the provider's cache; `input` and a quarter when absent. */
  cacheWrite?: number | undefined;
  /** The day the price was read from the provider's price list (ISO date). */
  asOf: string;
}

/**
 * List prices, dated. Read from each provider's public price list on the day given: the
 * standard rate for a prompt of ordinary length. Batch, priority and long-prompt rates are not
 * here, and a model the list did not name on that day has no row.
 */
export const PRICES: readonly PriceRow[] = [
  {
    provider: "anthropic",
    model: "claude-opus-5-5",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    asOf: "2026-11-03",
  },
  {
    provider: "anthropic",
    model: "claude-fable-5-2",
    input: 8,
    output: 40,
    cacheRead: 0.2,
    asOf: "2026-11-03",
  },
  { provider: "anthropic", model: "claude-fable-5-1", input: 10, output: 50, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-fable-5", input: 10, output: 50, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-opus-5", input: 5, output: 25, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-opus-4-8", input: 5, output: 25, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-opus-4-7", input: 5, output: 25, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-opus-4-6", input: 5, output: 25, asOf: "2026-11-03" },
  {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    asOf: "2026-11-03",
  },
  { provider: "anthropic", model: "claude-sonnet-5", input: 2, output: 10, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-sonnet-4-6", input: 3, output: 15, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-haiku-5-5", input: 0.1, output: 0.5, asOf: "2026-11-03" },
  { provider: "anthropic", model: "claude-haiku-4-5", input: 1, output: 5, asOf: "2026-11-03" },
  {
    provider: "openai",
    model: "gpt-6.2-astra",
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-6.2-sol",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-6.1-sol",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-6.1-terra",
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-6-astra",
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 12.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-6-sol",
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-6-luna",
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.6-sol",
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.6-terra",
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.6-luna",
    input: 0.2,
    output: 1.2,
    cacheRead: 0.02,
    cacheWrite: 0.25,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.5-pro",
    input: 30,
    output: 180,
    cacheRead: 30,
    cacheWrite: 30,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.5",
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.4-pro",
    input: 30,
    output: 180,
    cacheRead: 30,
    cacheWrite: 30,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.4-mini",
    input: 0.75,
    output: 4.5,
    cacheRead: 0.075,
    cacheWrite: 0.75,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.4-nano",
    input: 0.2,
    output: 1.25,
    cacheRead: 0.02,
    cacheWrite: 0.2,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.4",
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 2.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.2-pro",
    input: 21,
    output: 168,
    cacheRead: 21,
    cacheWrite: 21,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.2",
    input: 1.75,
    output: 14,
    cacheRead: 0.175,
    cacheWrite: 1.75,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5.1",
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 1.25,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5-pro",
    input: 15,
    output: 120,
    cacheRead: 15,
    cacheWrite: 15,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5-mini",
    input: 0.25,
    output: 2,
    cacheRead: 0.025,
    cacheWrite: 0.25,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5-nano",
    input: 0.05,
    output: 0.4,
    cacheRead: 0.005,
    cacheWrite: 0.05,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-5",
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite: 1.25,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-4.1-mini",
    input: 0.4,
    output: 1.6,
    cacheRead: 0.1,
    cacheWrite: 0.4,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-4.1",
    input: 2,
    output: 8,
    cacheRead: 0.5,
    cacheWrite: 2,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-4o-mini",
    input: 0.15,
    output: 0.6,
    cacheRead: 0.075,
    cacheWrite: 0.15,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "gpt-4o",
    input: 2.5,
    output: 10,
    cacheRead: 1.25,
    cacheWrite: 2.5,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "o3-pro",
    input: 20,
    output: 80,
    cacheRead: 20,
    cacheWrite: 20,
    asOf: "2026-12-03",
  },
  {
    provider: "openai",
    model: "o3",
    input: 2,
    output: 8,
    cacheRead: 0.5,
    cacheWrite: 2,
    asOf: "2026-12-03",
  },
  {
    provider: "google",
    model: "gemini-4-carbon",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 4,
    asOf: "2026-12-03",
  },
  {
    provider: "google",
    model: "gemini-4-neon",
    input: 3,
    output: 15,
    cacheRead: 0.15,
    cacheWrite: 3,
    asOf: "2026-12-03",
  },
  {
    provider: "google",
    model: "gemini-4-hydrogen",
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 1.5,
    asOf: "2026-12-03",
  },
];

/** Rows a server's owner gave, checked: a row that is not a price is refused with its place named. */
export function parsePrices(raw: unknown): PriceRow[] {
  if (!Array.isArray(raw)) throw new Error("Prices are a list of rows.");
  return raw.map((r, i) => {
    const row = r as Partial<PriceRow> | null;
    const money = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
    if (
      !row ||
      typeof row.provider !== "string" ||
      typeof row.model !== "string" ||
      !row.model ||
      !money(row.input) ||
      !money(row.output) ||
      (row.cacheRead !== undefined && !money(row.cacheRead)) ||
      (row.cacheWrite !== undefined && !money(row.cacheWrite))
    )
      throw new Error(
        `Price row ${i + 1} is not a price: it needs provider, model, input and output (dollars per million tokens).`,
      );
    return {
      provider: row.provider,
      model: row.model,
      input: row.input as number,
      output: row.output as number,
      ...(row.cacheRead !== undefined ? { cacheRead: row.cacheRead } : {}),
      ...(row.cacheWrite !== undefined ? { cacheWrite: row.cacheWrite } : {}),
      asOf:
        typeof row.asOf === "string" && row.asOf ? row.asOf : new Date().toISOString().slice(0, 10),
    };
  });
}

/** Whether a model id is the row's model itself or a dated snapshot of it. */
function names(id: string, model: string): boolean {
  if (!id.startsWith(model)) return false;
  const rest = id.slice(model.length);
  return rest === "" || /^[-@]\d{4}(-?\d{2}){2}$/.test(rest) || rest === "-latest";
}

/** The table a server prices with: its owner's rows first, then the list prices. */
export class PriceTable {
  private readonly own: PriceRow[];
  private readonly listed: PriceRow[];

  constructor(own: readonly PriceRow[] = []) {
    // The longest name is tried first, so a row for a tier wins over the row for its family.
    const byLength = (a: PriceRow, b: PriceRow) => b.model.length - a.model.length;
    this.own = [...own].sort(byLength);
    this.listed = [...PRICES].sort(byLength);
  }

  /** The row that prices a model of a provider, or null when no price is known. */
  find(provider: string | null, model: string | null): PriceRow | null {
    if (!provider || !model) return null;
    const id = model.toLowerCase();
    // A gateway names a model `vendor/model`: the part after the last slash is the model.
    const bare = id.slice(id.lastIndexOf("/") + 1);
    // The owner's rows win, and match by how the id begins: whoever wrote `llama3` meant
    // `llama3:8b` too. The list prices name one model each.
    const mine = this.own.find(
      (r) =>
        r.provider === provider &&
        (id.startsWith(r.model.toLowerCase()) || bare.startsWith(r.model.toLowerCase())),
    );
    if (mine) return mine;
    return (
      this.listed.find(
        (r) =>
          r.provider === provider &&
          (names(id, r.model.toLowerCase()) || names(bare, r.model.toLowerCase())),
      ) ?? null
    );
  }

  /** What a call's tokens cost at list price, in US dollars; null when the model has no price. */
  cost(
    provider: string | null,
    model: string | null,
    usage: Partial<Usage> | undefined,
  ): { usd: number; asOf: string } | null {
    const row = this.find(provider, model);
    if (!row || !usage) return null;
    const per = (n: number | undefined, price: number) => ((n ?? 0) * price) / 1_000_000;
    const usd =
      per(usage.input, row.input) +
      per(usage.output, row.output) +
      per(usage.cacheRead, row.cacheRead ?? row.input * 0.1) +
      per(usage.cacheWrite, row.cacheWrite ?? row.input * 1.25);
    return { usd, asOf: row.asOf };
  }
}
