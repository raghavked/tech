/**
 * The home page's one line of figures: the same two the rail says, from the same two answers
 * (rail.ts `railCounts`, the glance's needs-you), then how much is open and where. A person
 * can check each against the page it names: nothing here is counted twice or a second way.
 */
import { copy } from "../copy.js";
import { useGlance } from "../glance.js";
import { railCounts, useRailSummary } from "../rail.js";

export function HomeCounts({ userId }: { userId: string }) {
  const rail = useRailSummary(userId);
  const glance = useGlance(userId);
  if (!rail.summary || rail.summary.projects.length === 0) return null;
  const c = railCounts(rail.summary);
  return (
    <p className="small muted tnum home-counts" role="status">
      {copy.scale.home.counts(c.working, glance.report?.needsYou ?? 0, c.open, c.projects)}
    </p>
  );
}
