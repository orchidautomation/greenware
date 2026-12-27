import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sha256, writeAtomic } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { openInSpec, optionWorks, plain, setsCondition, short } from "./open-decisions.ts";
import { buildsFunction } from "./pipeline.ts";
import { asksToWait, isYes, oneLine, visible } from "./reasons.ts";
import { blockedRequirements, type ClarifyAnswer, clarifyAnswers } from "./requirements.ts";
import type { Deliverable, PlayState } from "./schemas.ts";

/**
 * The decisions a plan leaves to the person at Gate A, as data (ORCHID-775): `decisions` in a workflow's prereqs.json, or
 * in a function's or routine's contract.json. Gate A asks these and reads nothing back out of prose; only a play planned
 * before they existed is read by open-decisions.ts. The approval is bound to the file they are in. What the planner wrote
 * into needs-ruling.md itself follows them as one question, word for word: the engine keeps it in the signed state.json.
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

/** What picking an option does, beside each one at Gate A: Greenware's words, so text that disagrees with its action shows. */
export const PICKING: Record<DecisionAction, string> = {
  approve: "builds this version",
  later: "builds, and this waits until after go-live",
  replan: "sends the plan back",
  reject: "stops here",
  wait: "waits here until that is done",
};

const DecisionShape = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_.-]*$/, "lowercase letters, digits, ., _ or -"),
  question: z.string().trim().min(1),
  options: z.array(z.object({
    id: z.string().trim().min(1),
    action: z.enum(Object.keys(DECISION_ACTIONS) as [DecisionAction, ...DecisionAction[]], { error: () => `action must be one of ${Object.entries(DECISION_ACTIONS).map(([k, v]) => `${k} (${v})`).join(", ")}` }),
    what: z.string().trim().min(1),
  })).min(1),
  recommended: z.string().trim().min(1),
  /** The option a plain "yes" to the question means. */
  yes: z.string().trim().min(1).optional(),
  settles: z.string().trim().min(1).optional(),
  /** The Clarify question this comes from: the option that is what the person answered there and, when the plan recommends another, what changed and why. */
  clarify: z.object({ question: z.string().regex(/^Q\d+$/, "a Clarify question's id, like Q1"), answer: z.string().trim().min(1), changed: z.string().trim().min(1).optional() }).optional(),
});

/**
 * The same as Gate A reads it. Only Greenware asks one without a recommendation: a planner's own is sent back
 * (decisionErrors). "As recommended" never settles it.
 */
const AskedShape = DecisionShape.extend({ recommended: DecisionShape.shape.recommended.optional() });

/** The decision the engine adds about the client's reps. Its id is Greenware's: one a plan wrote under it is replaced. */
export const REPS_DECISION = "client-reps";

type PlanAsks = NonNullable<PlayState["planAsks"]>;

export interface DecisionOption {
  /** What the person can type to pick it, or null when the id can't be told from their own words. */
  id: string | null;
  /** Its id without case or punctuation (bareId), to find it in a person's own words. */
  key: string;
  action: DecisionAction;
  what: string;
  /** Whether approving this version gives it: its action says so. */
  gives: boolean;
  /** Its text could mean a no, a wait or a condition, though its action builds. A guess from words, so it stops nothing: the person who picks it is shown it once first. */
  doubted?: true;
  recommended?: true;
  /** A plain "yes" picks it, because the plan says so or because it repeats the question ("Skip personal emails?", "Skip them"). Without one, gw shows back what a yes would take: "Mail EU contacts?" can have "Leave them out" as its only option. */
  yes?: true;
  /** It is what the person answered in Clarify, as the plan says. */
  answered?: true;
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
  /** Whether "as recommended" can settle it: the option's action is `approve`. */
  follow: boolean;
  /** The blocked requirement its answer settles. Null when it names none, or another decision claims it too. */
  settles: { key: string; need: string } | null;
  /** What the person said in Clarify about it, when the plan names that question, and how the plan departs from it. */
  clarify?: ClarifyAnswer & { changed: string | null };
  /** It is about all the planner wrote itself (`planAsks.aside`), which is shown whole and never read for questions. */
  planners?: true;
}

/** Text that could pass for what Greenware writes around it: a number, a heading, one of its labels, a command. */
const LIKE_OURS = /\((?:builds|sends the plan back|stops here|waits here)\b|(?:^|[^\p{L}\p{N}.])(?:#{1,6}\s|[QU]?\d{1,3}[.):](?:\s|$)|gw\s+[a-z]|--[a-z])|\b(?:recommended|as recommended|later|instead|or|settles?|options?|answers?|still open|decisions?|rulings?|gate [ab]|build follows|first asked|asked this)\b[^:.?!]{0,30}[:→]|→/iu;

/** The planner's text as one clean line, in quotes when it could pass for Greenware's own. */
export function plannerText(text: string): string {
  const line = plain(oneLine(text)).replace(/<!--|-->/g, "").trim();
  return LIKE_OURS.test(line) ? `"${line.replace(/"/g, "'")}"` : line;
}

/** An option id a person's words can't mean something else by: "no" or "wait" stay their own words. */
const OPTION_ID = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;
const PLAIN_ANSWER = /^(?:no|nope|none|never|not|not[-_]now|reject|stop|wait|later|skip|pass|cancel|kill|abort|halt|park|defer|approved?|recommended|as[-_]recommended|defaults?|same|tbd|unsure|\d+)$/i;
/** An id that itself refuses or waits, whatever the option does: `not-yet`, `on-hold`, `no-go`, `nah`, `wait-for-legal`. */
const REFUSAL_ID = /^(?:nah|no go|not (?:yet|now|approved)|(?:on|put on) hold|(?:wait|waiting|hold off|until|pending)(?: .*)?|(?:do not|dont) (?:build|approve|ship|go|publish|launch|proceed|run|start)(?: .*)?)$/;
const spaced = (id: string) => bare(id).toLowerCase().replace(/[-_.]+/g, " ");
/**
 * "hold" alone is a person asking to wait; "hold-for-review" can only be the option. One that approves can't be named
 * like a refusal: a person who types `not-yet` must never start Build.
 */
const isOptionId = (id: string, action: DecisionAction) =>
  OPTION_ID.test(id) && !isYes(bare(id)) && !PLAIN_ANSWER.test(bare(id)) && (/[-_.]/.test(bare(id)) || !asksToWait(id)) && !(action === "approve" && REFUSAL_ID.test(spaced(id)));

/** Quotes, backticks, brackets, emphasis and end punctuation around what was typed: `` `after-legal` ``, "territory", (dont-ship), *dont-ship*, dont-ship, */
const AROUND = "\\s\"'`\u201c\u201d\u201e\u2018\u2019\u201a\u00ab\u00bb()\\[\\]{}<>*_~";
const EDGES = new RegExp(`^[${AROUND}]+|[${AROUND}.,:;!\u2026]+$`, "gu");
export const bare = (text: string): string => text.normalize("NFKC").replace(EDGES, "");
/** An id without case or punctuation: `dont-ship`, `Dont_Ship` and "don't ship" are one. */
export const bareId = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** The option a person picked: what they typed is its id, or all of its text, and nothing else but what stands around it. */
export const optionNamed = (options: readonly DecisionOption[], typed: string): DecisionOption | undefined => {
  const said = bare(typed).toLowerCase();
  if (!said) return undefined;
  const same = options.filter((o) => bare(oneLine(o.what)).toLowerCase() === said);
  return options.find((o) => o.id !== null && bare(o.id).toLowerCase() === said) ?? (same.length === 1 ? same[0] : undefined);
};

/** The options whose id is somewhere in a person's words, as whole words: "dont-ship please", "please don't ship". */
export function optionsIn(options: readonly DecisionOption[], words: string): DecisionOption[] {
  const parts = words.normalize("NFKC").toLowerCase().replace(/['\u2019`]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const runs = new Set(parts.flatMap((_, i) => parts.slice(i, i + 12).map((_, n) => parts.slice(i, i + n + 1).join(""))));
  return options.filter((o) => o.key && runs.has(o.key));
}

type Raw = Record<string, unknown>;

/** An id of two parts or more, `watch-scope`, that no other decision or requirement has. "question-2" could be the second one. */
const canBeTyped = (id: string, taken: readonly string[]) => /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/.test(id) && !/^(?:question|decision|ruling|option|[qu])[._-]?\d/.test(id) && !taken.some((x) => bareId(x) === bareId(id));

/** The file a kind of play keeps its decisions in; null for one that has none. */
export const decisionsFile = (kind: Deliverable): string | null => (kind === "workflow" ? "prereqs.json" : buildsFunction(kind) ? "contract.json" : null);

const contractDecisions = (dir: string): unknown => decisionsIn(dir, "contract.json");
const rawDecisions = (dir: string, kind: Deliverable, instead?: Record<string, string>): unknown => decisionsIn(dir, decisionsFile(kind), instead);

function decisionsIn(dir: string, name: string | null, instead: Record<string, string> = {}): unknown {
  if (!name || (instead[name] === undefined && !existsSync(join(dir, name)))) return undefined;
  try {
    return (JSON.parse(instead[name] ?? readFileSync(join(dir, name), "utf8")) as Raw | null)?.decisions;
  } catch {
    return undefined; // the file's own validation says so
  }
}

/**
 * Every decision the plan leaves open, in its order, then one about what the planner wrote itself (`aside`). One that
 * can't be read is still asked. One the person settled in Clarify isn't: it is in settledInClarify, which Gate A shows.
 */
export function gateDecisions(dir: string, kind: Deliverable, aside?: string): GateDecision[] {
  const listed = planned(dir, kind).filter((d) => !isSettled(d)).map((d, i) => ({ ...d, name: String(i + 1) }));
  if (!aside) return listed;
  return [...listed, { name: String(listed.length + 1), id: null, typed: false, question: `The planner also wrote what is in ${PLANNER_FILE}. ${asideAsks(listed.length)}`, options: [], pick: null, follow: false, settles: null, planners: true }];
}

/**
 * Whether the plan keeps the answer the person gave in Clarify, so there is nothing to ask again. Never for one that
 * settles a blocked requirement, which is blocked because that answer didn't do, or whose text could mean a no or a wait.
 * Nor for an answer from before their words last sent the plan back: those may have changed it, so it is asked.
 */
const isSettled = (d: GateDecision): boolean => Boolean(d.clarify && d.pick?.answered && d.follow && !d.pick.doubted && d.clarify.changed === null && !d.clarify.sentBack && !d.settles);

/** The decisions the plan says the person made in Clarify, for Gate A to show with their answer, so a wrong claim is seen. */
export const settledInClarify = (dir: string, kind: Deliverable): GateDecision[] => planned(dir, kind).filter(isSettled);

/** The Clarify answers the plan's decisions rest on: part of what an approval is bound to, because questions.json isn't. `instead`: as in gateFingerprint. */
export function clarifyBasis(dir: string, kind: Deliverable, instead?: Record<string, string>): string | null {
  const used = planned(dir, kind, instead).flatMap((d) => (d.clarify ? [[d.clarify.id, d.clarify.said, d.clarify.byDefault]] : []));
  return used.length ? canonical(used) : null;
}

/** What the person answered in Clarify, word for word. */
export const saidInClarify = ({ id, said, byDefault, sentBack }: ClarifyAnswer): string => `${byDefault ? `you took the default for ${id} in Clarify` : `you answered ${id} in Clarify`}${sentBack ? ", before you last sent the plan back" : ""}: "${oneLine(said).replace(/"/g, "'")}"`;
/** For a decision still asked: that answer, and what the plan changes. */
export const earlierAnswer = (d: GateDecision): string | null => (d.clarify ? `Earlier ${saidInClarify(d.clarify)}.${d.clarify.changed ? ` What changed: ${d.clarify.changed}` : ""}` : null);

function planned(dir: string, kind: Deliverable, instead?: Record<string, string>): GateDecision[] {
  const raw = rawDecisions(dir, kind, instead);
  if (raw === undefined || raw === null) return [];
  const entries: unknown[] = Array.isArray(raw) ? raw : [raw];
  const parsed = entries.map((d) => ((d as Raw | null)?.id === REPS_DECISION ? AskedShape : DecisionShape).safeParse(d));
  const claims = parsed.flatMap((p) => (p.success && p.data.settles ? [p.data.settles] : []));
  const blocked = blockedRequirements(dir);
  const answers = parsed.some((p) => p.success && p.data.clarify) ? clarifyAnswers(dir) : new Map<string, ClarifyAnswer>();
  return parsed.map((p, i): GateDecision => {
    const name = String(i + 1);
    if (!p.success) return { name, id: null, typed: false, question: `the plan's question can't be read (${decisionsFile(kind)} decisions[${i}])`, options: [], pick: null, follow: false, settles: null };
    const { id, question, options, recommended, yes, settles, clarify } = p.data;
    const once = (x: string) => options.filter((o) => bareId(o.id) === bareId(x)).length === 1;
    const at = recommended !== undefined && once(recommended) ? options.findIndex((o) => o.id === recommended) : -1;
    const follow = at >= 0 && options[at]!.action === "approve";
    // One for after go-live leaves this version on the recommendation, so that one has to work, and its doubts count.
    const doubts = (o: { action: DecisionAction; what: string }) => (o.action === "later" ? follow && doubtful(options[at]!.what) : o.action === "approve" && doubtful(o.what));
    const clean = options.map((o, i): DecisionOption => ({ id: once(o.id) && isOptionId(o.id, o.action) ? o.id : null, key: bareId(o.id), action: o.action, what: plannerText(o.what), gives: o.action === "later" ? follow : o.action === "approve", ...(doubts(o) ? { doubted: true as const } : {}), ...(i === at ? { recommended: true as const } : {}) }));
    const meant = yes !== undefined ? (once(yes) ? options.findIndex((o) => o.id === yes) : -1) : at >= 0 && options.every((o, i) => (i === at ? saysYes(question, o.what) : !saysYes(question, o.what) && !/^\W*yes\b/i.test(o.what))) ? at : -1;
    if (meant >= 0) clean[meant]!.yes = true;
    const said = clarify && answers.get(clarify.question);
    if (said && once(clarify.answer)) clean.forEach((o, i) => options[i]!.id === clarify.answer && (o.answered = true));
    const need = settles && claims.filter((k) => k === settles).length === 1 ? blocked.find((r) => r.key === settles) : undefined;
    return { name, id, typed: canBeTyped(id, [...blocked.map((r) => r.key), ...parsed.flatMap((x, j) => (x.success && j !== i ? [x.data.id] : []))]), question: plannerText(question), options: clean, pick: clean[at] ?? null, follow, settles: need ? { key: need.key, need: plannerText(need.need) } : null, ...(said ? { clarify: { ...said, changed: clarify.changed ? plannerText(clarify.changed) : null } } : {}) };
  });
}

/** What a yes-or-no question asks for, in its own words: "should we skip personal emails?" is `skip personal emails`. Null for one with more in it than that: another sentence, a list, a choice, a no. */
function askedFor(question: string): string | null {
  const text = /^([^.?!,;:()\u2013\u2014]+)\?$/.exec(plain(oneLine(question)).toLowerCase())?.[1]!.trim();
  if (!text || /\b(?:or|not|recommend\w*|suggest\w*|why|how|who|whom|whose|what|which|when|where)\b|n['\u2019]?t\b/.test(text)) return null;
  return text.replace(/^(?:(?:and|so|then) )?(?:should|shall|can|may|do) (?:we|i) /, "");
}
/** Verbs that mean the same with "them" after them. "Keep competitors out?" isn't "Keep them", so `keep`, `leave`, `take` and the like aren't here. */
const WITH_THEM = /^(skip|exclude|include|drop|remove|add|email|mail|contact|enrich|suppress|block|use|watch|score|sync) (.+)$/;
/** In what the verb is done to, a word that could turn it around or limit it: "Email customers only after they opt in?" and "Email fewer contacts?" aren't "Email them". A number and a word like "weekly" are limits too. */
const LIMITS = /^(?:no|none|nobody|nothing|never|only|just|few|and|but|if|unless|while|once|twice|until|till|after|before|since|because|except|besides|outside|apart|without|with|to|for|from|of|in|on|at|by|as|via|per|than|then|out|off|up|down|away|back|over|into|onto|under|again|instead|rather|too|also|even|still|yet|now|later|first|last|both|either|neither|always|often|sometimes|seldom|every|each|per|fewer|less|least|more|most|some|half|max|min|maximum|minimum|sooner|later|faster|slower|longer|shorter|bigger|larger|smaller|higher|lower|\p{L}+ly|.*\d.*)$/u;
/** What already leaves something out, so "them" could mean either side: "Skip excluding customers?" isn't "Skip them". */
const LEFT_OUT = /exclu|suppress|skip|stop|block|omit|ignor|remov|drop|unsubscrib|filter|avoid|blacklist|opt(?:ed|ing)?-?outs?/;
/** What makes a yes less than one: "Yes, but only the US", "Yes, unless they opted out". */
const HEDGED = /\b(?:but|except|excluding|only|just|unless|if|once|when|while|after|before|until|till|provided|providing|assuming|depending|though|although|however|instead|rather|not|no|never|without)\b|n['\u2019]?t\b/i;
/** The same after a "Yes,": an option that repeats its whole question can hold these, since the question does too. */
const YES_OUTSIDE = /\b(?:outside|other than|apart from|besides)\b/i;
/** A recommendation that says yes and sets no condition. */
export const isPlainYes = (what: string): boolean => /^\W*yes(?:$|[\s,.:;!\u2013\u2014-])/i.test(what) && !HEDGED.test(what) && !YES_OUTSIDE.test(what) && !setsCondition(what);
/** Whether an option is a yes to its question for certain: it says yes, repeats what was asked, or repeats its verb with "them" ("Skip personal emails?", "Skip them"). In any doubt it isn't. */
function saysYes(question: string, what: string): boolean {
  const asked = askedFor(question);
  const said = plain(oneLine(what)).toLowerCase().replace(/[.!]$/, "").trim();
  if (!asked || SAYS_NO.test(said)) return false;
  if (isPlainYes(said) || (said === asked && !HEDGED.test(said) && !setsCondition(said))) return true;
  const [, verb, about] = WITH_THEM.exec(asked) ?? [];
  const words = about?.split(" ") ?? [];
  return words.length > 0 && words.length <= 5 && words.every((w) => /^[\p{L}\p{N}][\p{L}\p{N}'\u2019-]*$/u.test(w) && !LIMITS.test(w) && !LEFT_OUT.test(w)) && new RegExp(`^${verb} (?:them|it|these|those)$`).test(said);
}
const doubtful = (what: string) => !optionWorks(plain(oneLine(what)));
/** An option that opens with a no: a "yes" that picks it is shown back first, whatever the plan says. */
export const SAYS_NO = /^\W*(?:no|nope|none|not|never|nobody|nothing|do not|don\W?t)\b/i;
/** A plain yes goes through at once only for the option the plan both recommends and says a yes means. */
export const yesIsPlain = (o: DecisionOption): boolean => Boolean(o.yes && o.recommended) && !SAYS_NO.test(o.what);

/** What stands before an option at Gate A: which answer it is, and what picking it does. */
export function optionLabel(o: DecisionOption, recommended: DecisionOption | null, follow: boolean): string {
  const does = o.action === "later" && !o.gives ? "can't be picked: the recommendation doesn't work in this version" : `${PICKING[o.action]}${o.doubted && o.action === "approve" ? ", whatever its text says" : ""}`;
  return `${o === recommended ? (follow ? "Recommended" : "Recommended, but it needs your own answer") : o.action === "approve" ? "Or" : o.action === "later" ? "Later" : "Instead"} (${does}${o.yes ? "; a plain yes picks it" : ""})`;
}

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

const ASIDE = "The planner also wrote this.";
const asideAsks = (listed: number) => `Is everything in it settled by ${listed ? "the decisions above" : "the plan as it stands"}, or what should happen?`;
/** More than a person reads at a gate; the rest stays in PLANNER_FILE. */
const ASIDE_CHARS = 10_000;
const ASIDE_LINES = 300;

/** The planner's own text as a quote: with every line marked, nothing in it can add a heading, a number or a ruling to what it stands in. */
export function quotedAside(aside: string, indent = ""): string {
  const shown = aside.split("\n").slice(0, ASIDE_LINES).join("\n").slice(0, ASIDE_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  const left = aside.length - shown.length;
  return [...shown.split("\n").map((l) => `${indent}> ${l}`.trimEnd()), ...(left > 0 ? [`${indent}Cut here: ${left} more characters. All of it is in ${PLANNER_FILE}.`] : [])].join("\n");
}

/** The decisions as the person reads them, on every surface, with the planner's own text (`aside`) under its question. Written from the data each time it is shown. */
export function decisionsText(all: readonly GateDecision[], aside?: string): string {
  const option = (o: DecisionOption, d: GateDecision) => `   - ${optionLabel(o, d.pick, d.follow)}: ${o.id ? `\`${o.id}\` ` : ""}${o.what}`;
  const example = all.find((d) => d.pick?.id && d.follow);
  const lines = all.map((d) =>
    d.planners ? `${d.name}. ${ASIDE} ${asideAsks(all.length - 1)}\n${quotedAside(aside ?? "", "   ")}` : [
      `${d.name}. ${d.question}${d.id && d.typed ? ` (\`${d.id}\`)` : ""}`,
      ...(d.clarify ? [`   - ${earlierAnswer(d)}`] : []),
      ...(d.settles ? [`   - Settles the blocked requirement \`${d.settles.key}\`: ${d.settles.need}`] : []),
      ...(d.pick ? [option(d.pick, d)] : []),
      ...d.options.filter((o) => o !== d.pick).map((o) => option(o, d)),
    ].join("\n"));
  return `${DECISIONS_TITLE}\n\nAnswer each by its number, with ${all.some((d) => d.options.length) ? "an option's name or " : ""}your own words${example ? `, like \`${example.name}: ${example.pick!.id}\`` : ""}.${example ? ` \`${example.name}: as recommended\` takes the recommendation.` : ""} Greenware shows you some answers once more before they count: your own words, a plain yes the plan doesn't tie to its recommendation, and an option whose text could mean a no or a wait. The questions and options are the planner's words.\n\n${lines.join("\n\n")}\n`;
}

/** needs-ruling.md as the decisions make it, for a person who opens the play's folder, or null when there are none. Nothing reads it back while the plan has the data. */
export function rulingText(dir: string, kind: Deliverable, aside?: string): string | null {
  const all = gateDecisions(dir, kind, aside);
  // A tag in a viewer that renders Markdown could hide what follows it.
  return all.length ? decisionsText(all, aside).replace(/<(?=[a-z/!?])/gi, "\\<") : null;
}

/** Its paragraphs, each without its number. */
const paragraphs = (text: string): string[] => text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/);
const hashOf = (paragraph: string) => sha256([paragraph.trim().replace(/^\d+\. /, "")]);
/** Safe to print, with every line and word where the planner put it; only runs of blank lines are shortened. */
const printable = (text: string) => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((l) => visible(l.replaceAll("\t", "  ")).trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
/** Nothing is judged from what the planner's text says, except that it is empty or this one line. */
const NOTHING = /^\s*(?:none|nothing to rule on)\.?\s*$/i;
const wrote = (text: string) => (NOTHING.test(printable(text)) ? "" : printable(text));

/** What needs-ruling.md holds that Greenware didn't write: all of a file with nothing of Greenware's in it, else each paragraph Greenware didn't write as it stands. */
function plannersOwn(dir: string, kind: Deliverable, text: string, kept: PlanAsks | null | undefined): string {
  const title = hashOf(DECISIONS_TITLE);
  const known = new Set([...(kept?.wrote ?? []), ...paragraphs(rulingText(dir, kind, kept?.aside) ?? "").map(hashOf)]);
  known.delete(title);
  const all = paragraphs(text);
  const own = all.filter((x) => !known.has(hashOf(x)));
  return own.length === all.length ? wrote(text) : printable(own.filter((x) => hashOf(x) !== title).join("\n\n"));
}

/**
 * All the planner has written for the person outside `decisions`, in needs-ruling.md or PLANNER_FILE, with what was put
 * aside before; undefined when it wrote nothing. It only reads: the caller signs the answer into the state first, so a
 * run killed before the files are written loses nothing.
 */
export function putAside(dir: string, kind: Deliverable, kept?: PlanAsks | null): string | undefined {
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const holds = (a: string, b: string) => `\n${a}\n`.includes(`\n${b}\n`);
  let aside = kept?.aside ?? "";
  for (const text of [wrote(read(PLANNER_FILE)), plannersOwn(dir, kind, read(NEEDS_RULING), kept)]) {
    if (!text || holds(aside, text)) continue;
    aside = !aside || holds(text, aside) ? text : `${aside}\n\n---\n\n${text}`;
  }
  return aside || undefined;
}

/**
 * Write needs-ruling.md from the plan's decisions, so the person reads exactly what the engine checked, and last, word
 * for word, what the planner wrote itself. `wrote` says what Greenware wrote there last: that is always replaced,
 * however the plan has changed since.
 */
export function renderDecisions(dir: string, kind: Deliverable, aside?: string): PlanAsks {
  const put = (name: string, text: string | null) => (text ? writeAtomic(join(dir, name), text) : rmSync(join(dir, name), { force: true }));
  const text = rulingText(dir, kind, aside);
  put(PLANNER_FILE, aside ? `${aside}\n` : null);
  put(NEEDS_RULING, text);
  return { wrote: paragraphs(text ?? "").filter((x) => x.trim() !== DECISIONS_TITLE).map(hashOf), ...(aside ? { aside } : {}) };
}

const askThem = (kind: Deliverable) => `Put every question in it into ${decisionsFile(kind)} "decisions", each with a recommended answer that works if the person approves. Leave both files alone. The person is shown the text at Gate A as well, and asked whether your decisions settle all of it. Example of a decision: ${EXAMPLE}`;
/** What an attempt that wrote the file is told. There is nothing for it to delete or undo. */
export const plannerWrote = (kind: Deliverable): string => `you wrote ${NEEDS_RULING} yourself. Greenware writes that file, and has put your text in ${PLANNER_FILE}. ${askThem(kind)}`;
/** The planner's own text, for the next attempt of the stage that writes the decisions. */
export const asidePrompt = (kind: Deliverable, aside: string | undefined): string => (aside ? `\n\n## What an earlier attempt wrote to ${NEEDS_RULING} itself\n\nGreenware writes that file, and keeps this text in ${PLANNER_FILE}. ${askThem(kind)}\n\n${quotedAside(aside)}\n` : "");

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
  const answers = clarifyAnswers(dir);
  // Gate A asks a workflow's decisions from prereqs.json alone, so these would be neither asked nor refused.
  if (kind === "workflow" && contractDecisions(dir) !== undefined) errors.push(`contract.json: a workflow's decisions go in ${file} "decisions", not here, or nobody is asked them. Move them there and take "decisions" out of contract.json`);
  const ids = new Set<string>();
  const taken = new Map<string, string>();
  const settled = new Map<string, string>();
  entries.forEach((d, i) => {
    // Greenware's own, left from an earlier plan: it is written again once this one passes.
    if ((d as Raw | null)?.id === REPS_DECISION) return;
    const parsed = DecisionShape.safeParse(d);
    if (!parsed.success) return void errors.push(`${file}: decisions[${i}]: ${parsed.error.issues.map((x) => `${x.path.join(".") || "entry"}: ${x.message}`).join("; ")}. Example: ${EXAMPLE}`);
    const { id, options, recommended, yes, settles, clarify } = parsed.data;
    const at = `${file}: decision ${id}`;
    const same = taken.get(bareId(id));
    if (same) errors.push(same === id ? `${file}: two decisions have id "${id}"` : `${file}: decisions "${same}" and "${id}" differ only in punctuation. Give each its own name`);
    ids.add(id);
    taken.set(bareId(id), id);
    for (const o of options) {
      const first = options.find((x) => bareId(x.id) === bareId(o.id))!;
      if (first !== o) errors.push(first.id === o.id ? `${at} has two options with id "${o.id}"` : `${at}: options "${first.id}" and "${o.id}" differ only in case or punctuation, so nobody can say which one is meant. Give each its own name`);
      else if (o.action === "approve" && REFUSAL_ID.test(spaced(o.id))) errors.push(`${at}: option "${o.id}" has action "approve", but its name reads as a no or a wait. Name it for what this version does, like "hold-for-review", or give it the action it has`);
      else if (!isOptionId(o.id, o.action)) errors.push(`${at}: option id ${JSON.stringify(o.id)} must be a short name for what it does, like "hold-for-review": letters, digits, ., _ or -, and not a number or a word like yes, no, hold or later, which a person types as their own answer`);
    }
    if (yes !== undefined && !options.some((o) => o.id === yes)) errors.push(`${at}: yes is "${yes}", which isn't one of its options (${options.map((o) => o.id).join(", ")}). It names the option a plain "yes" to the question means; leave it out when none does`);
    if (settles) {
      if (!blocked.includes(settles)) errors.push(`${at} settles "${settles}", which isn't a blocked requirement in requirements.json (${blocked.join(", ") || "none is blocked"}). Leave settles out`);
      else if (settled.has(settles)) errors.push(`${at} and ${settled.get(settles)} both settle ${settles}: ask it once`);
      settled.set(settles, id);
    }
    if (clarify) {
      const { question, answer, changed } = clarify;
      if (!answers.has(question)) errors.push(`${at} says it comes from ${question}, which the person didn't answer in Clarify (they answered ${[...answers.keys()].join(", ") || "none"}). Leave "clarify" out, and Gate A asks it as new`);
      else if (!options.some((o) => o.id === answer)) errors.push(`${at}: clarify.answer is "${answer}", which isn't one of its options (${options.map((o) => o.id).join(", ")}). Give their answer to ${question} ("${short(answers.get(question)!.said)}") an option of its own, and name it there`);
      else if (answer !== recommended && !changed) errors.push(`${at} recommends "${recommended}", and the person answered "${answer}" (${question}). Recommend their answer, or say in clarify.changed what changed since and why, for Gate A to show them`);
      else if (answer === recommended && changed) errors.push(`${at} recommends the person's own answer (${question}), and clarify.changed says something changed. Leave clarify.changed out, or recommend what the plan does instead`);
    }
    const pick = options.find((o) => o.id === recommended);
    if (!pick) errors.push(`${at} recommends "${recommended}", which isn't one of its options (${options.map((o) => o.id).join(", ")})`);
    else if (pick.action !== "approve") errors.push(`${at} recommends "${recommended}", whose action is ${pick.action} (${DECISION_ACTIONS[pick.action]}). The recommended answer must work when the person approves this version: plan a workable default, recommend that option with action "approve", and keep "${recommended}" as an option with action "later"`);
  });
  const spec = buildsFunction(kind) && existsSync(join(dir, "spec.md")) ? readFileSync(join(dir, "spec.md"), "utf8") : "";
  if (/^#{2,6}\s+Open decisions\b/im.test(spec)) {
    errors.push(`spec.md: leave out "## Open decisions". Put each one in ${file} "decisions", and Greenware shows them to the person: ${EXAMPLE}`);
  } else if (entries.length) {
    // Gate A asks the data and nothing else, so a question that is only in the text would never be asked.
    for (const q of openInSpec(namedAway(spec, ids), true)) {
      errors.push(`spec.md asks the person something ${file} "decisions" doesn't: "${short(q.question)}". Gate A asks only what is in "decisions": put it there. If a decision there already asks it, write that decision's id in backticks on its U line. If it is settled, state what was settled, with no question and no recommendation`);
    }
  }
  return errors;
}
