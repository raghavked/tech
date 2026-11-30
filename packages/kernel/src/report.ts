/**
 * Markdown session report rendered from the log: who did what, when, with what effect,
 * followed by the handoff brief. Pure and deterministic, like the brief, so the CLI's
 * `henosis report`, the demo's report.md and the server's export endpoint all produce the
 * same document for the same log. (Moved here from packages/cli so the server can use it.)
 */
import { handoffBrief } from "./brief.js";
import type { Session } from "./session.js";
import { budgetStatus, describeBudget, describeUsage, formatTokens } from "./usage.js";

export function renderReport(s: Session): string {
  const out: string[] = [];
  const name = (branch: string, id: string) => s.state(branch).participants[id]?.actor.name ?? id;
  out.push(`# Session report: ${s.state().title}`);
  out.push("");
  for (const branch of s.branches()) {
    const st = s.state(branch);
    out.push(
      `## Branch ${branch} (${st.seq + 1} events, status ${st.status}, ${st.turns.length} turns)`,
    );
    out.push("");
    out.push("| seq | actor | event | detail |");
    out.push("|---|---|---|---|");
    for (const e of s.log.ownEvents(branch)) {
      let detail = "";
      switch (e.kind) {
        case "directive.submitted":
          detail = `[${e.payload.input.mode}/${e.payload.input.scope}] ${e.payload.input.text}`;
          break;
        case "agent.turn.ended":
          detail = `${e.payload.reason}: ${e.payload.summary}`;
          break;
        case "agent.tool.requested":
          detail = `${e.payload.call.name} ${JSON.stringify(e.payload.call.args).slice(0, 80)}`;
          break;
        case "agent.tool.completed":
          detail = `${e.payload.result.ok ? "ok" : "FAILED"}: ${e.payload.result.output.split("\n")[0]?.slice(0, 80)}`;
          break;
        case "approval.requested":
          detail = `${e.payload.approvalId} ${e.payload.call.name} [${e.payload.call.risk}]`;
          break;
        case "connectors.changed":
          detail = e.payload.text;
          break;
        case "approval.voted":
          detail = `${e.payload.vote}${e.payload.rating ? ` ${e.payload.rating}/5` : ""} on ${e.payload.approvalId}`;
          break;
        case "plan.proposed":
          detail = `${e.payload.planId}: ${e.payload.steps.length} steps, est ${e.payload.estTokens} tokens`;
          break;
        case "plan.rated":
          detail = `${e.payload.rating}/5 on ${e.payload.planId}`;
          break;
        case "plan.decided":
          detail = `${e.payload.planId} ${e.payload.status} by ${e.payload.by}`;
          break;
        case "plan.step.started":
          detail = `${e.payload.planId} step ${e.payload.stepId}`;
          break;
        case "plan.step.completed":
          detail = `${e.payload.planId} step ${e.payload.stepId}: ${e.payload.tokens} tokens`;
          break;
        case "contention.resolved":
          detail = `${e.payload.contentionId} -> ${e.payload.winner ?? "replacement"}`;
          break;
        case "workspace.changed":
          detail = Object.keys(e.payload.changes).join(", ");
          break;
        case "branch.merged":
          detail = `from ${e.payload.source}; conflicts: ${e.payload.conflicts.join(", ") || "none"}; carried ${e.payload.carried.length}`;
          break;
        case "participant.joined":
          detail = `${e.payload.actor.name} as ${e.payload.role}`;
          break;
        case "role.changed":
          detail = `${e.payload.actorId} -> ${e.payload.role}`;
          break;
        case "handoff.requested":
          detail = `to ${e.payload.to}`;
          break;
        case "checkpoint.created":
          detail = `${e.payload.checkpointId} ${e.payload.label}`;
          break;
        case "agent.model.completed":
          detail = `${e.payload.toolCalls.length} tool calls: ${e.payload.text.slice(0, 80)}`;
          break;
        default:
          detail = "";
      }
      out.push(
        `| ${e.seq} | ${name(branch, e.actor)} | ${e.kind} | ${detail.replace(/\|/g, "\\|")} |`,
      );
    }
    out.push("");
  }
  out.push("## Tokens");
  out.push("");
  for (const branch of s.branches()) {
    const st = s.state(branch);
    out.push(
      `Branch ${branch}: ${describeUsage(st.usage)}; budget ${describeBudget(budgetStatus(st))}.`,
    );
    if (st.turns.length) {
      out.push("");
      out.push("| turn | input | output | cache read | cache write | total |");
      out.push("|---|---|---|---|---|---|");
      for (const t of st.turns) {
        const u = t.usage;
        out.push(
          `| ${t.turn} | ${formatTokens(u.input)} | ${formatTokens(u.output)} | ${formatTokens(u.cacheRead)} | ${formatTokens(u.cacheWrite)} | ${formatTokens(u.input + u.output)} |`,
        );
      }
    }
    out.push("");
  }
  out.push(handoffBrief(s.state(), { events: s.events() }));
  return `${out.join("\n")}\n`;
}
