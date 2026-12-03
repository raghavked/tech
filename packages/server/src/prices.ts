/**
 * What a provider charges for a model, for the estimate Settings shows beside tokens
 * (docs/26_governance.md, "Estimated cost"). This is the one place prices live.
 *
 * The figures are the providers' published list prices in US dollars per million tokens on the
 * date each row carries. They are an estimate and never a bill: a workspace's own contract,
 * a batch discount, a long-prompt tier or a price change since the date all make the invoice
 * differ. A model no row matches has no price, and its tokens are shown without a cost.
 *
 * A row matches a model id by prefix, the longest prefix first, so a dated snapshot of a model
 * (`<id>-20250101`) is priced as the model. Whoever runs the server can replace or extend the
 * table (`ServerOptions.prices`, `HENOSIS_PRICES_FILE`): their rows are looked at first.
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

/** List prices, dated. Read from each provider's public price list on the day given. */
export const PRICES: readonly PriceRow[] = [
  {
    provider: "anthropic",
    model: "claude-opus-5-5",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    asOf: "2026-11-03",
  },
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
  { provider: "openai", model: "gpt-5-mini", input: 0.25, output: 2, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-5-nano", input: 0.05, output: 0.4, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-5", input: 1.25, output: 10, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-4.1-mini", input: 0.4, output: 1.6, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-4.1-nano", input: 0.1, output: 0.4, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-4.1", input: 2, output: 8, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-4o-mini", input: 0.15, output: 0.6, asOf: "2025-08-07" },
  { provider: "openai", model: "gpt-4o", input: 2.5, output: 10, asOf: "2025-08-07" },
  { provider: "google", model: "gemini-2.5-pro", input: 1.25, output: 10, asOf: "2025-08-07" },
  {
    provider: "google",
    model: "gemini-2.5-flash-lite",
    input: 0.1,
    output: 0.4,
    asOf: "2025-08-07",
  },
  { provider: "google", model: "gemini-2.5-flash", input: 0.3, output: 2.5, asOf: "2025-08-07" },
  { provider: "google", model: "gemini-2.0-flash", input: 0.1, output: 0.4, asOf: "2025-08-07" },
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

/** The table a server prices with: its owner's rows first, then the list prices. */
export class PriceTable {
  private readonly rows: PriceRow[];

  constructor(own: readonly PriceRow[] = []) {
    // The owner's rows win; within each, the longest prefix is tried first.
    const byLength = (a: PriceRow, b: PriceRow) => b.model.length - a.model.length;
    this.rows = [...[...own].sort(byLength), ...[...PRICES].sort(byLength)];
  }

  /** The row that prices a model of a provider, or null when no price is known. */
  find(provider: string | null, model: string | null): PriceRow | null {
    if (!provider || !model) return null;
    const id = model.toLowerCase();
    // A gateway names a model `vendor/model`: the part after the last slash is the model.
    const bare = id.slice(id.lastIndexOf("/") + 1);
    return (
      this.rows.find(
        (r) =>
          r.provider === provider &&
          (id.startsWith(r.model.toLowerCase()) || bare.startsWith(r.model.toLowerCase())),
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
