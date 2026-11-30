/**
 * The desk's two tools as a session's agent reaches them (docs/25_desk_and_followups.md):
 * `knowledge.search` looks an answer up in what the team already recorded, and `person.ask`
 * asks a named person for what the record lacks. The server supplies the hook; the answer to
 * a question comes back into the session later, as a steer in the name of the person who gave it.
 */
import type { ToolImpl, ToolOutput } from "./tools.js";

export const KNOWLEDGE_SEARCH_TOOL = "knowledge.search";
export const PERSON_ASK_TOOL = "person.ask";

export interface DeskAccess {
  /**
   * What the record holds on a question, each fact with where it came from. Only what the
   * people of this session may read is searched.
   */
  search(query: string): string | ToolOutput;
  /**
   * Ask a person by name or id. Returns what the agent is told: that the question was sent, or
   * the answer that person already gave to the same question. Throws with a sentence when the
   * person is unknown or already has too many questions waiting.
   */
  ask(input: { to: string; question: string; branch: string; turn: number }): string;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${name} must be a non-empty string`);
  return v.trim();
};

export const knowledgeSearch: ToolImpl = {
  spec: {
    name: KNOWLEDGE_SEARCH_TOOL,
    description:
      "Look an answer up in what the team already recorded: team memory, earlier sessions (what was asked, decided and planned), files and skills. Every fact comes back with its source. Use it before you ask a person anything.",
    risk: "read",
    schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.desk) return "no desk in this session";
    return ctx.desk.search(str(args.query, "query"));
  },
};

export const personAsk: ToolImpl = {
  spec: {
    name: PERSON_ASK_TOOL,
    description:
      "Ask a named person a question the record does not answer. The question lands in their inbox; their answer comes back into this session as a steer from them, so carry on with what you can do meanwhile. A person who already answered the same question is not asked again: you get their answer at once.",
    risk: "read",
    schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "the person's name or user id" },
        question: { type: "string" },
      },
      required: ["to", "question"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.desk) return "no desk in this session";
    return ctx.desk.ask({
      to: str(args.to, "to"),
      question: str(args.question, "question").slice(0, 1000),
      branch: ctx.branch,
      turn: ctx.session.state(ctx.branch).turn,
    });
  },
};

/** The tools that need the desk's hook; a runner without one does not offer them. */
export const DESK_TOOLS: ReadonlySet<string> = new Set([KNOWLEDGE_SEARCH_TOOL, PERSON_ASK_TOOL]);
