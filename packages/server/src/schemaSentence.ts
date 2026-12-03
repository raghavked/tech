/**
 * A websocket message that failed its schema, said as one sentence a person can read. The web
 * client shows a server error as it comes, so this is never the zod issue array: it names the
 * field and the limit it broke ("Not sent. The text holds at most 4,000 characters.").
 */
import { ZodError } from "zod";

const UNKNOWN = "Not sent. The server did not understand that message.";

export function schemaSentence(err: unknown): string {
  if (!(err instanceof ZodError)) return UNKNOWN;
  const issue = err.issues[0];
  if (!issue || issue.code === "invalid_union" || issue.code === "invalid_union_discriminator")
    return UNKNOWN;
  const field = String(issue.path[issue.path.length - 1] ?? "message");
  if (issue.code === "too_big" && issue.type === "string")
    return `Not sent. The ${field} holds at most ${Number(issue.maximum).toLocaleString("en-US")} characters.`;
  // A list past its size: a council's members above all, said as what it is.
  if (issue.code === "too_big" && issue.type === "array")
    return field === "members"
      ? `Not sent. A council holds at most ${Number(issue.maximum)} member models. Take some out and convene again.`
      : `Not sent. The ${field} list holds at most ${Number(issue.maximum).toLocaleString("en-US")}.`;
  if (issue.code === "too_small" && issue.type === "string")
    return Number(issue.minimum) > 1
      ? `Not sent. The ${field} needs at least ${Number(issue.minimum).toLocaleString("en-US")} characters.`
      : `Not sent. The ${field} is empty.`;
  if (issue.code === "invalid_type" && issue.received === "undefined")
    return `Not sent. The ${field} is missing.`;
  return `Not sent. The ${field} is not valid.`;
}
