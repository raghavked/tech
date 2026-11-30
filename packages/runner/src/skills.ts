/**
 * Team skills as a runner sees them (docs/22_skills.md). A skill is a saved recipe for a kind
 * of task: a name, a paragraph that says when it applies, and a body of instructions. At the
 * start of a turn the agent is told the names and descriptions of the skills in scope, and it
 * loads a body with the `skill.read` tool only when one applies.
 *
 * The words here are shared by the three places that compare a directive with a skill: the
 * scripted model (which skill does this directive call for), the server's capture (does a
 * skill already cover this directive) and the tests of both.
 */

/** A skill as the model is told of it before it reads the body. */
export interface SkillListing {
  name: string;
  description: string;
}

/** The tool an agent loads a skill's body with. */
export const SKILL_READ_TOOL = "skill.read";

/** How many skills a turn is told of, and how long the telling may be. */
export const MAX_LISTED_SKILLS = 24;
export const MAX_LISTING_CHARS = 4000;
const MAX_LISTED_DESCRIPTION = 200;

/** Words that say nothing about what a task is. */
const STOP = new Set(
  (
    "the and for with that this from into onto over under about when then than them they " +
    "you your our out use used using asked ask like something task tasks make made " +
    "need needs want wants should would could can will its it's not but are was were " +
    "has have had all any each per via how what which who also only just before after " +
    "new add adds added write writes build builds built create creates do does done"
  ).split(" "),
);

/** The words of a text that say what it is about: lower case, three letters or more, plurals folded. */
export function skillWords(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    const word =
      raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw;
    if (STOP.has(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
  }
  return out;
}

/**
 * How much two texts are about the same thing: the words they share, and that count as a
 * share of the smaller of the two word sets (so a long description does not hide a match).
 */
export function skillOverlap(a: string, b: string): { shared: number; share: number } {
  const wa = skillWords(a);
  const wb = new Set(skillWords(b));
  if (wa.length === 0 || wb.size === 0) return { shared: 0, share: 0 };
  const shared = wa.filter((w) => wb.has(w)).length;
  return { shared, share: shared / Math.min(wa.length, wb.size) };
}

/**
 * A directive calls for a skill when they share two words and half of the smaller set, or
 * when the directive holds two words of the skill's name and six tenths of it (a name is the
 * skill in a few words; a long description does not dilute it).
 */
export const MATCH_SHARED = 2;
export const MATCH_SHARE = 0.5;
export const MATCH_NAME_SHARE = 0.6;

/**
 * The skill a directive calls for, or null: the listed skill whose name and description share
 * the most words with it, past the bar above. Ties go to the larger share, then to the name,
 * so the same directive and the same skills always give the same answer.
 */
export function matchSkill(
  directive: string,
  skills: readonly SkillListing[],
): SkillListing | null {
  let best: { skill: SkillListing; shared: number; share: number } | null = null;
  const said = new Set(skillWords(directive));
  for (const skill of skills) {
    const { shared, share } = skillOverlap(directive, `${skill.name} ${skill.description}`);
    const name = skillWords(skill.name);
    const inName = name.filter((w) => said.has(w)).length;
    const byName = inName >= MATCH_SHARED && inName / name.length >= MATCH_NAME_SHARE;
    if (!byName && (shared < MATCH_SHARED || share < MATCH_SHARE)) continue;
    if (
      !best ||
      shared > best.shared ||
      (shared === best.shared && share > best.share) ||
      (shared === best.shared && share === best.share && skill.name < best.skill.name)
    )
      best = { skill, shared, share };
  }
  return best?.skill ?? null;
}

/**
 * The skills in scope as the model is told of them: one line each, capped in count and in
 * length, with how to load one. Empty when there are none.
 */
export function renderSkillListing(
  skills: readonly SkillListing[],
  tool: string = SKILL_READ_TOOL,
): string {
  if (skills.length === 0) return "";
  const lines = [
    `TEAM SKILLS (recipes the team saved from work that went well; when one applies, call ${tool} {name} before you plan or act, and follow it):`,
  ];
  let used = lines[0]?.length ?? 0;
  let listed = 0;
  for (const s of skills.slice(0, MAX_LISTED_SKILLS)) {
    const about = s.description.replace(/\s+/g, " ").trim();
    const line = `- ${s.name}: ${about.length > MAX_LISTED_DESCRIPTION ? `${about.slice(0, MAX_LISTED_DESCRIPTION - 1)}…` : about}`;
    if (used + line.length > MAX_LISTING_CHARS) break;
    lines.push(line);
    used += line.length + 1;
    listed += 1;
  }
  if (listed < skills.length) lines.push(`(${skills.length - listed} more are not listed here.)`);
  return lines.join("\n");
}

/** What `skill.read` answers: the name and the description, then the body. */
export function renderSkillBody(skill: SkillListing & { body: string }): string {
  return `SKILL ${skill.name}\n${skill.description.trim()}\n\n${skill.body.trim()}\n`;
}

/** The body out of what `skill.read` answered. */
export function bodyOfSkillOutput(output: string): string {
  const at = output.indexOf("\n\n");
  return at < 0 ? "" : output.slice(at + 2);
}

/** The steps a skill's body lists: its list items in order, without their markers. */
export function skillSteps(body: string, max = 6): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/);
    if (m?.[1]) out.push(m[1]);
    if (out.length >= max) break;
  }
  return out;
}

/** The first file a skill's body names in backticks (a relative path with an extension), or null. */
export function skillFile(body: string): string | null {
  for (const m of body.matchAll(/`([^`\s]+)`/g)) {
    const p = m[1] ?? "";
    if (
      /^[A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]{1,8}$/.test(p) &&
      !p.split("/").includes("..") &&
      !p.includes("//")
    )
      return p;
  }
  return null;
}
