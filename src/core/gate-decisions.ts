import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sha256, writeAtomic } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { askedIn, followable, openInSpec, plain, short } from "./open-decisions.ts";
import { buildsFunction } from "./pipeline.ts";
import { asksToWait, isYes, oneLine } from "./reasons.ts";
import { blockedRequirements } from "./requirements.ts";
import type { Deliverable, PlayState } from "./schemas.ts";

/**
 * The decisions a plan leaves to the person at Gate A, as data (ORCHID-775): `decisions` in a workflow's prereqs.json, or
 * in a function's or routine's contract.json. Gate A asks these and reads nothing back out of prose; only a play planned
 * before they existed is read by open-decisions.ts. The approval is bound to the file they are in. A question the planner
 * wrote into needs-ruling.md itself, and that no decision asks, follows them: the engine keeps it in the signed state.json.
 *
 * What they say is the planner's and trusted for nothing: every text is one clean line, text that could pass for
 * Greenware's own is quoted, and the numbers, labels and headings around it are written here.
 */

/** What each answer to a Gate A decision means for this version of the plan. */
export const DECISION_ACTIONS = {
  approve: "works when the person approves this version as it stands",
  later: "a better answer the person can move to after go-live",
  replan: "needs a new version of the plan",
  reject: "means not approving this version",
  wait: "needs something done first",
} as const;
export type DecisionAction = keyof typeof DECISION_ACTIONS;

const DecisionShape = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_.-]*$/, "lowercase letters, digits, ., _ or -"),
  question: z.string().trim().min(1),
  options: z.array(z.object({
    id: z.string().trim().min(1),
    action: z.enum(Object.keys(DECISION_ACTIONS) as [DecisionAction, ...DecisionAction[]], { error: () => `action must be one of ${Object.entries(DECISION_ACTIONS).map(([k, v]) => `${k} (${v})`).join(", ")}` }),
    what: z.string().trim().min(1),
  })).min(1),
  recommended: z.string().trim().min(1),
  settles: z.string().trim().min(1).optional(),
  /** The planner's own questions it now asks, by the ids Greenware gave them (moveToDecisions). */
  asked: z.array(z.string()).optional(),
});

type PlanAsks = NonNullable<PlayState["planAsks"]>;
type Asked = PlanAsks["asked"][number];

export interface DecisionOption {
  /** What the person can type to pick it, or null when the id can't be told from their own words. */
  id: string | null;
  action: DecisionAction;
  what: string;
}

export interface GateDecision {
  /** Its place in the list, from 1: Greenware's number, never the planner's. */
  name: string;
  /** The planner's own id, which names the same decision. Null when it can't be read. */
  id: string | null;
  /** Whether a person can type the id to answer it: it reads as nothing else, a number least of all. */
  typed: boolean;
  question: string;
  options: DecisionOption[];
  /** The recommended option, when there is exactly one with that id. */
  pick: DecisionOption | null;
  /** Whether "as recommended" settles it: the option's action is `approve`, and its text doesn't say otherwise. */
  follow: boolean;
  /** The blocked requirement its answer settles. Null when it names none, or another decision claims it too. */
  settles: { key: string; need: string } | null;
  /** What the planner asked first, by hand, where this decision words it differently. */
  first?: string[];
  /** The planner's own question, which none of the plan's decisions asks. */
  byHand?: true;
}

/** Text that could pass for what Greenware writes around it: a number, a heading, one of its labels, a command. */
const LIKE_OURS = /(?:^|[^\p{L}\p{N}.])(?:#{1,6}\s|[QU]?\d{1,3}[.):](?:\s|$)|gw\s+[a-z]|--[a-z])|\b(?:recommended|as recommended|later|instead|or|settles?|options?|answers?|still open|decisions?|rulings?|gate [ab]|build follows|first asked|asked this)\b[^:.?!]{0,30}[:→]|→/iu;

/** The planner's text as one clean line, in quotes when it could pass for Greenware's own. */
export function plannerText(text: string): string {
  const line = plain(oneLine(text)).replace(/<!--|-->/g, "").trim();
  return LIKE_OURS.test(line) ? `"${line.replace(/"/g, "'")}"` : line;
}

/** An option id a person's words can't mean something else by: "no" or "wait" stay their own words. */
const OPTION_ID = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;
const PLAIN_ANSWER = /^(?:no|nope|none|never|not|not[-_]now|reject|stop|wait|later|skip|pass|cancel|kill|abort|halt|park|defer|approved?|recommended|as[-_]recommended|defaults?|same|tbd|unsure|\d+)$/i;
/** "hold" alone is a person asking to wait; "hold-for-review" can only be the option. */
const isOptionId = (id: string) => OPTION_ID.test(id) && !isYes(id) && !PLAIN_ANSWER.test(id) && (/[-_.]/.test(id) || !asksToWait(id));

type Raw = Record<string, unknown>;

/** An id of two parts or more, `watch-scope`, that no other decision or requirement has. "question-2" could be the second one. */
const canBeTyped = (id: string, taken: readonly string[]) => /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/.test(id) && !/^(?:question|decision|ruling|option|[qu])[._-]?\d/.test(id) && !taken.includes(id);

/** The file a kind of play keeps its decisions in; null for one that has none. */
export const decisionsFile = (kind: Deliverable): string | null => (kind === "workflow" ? "prereqs.json" : buildsFunction(kind) ? "contract.json" : null);

function rawDecisions(dir: string, kind: Deliverable): unknown {
  const name = decisionsFile(kind);
  if (!name || !existsSync(join(dir, name))) return undefined;
  try {
    return (JSON.parse(readFileSync(join(dir, name), "utf8")) as Raw | null)?.decisions;
  } catch {
    return undefined; // the file's own validation says so
  }
}

const sameWords = (a: string, b: string) => {
  const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return words(a) === words(b);
};
const readable = (dir: string, kind: Deliverable) => {
  const raw = rawDecisions(dir, kind);
  return (Array.isArray(raw) ? raw : []).flatMap((d) => DecisionShape.safeParse(d).data ?? []);
};

/** The planner's own questions that no decision of this plan asks: none names one (`asked`), and none has its words. */
export function leftOut(dir: string, kind: Deliverable, asked: readonly Asked[]): Asked[] {
  const all = asked.length ? readable(dir, kind) : [];
  return asked.filter((q) => !all.some((d) => d.asked?.includes(q.id) || sameWords(d.question, q.question)));
}

/** Every decision the plan lists, in its order, then the planner's own questions that none of them asks (`own`: planAsks). One that can't be read is still asked: none is ever dropped. */
export function gateDecisions(dir: string, kind: Deliverable, own: readonly Asked[] = []): GateDecision[] {
  const listed = planned(dir, kind, own);
  return [...listed, ...leftOut(dir, kind, own).map((q, i): GateDecision => {
    const pick: DecisionOption | null = q.recommendation === null ? null : { id: null, action: "approve", what: plannerText(q.recommendation) };
    return { name: String(listed.length + i + 1), id: null, typed: false, question: plannerText(q.question), options: pick ? [pick] : [], pick, follow: pick !== null && followable(plain(oneLine(q.recommendation!)), !!q.quoted || /\brecommend/i.test(q.recommendation!)), settles: null, byHand: true };
  })];
}

function planned(dir: string, kind: Deliverable, own: readonly Asked[]): GateDecision[] {
  const raw = rawDecisions(dir, kind);
  if (raw === undefined || raw === null) return [];
  const entries: unknown[] = Array.isArray(raw) ? raw : [raw];
  const parsed = entries.map((d) => DecisionShape.safeParse(d));
  const claims = parsed.flatMap((p) => (p.success && p.data.settles ? [p.data.settles] : []));
  const blocked = blockedRequirements(dir);
  return parsed.map((p, i): GateDecision => {
    const name = String(i + 1);
    if (!p.success) return { name, id: null, typed: false, question: `the plan's question can't be read (${decisionsFile(kind)} decisions[${i}])`, options: [], pick: null, follow: false, settles: null };
    const { id, question, options, recommended, settles, asked } = p.data;
    const first = own.filter((q) => asked?.includes(q.id) && !sameWords(question, q.question)).map((q) => plain(oneLine(q.question)).replaceAll('"', "'"));
    const once = (x: string) => options.filter((o) => o.id === x).length === 1;
    const clean = options.map((o): DecisionOption => ({ id: once(o.id) && isOptionId(o.id) ? o.id : null, action: o.action, what: plannerText(o.what) }));
    const at = once(recommended) ? options.findIndex((o) => o.id === recommended) : -1;
    const need = settles && claims.filter((k) => k === settles).length === 1 ? blocked.find((r) => r.key === settles) : undefined;
    return { name, id, typed: canBeTyped(id, [...blocked.map((r) => r.key), ...parsed.flatMap((x, j) => (x.success && j !== i ? [x.data.id] : []))]), question: plannerText(question), options: clean, pick: clean[at] ?? null, follow: at >= 0 && worksNow(options[at]!), settles: need ? { key: need.key, need: plannerText(need.need) } : null, ...(first.length ? { first } : {}) };
  });
}

/** Its action says it works when this version is approved, and its text doesn't say the opposite. */
const worksNow = (o: { action: DecisionAction; what: string }) => o.action === "approve" && !saysOtherwise(o.what);
const saysOtherwise = (what: string) => !followable(plain(oneLine(what)), /\brecommend/i.test(what));

const LABEL: Record<DecisionAction, string> = {
  approve: "Or, in this version",
  later: "Later, after go-live",
  replan: "Instead, with a new plan",
  reject: "Instead, not approving this version",
  wait: "Instead, once something is done first",
};

/** Put `file`'s decisions back as they were in `before` (its text), when they differ. Whether it had to. */
export function putBackDecisions(dir: string, file: string, before: string | null): boolean {
  if (before === null) return false;
  let was: Raw;
  try {
    was = JSON.parse(before) as Raw;
  } catch {
    return false; // it was broken before this stage: its approval no longer counts either way
  }
  const path = join(dir, file);
  let now: Raw | null = null;
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) now = raw as Raw;
  } catch {}
  // Without decisions there is nothing to put back: a file its own checks can't read is theirs to refuse.
  if (canonical(now?.decisions ?? null) === canonical(was.decisions ?? null)) return false;
  // A file that lost everything else too goes back whole; otherwise only its decisions, and the rest is judged as written.
  if (!now || file === "prereqs.json") writeAtomic(path, before);
  else {
    const { decisions: _, ...rest } = now;
    writeAtomic(path, `${JSON.stringify(was.decisions === undefined ? rest : { ...rest, decisions: was.decisions }, null, 2)}\n`);
  }
  return true;
}

const DECISIONS_TITLE = "# Decisions at Gate A";
const NEEDS_RULING = "needs-ruling.md";
/** Where the engine puts what the planner wrote to needs-ruling.md itself. */
export const PLANNER_FILE = "planner-questions.md";

/** The decisions as the person reads them, on every surface. Written from the data each time it is shown. */
export function decisionsText(all: readonly GateDecision[]): string {
  const option = (o: DecisionOption, label: string) => `   - ${label}: ${o.id ? `\`${o.id}\` ` : ""}${o.what}`;
  const example = all.find((d) => d.pick?.id && d.follow);
  const lines = all.map((d) =>
    [
      `${d.name}. ${d.question}${d.id && d.typed ? ` (\`${d.id}\`)` : ""}`,
      ...(d.byHand ? [`   - The planner asked this in ${PLANNER_FILE}, and none of the plan's decisions does`] : []),
      ...(d.first ?? []).map((q) => `   - The planner first asked: "${q}"`),
      ...(d.settles ? [`   - Settles the blocked requirement \`${d.settles.key}\`: ${d.settles.need}`] : []),
      ...(d.pick ? [option(d.pick, d.follow ? "Recommended" : "Recommended, but it needs your own answer")] : []),
      ...d.options.filter((o) => o !== d.pick).map((o) => option(o, LABEL[o.action])),
    ].join("\n"));
  return `${DECISIONS_TITLE}\n\nAnswer each by its number, with an option's name or your own words${example ? `, like \`${example.name}: ${example.pick!.id}\`` : ""}. The questions and options are the planner's words.\n\n${lines.join("\n\n")}\n`;
}

/** needs-ruling.md as the decisions make it, for a person who opens the play's folder, or null when there are none. Nothing reads it back while the plan has the data. */
export function rulingText(dir: string, kind: Deliverable, own: readonly Asked[] = []): string | null {
  const all = gateDecisions(dir, kind, own);
  // A tag in a viewer that renders Markdown could hide what follows it.
  return all.length ? decisionsText(all).replace(/<(?=[a-z/!?])/gi, "\\<") : null;
}

/** Its paragraphs, each without its number and Greenware's title. */
const paragraphs = (text: string): string[] => text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/).map((x) => x.replace(/^\s+|\s+$/g, "")).filter((x) => x && x !== DECISIONS_TITLE);
const hashOf = (paragraph: string) => sha256([paragraph.replace(/^\d+\. /, "")]);
/** A file that only says there is nothing to ask. */
const ASKS_NOTHING = /^(?:#[^\n]*\n+)?\W*(?:none|nothing|n\/a|no (?:open |further )?(?:questions?|decisions?|rulings?)(?: (?:needed|required|open|to make|for (?:you|the person)))*)\W*$/i;

/** What the file holds that Greenware didn't write, or "" when all of it is Greenware's. */
function plannersOwn(dir: string, kind: Deliverable, text: string, kept: PlanAsks | null | undefined): string {
  const known = new Set([...(kept?.wrote ?? []), ...paragraphs(rulingText(dir, kind, kept?.asked) ?? "").map(hashOf)]);
  // A play from before gw kept what it wrote: Greenware's own shape, about a decision the plan still has.
  const ids = kept || !text.startsWith(`${DECISIONS_TITLE}\n`) ? [] : readable(dir, kind).map((d) => d.id);
  const own = paragraphs(text).filter((x) => !known.has(hashOf(x)) && !ids.some((id) => /^\d+\. /.test(x) && x.split("\n")[0]!.endsWith(` (\`${id}\`)`))).join("\n\n");
  return ASKS_NOTHING.test(own) ? "" : own;
}

/**
 * Write needs-ruling.md from the plan's decisions, so the person reads exactly what the engine checked. `kept` says what
 * Greenware wrote there last: that text is always replaced, however the plan has changed since. Any other text is the
 * planner's own and may ask what no decision does. No agent can delete a file, so the engine puts it in PLANNER_FILE and
 * keeps its questions: Gate A asks each until a decision does. `found` are the ones that are new.
 */
export function renderDecisions(dir: string, kind: Deliverable, kept?: PlanAsks | null): { kept: PlanAsks; found: Asked[] } {
  const file = join(dir, NEEDS_RULING);
  const now = existsSync(file) ? readFileSync(file, "utf8") : null;
  const own = now === null ? "" : plannersOwn(dir, kind, now, kept);
  const asked = [...(kept?.asked ?? [])];
  const found: Asked[] = [];
  if (own) {
    const aside = join(dir, PLANNER_FILE);
    writeAtomic(aside, `${existsSync(aside) ? `${readFileSync(aside, "utf8").trimEnd()}\n\n---\n\n` : ""}${now!.trim()}\n`);
    const all = readable(dir, kind);
    for (const q of askedIn(own)) {
      const question = all.some((d) => sameWords(d.question, q.title)) ? q.title : q.question;
      if (asked.some((x) => sameWords(x.question, question))) continue;
      const one = { id: `own-${asked.length + 1}`, question, recommendation: q.recommendation, ...(q.quoted ? { quoted: true as const } : {}) };
      asked.push(one);
      found.push(one);
    }
  }
  const text = rulingText(dir, kind, asked);
  if (text !== null) writeAtomic(file, text);
  else if (now !== null) rmSync(file);
  return { kept: { wrote: paragraphs(text ?? "").map(hashOf), asked }, found };
}

export const PLANNER_WROTE = "you wrote needs-ruling.md yourself";
/** What the planner is told about questions it wrote to needs-ruling.md itself. There is nothing for it to delete or undo. */
export const moveToDecisions = (asked: readonly Asked[], file: string): string =>
  `${PLANNER_WROTE}. Greenware writes that file from ${file} "decisions", and has already put yours aside, so leave the file alone. Ask each of these in "decisions", with its id in "asked" and a recommended answer that works if the person approves: ${asked.map((q) => `${q.id}: ${JSON.stringify(q.question)}${q.recommendation === null ? "" : ` (${q.quoted ? "you wrote" : "you recommended"}: ${JSON.stringify(q.recommendation)})`}`).join("; ")}. One that no decision asks goes to the person at Gate A in these words. Example: ${EXAMPLE.replace('"question"', `"asked":["${asked[0]?.id ?? "own-1"}"],"question"`)}`;

/** A spec without the unknowns (`U1: …`) that say which of these decisions asks for them. */
const namedAway = (spec: string, ids: ReadonlySet<string>): string =>
  spec.split("\n").filter((line) => !(/^\s*(?:[-*+]\s+)?(?:\*\*)?U\d+\b/.test(line) && [...line.matchAll(/`([^`]+)`/g)].some((m) => ids.has(m[1]!)))).join("\n");

const EXAMPLE = '{"id":"watch-scope","question":"Who is watched?","options":[{"id":"all","action":"approve","what":"Watch everyone at customer accounts"},{"id":"champions","action":"later","what":"Load the champion list, then watch only champions"}],"recommended":"all"}';

/**
 * What a new plan or spec must get right about its decisions. Run when its stage finishes, never at Gate A, where a
 * decision that breaks one of these is asked and never settled by "as recommended".
 */
export function decisionErrors(dir: string, kind: Deliverable): string[] {
  const file = decisionsFile(kind);
  if (!file) return [];
  const raw = rawDecisions(dir, kind);
  const errors: string[] = [];
  if (raw !== undefined && !Array.isArray(raw)) return [`${file}: decisions must be an array, e.g. [${EXAMPLE}]`];
  const entries: unknown[] = raw ?? [];
  const blocked = blockedRequirements(dir).map((r) => r.key);
  const ids = new Set<string>();
  const settled = new Map<string, string>();
  entries.forEach((d, i) => {
    const parsed = DecisionShape.safeParse(d);
    if (!parsed.success) return void errors.push(`${file}: decisions[${i}]: ${parsed.error.issues.map((x) => `${x.path.join(".") || "entry"}: ${x.message}`).join("; ")}. Example: ${EXAMPLE}`);
    const { id, options, recommended, settles } = parsed.data;
    const at = `${file}: decision ${id}`;
    if (ids.has(id)) errors.push(`${file}: two decisions have id "${id}"`);
    ids.add(id);
    for (const o of options) {
      if (options.find((x) => x.id === o.id) !== o) errors.push(`${at} has two options with id "${o.id}"`);
      else if (!isOptionId(o.id)) errors.push(`${at}: option id ${JSON.stringify(o.id)} must be a short name for what it does, like "hold-for-review": letters, digits, ., _ or -, and not a number or a word like yes, no, hold or later, which a person types as their own answer`);
    }
    if (settles) {
      if (!blocked.includes(settles)) errors.push(`${at} settles "${settles}", which isn't a blocked requirement in requirements.json (${blocked.join(", ") || "none is blocked"}). Leave settles out`);
      else if (settled.has(settles)) errors.push(`${at} and ${settled.get(settles)} both settle ${settles}: ask it once`);
      settled.set(settles, id);
    }
    const pick = options.find((o) => o.id === recommended);
    if (!pick) errors.push(`${at} recommends "${recommended}", which isn't one of its options (${options.map((o) => o.id).join(", ")})`);
    else if (pick.action !== "approve") errors.push(`${at} recommends "${recommended}", whose action is ${pick.action} (${DECISION_ACTIONS[pick.action]}). The recommended answer must work when the person approves this version: plan a workable default, recommend that option with action "approve", and keep "${recommended}" as an option with action "later"`);
    else if (saysOtherwise(pick.what)) errors.push(`${at} recommends "${recommended}" with action "approve", but its text reads as a no, a wait or a condition: "${short(oneLine(pick.what))}". Say what this version does once it is approved ("Hold them for review"). What has to happen first goes in another option, with action "later"`);
  });
  const spec = buildsFunction(kind) && existsSync(join(dir, "spec.md")) ? readFileSync(join(dir, "spec.md"), "utf8") : "";
  if (/^#{2,6}\s+Open decisions\b/im.test(spec)) {
    errors.push(`spec.md: leave out "## Open decisions". Put each one in ${file} "decisions", and Greenware shows them to the person: ${EXAMPLE}`);
  } else if (entries.length) {
    // Gate A asks the data and nothing else, so a question that is only in the text would never be asked.
    for (const q of openInSpec(namedAway(spec, ids))) {
      errors.push(`spec.md asks the person something ${file} "decisions" doesn't: "${short(q.question)}". Gate A asks only what is in "decisions": put it there. If a decision there already asks it, write that decision's id in backticks on its U line. If it is settled, state it as an assumption, under a heading that doesn't say open, decision or ruling`);
    }
  }
  return errors;
}
