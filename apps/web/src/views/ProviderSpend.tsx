/**
 * Spend by provider, on the manager's page beside the other charts: the tokens each
 * provider's API took (with the models called there), and the same spend by person and
 * provider. The rows come from the usage report's `byProvider` (packages/server usageApi.ts),
 * which sums what every model call's event recorded.
 */
import type { UsageReport } from "@henosis/protocol";
import { copy } from "../copy.js";
import { Avatar } from "../ui.js";
import { type BarRow, Bars, readingOf } from "../viz.js";

const c = copy.providers;

/** One bar per provider, with the model ids called through it. */
export function providerRows(usage: Pick<UsageReport, "byProvider"> | null): BarRow[] {
  return (usage?.byProvider ?? []).map((p) => {
    const models = p.models.map((m) => m.model).filter(Boolean);
    return {
      key: p.provider,
      label: c.label(p.provider),
      ...(models.length ? { sub: c.spendModels(models) } : {}),
      input: p.usage.input,
      output: p.usage.output,
    };
  });
}

/** One bar per person and provider, largest first. */
export function personProviderRows(usage: Pick<UsageReport, "byProvider"> | null): BarRow[] {
  return (usage?.byProvider ?? [])
    .flatMap((p) =>
      p.users.map((u) => ({
        key: `${u.userId}/${p.provider}`,
        label: u.name || u.userId,
        sub: c.label(p.provider),
        input: u.usage.input,
        output: u.usage.output,
        avatar: <Avatar id={u.userId} name={u.name || u.userId} />,
      })),
    )
    .sort((a, b) => b.input + b.output - (a.input + a.output));
}

/**
 * The sentence under the person-and-provider chart; the rows arrive largest first. The rows
 * are the heaviest people of each provider, so `whole` says what every pair came to and how
 * many pairs there are, where the report does.
 */
export function pairReading(
  rows: readonly BarRow[],
  whole?: { total: number; pairs: number },
): string {
  const total = whole?.total ?? rows.reduce((n, r) => n + r.input + r.output, 0);
  const top = rows[0];
  if (!top || !total) return copy.viz.readingEmpty;
  if ((whole?.pairs ?? rows.length) === 1) return c.pairOnly(top.label, top.sub ?? "");
  const share = (top.input + top.output) / total;
  if (share <= 1 / 3) return c.pairEven;
  return c.pairTop(top.label, top.sub ?? "", Math.round(share * 100));
}

export function ProviderSpend({ usage }: { usage: UsageReport | null }) {
  // An older server's report has no providers: the charts are left out, not drawn empty.
  if (usage && !usage.byProvider) return null;
  const providers = providerRows(usage);
  const people = personProviderRows(usage);
  // Each provider lists its heaviest people; its own figure is everyone's, so the share is true.
  const whole = {
    total: providers.reduce((n, r) => n + r.input + r.output, 0),
    pairs: (usage?.byProvider ?? []).reduce((n, p) => n + (p.usersTotal ?? p.users.length), 0),
  };
  return (
    <>
      <Bars title={c.spendTitle} rows={providers} reading={readingOf(providers, c.spendNoun)} />
      <Bars
        title={c.spendPeopleTitle}
        rows={people.slice(0, 12)}
        reading={pairReading(people, whole)}
      />
    </>
  );
}
