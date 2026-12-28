import { ADVISED, splitAdvice } from "./advice.ts";
import { oneLine, unsettled } from "./reasons.ts";

/**
 * The decisions a plan or spec leaves to the person at Gate A, read out of the agent's prose by code, so an approval can
 * be checked against each one (ORCHID-756). When the text is unclear this errs towards one decision too many: the person
 * sees it listed and answers it, where a missed one would go to Build with nobody having decided it.
 */

export interface Decision {
  /** What a ruling on it starts with: `1`, `Q3`, `consent.eu`, an audience cut's name. */
  name: string;
  /** On one line, without its recommendation. */
  question: string;
  /** Null when none is given. The planner's own sentence (`quoted`) when it can't be put as "recommended: …". */
  recommendation: string | null;
  quoted?: boolean;
  /** False for one that says no, waits or sets a condition: "as recommended" can't settle it. */
  follow: boolean;
  /** Its heading or first sentence: a blocked requirement named there is what the question is about. */
  title: string;
  /** The recommendation is stated as one ("Recommendation: …", "I recommend …"), not the word in passing. */
  stated: boolean;
  /** Where gw numbered it itself: `none`, the file gave it no number; `repeated`, the file uses a number more than once. */
  numberedBy?: "none" | "repeated";
}

/** A question's number as both sides write it: `01` and `1` are the same, and so are `q3` and `Q3`. */
export const numberName = (label: string): string => label.toUpperCase().replace(/\d+/g, (n) => String(Number(n)));
/** Whether a decision goes by a number, not by a key or an audience cut's name. */
export const isNumberName = (name: string): boolean => /^[QU]?\d+$/.test(name);

/** Whether a question goes by an id, `Q3` or `U1`, which names something else in the play too. */
const isId = (mark: string | null): boolean => /^[QU]/.test(mark ?? "");

/** Heads the planner's questions in a gate's feedback file, under the person's rulings. */
export const QUESTIONS_HEADING = "## Which question each number is";
/** Heads what the planner wrote itself, after everything else in the file. */
export const PLANNER_HEADING = "## What the planner wrote itself";
const before = (heading: string, text: string): string => {
  const at = text.lastIndexOf(`\n${heading}\n`);
  return at < 0 ? text : text.slice(0, at);
};
/** A feedback file without what the planner wrote itself. */
export const withoutPlanners = (feedback: string): string => before(PLANNER_HEADING, feedback);
/** Heads what an assistant advised and the person agreed to (advice.ts), after the person's own words. */
const ADVICE_HEADING = "## Advice the person agreed to";
/** The person's words of a rejection as its feedback file keeps them, with what they agreed to apart from them. */
export function feedbackText(comment: string): string {
  const { words, advice } = splitAdvice(comment.trim());
  return advice === null ? words : `${words}\n\n${ADVICE_HEADING}\n\nThe change to make, in ${ADVISED}: ${advice}`;
}

/** A feedback file as a stage that judges the draft reads it: what the person ruled and what they agreed to, without the planner's part. */
export const ruledWords = (name: string, feedback: string): string => {
  const theirs = withoutPlanners(feedback);
  return name.startsWith("gate-A-rulings-") ? before(QUESTIONS_HEADING, theirs) : theirs;
};

/**
 * A feedback file without the planner's questions and text or an assistant's advice, for a check on what the person themselves named. Only the
 * file an approval's rulings go in has the questions; in any other, the same heading is something the person wrote.
 */
export const personsWords = (name: string, feedback: string): string => {
  const theirs = ruledWords(name, feedback);
  return name.startsWith("gate-A-rulings-") ? theirs : before(ADVICE_HEADING, theirs);
};

/**
 * Who a file in feedback/ speaks for. The engine writes them all: a person's words, what Clay said about the draft, or
 * the findings of the stage that checked it. Only the first are rulings.
 */
export const feedbackFrom = (name: string): "person" | "clay" | "findings" => (/^(publish|gate_b)-\d+\.md$/.test(name) ? "clay" : /^(verify|audit)-\d+\.md$/.test(name) ? "findings" : "person");

/** Every kind of line break as one: a file saved on Windows, or with a U+2028 in it, has the same lines. */
const breaks = (text: string) => text.replace(/\r\n|[\r\u0085\u2028\u2029]/g, "\n");

/** `1.`, `**2)**`, `## Decision 3:`, `- Q4 —`, `| 5 |`: the mark in front, the number, what follows it. */
const LABELLED = /^(\s*)(#{1,6}\s+|[-*+]\s+|\|\s*)?(?:\*\*|__)?(?:(?:decision|question|ruling)\s+)?#?([QU]?\d{1,3})(?:\*\*|__)?\s*(?:[.):](?=\s|\*|_|$)|\s[–—-]\s|\|)(?:\*\*|__)?\s*(.*)$/i;
const RECOMMENDS = /\b(?:(?:I|we|my|our|the)\s+)?(?:recommend(?:ed|ation|s)?|suggest(?:ed|ion)?)\b[\s:*_–—-]*/i;
const STATED = /\brecommend(?:ed|ation)?\b\W{0,4}:|\b(?:I|we) recommend\b/i;
const NO_RECOMMENDATION = /\bno (?:recommendation|suggestion)\b/i;

export const plain = (text: string) => oneLine(text.replace(/\*\*|__|`/g, "").replace(/^\s*[-*+]\s+/gm, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
export const short = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** The first recommendation in a text, to its end. */
function recommended(text: string): { before: string; said: string } | null {
  const at = NO_RECOMMENDATION.test(text) ? null : RECOMMENDS.exec(text);
  const said = at ? text.slice(at.index + at[0].length).trim() : "";
  return at && said && !/^(?:none|n\/a)\b/i.test(said) ? { before: text.slice(0, at.index).trim(), said } : null;
}

/** The floor: "as recommended" never settles one of these, whatever the checks below make of it. */
const NOT_TO_APPROVE = /\b(?:do not|don\W?t) approve\b|^reject\b/i;
/** Says not to go on with the play itself, to wait, or to ask first: "don't approve", "hold off until …", "yes, once legal signs". */
const PLAY = String.raw`(?:this|it|the (?:whole )?(?:play|plan|version|approval|gate|spec|design|build|workflow|function|routine|draft))\b`;
const ENDS = String.raw`\s*(?:$|[.,;:!–—-])`;
const CONDITIONS = [
  /\b(?:not yet|not until|not before|contingent on|subject to|depends on|provided that|assuming|await(?:s|ing)?|waiting (?:on|for)|pending (?:the |a |your |their |our )?(?:legal|client|customer|approval|review|sign|decision|answer))\b/i,
  /\b(?:needs?|get|gets|requires?|ask for|with) [^.;]*\b(?:sign[- ]?off|approval|permission|go-ahead)\b|\bonly (?:with|if|once|after|when)\b/i,
  /^(?:yes|no|ok|okay|keep|go|proceed)\b[^.;]*\b(?:if|unless|once|after|until|when)\b/i,
  /\b(?:if|unless|once|after|when|until|till|as long as)\b[^.;]*\b(?:agree|confirm|approve|sign|okay|object|decide|clear|accept)(?:s|d|ed)?\b/i,
];
const NOT_NOW = [
  /\b(?:do not|don\W?t|never|shouldn\W?t|should not|can\W?t|cannot|against|not to|not) (?:\w+ )?(?:approv(?:e|ing)|proceed(?:ing)?|go(?:ing)? (?:ahead|live)|publish(?:ing)?|ship(?:ping)?|launch(?:ing)?)\b/i,
  new RegExp(String.raw`\b(?:do not|don\W?t|never|shouldn\W?t|should not|can\W?t|cannot|against|not) (?:build|run|start)(?:n?ing)?(?:\s+(?:${PLAY}|yet\b|now\b|anything\b)|${ENDS})`, "i"),
  // "Hold rows with no domain" is an answer; "hold it" and "stop here" are about the play.
  new RegExp(String.raw`^(?:reject|hold|stop|pause|wait|postpone|defer|cancel|drop|scrap)(?:ed|ing)?(?:${ENDS}|\s+(?:${PLAY}|(?:here|now|for|on|until|till|and|everything|at gate)\b))`, "i"),
  new RegExp(String.raw`\b(?:rework|redo|revise|rethink|rewrite|send back) ${PLAY}|^(?:replan|rework)\b|\bno[- ]go\b|\bhold(?:ing)? off\b|\bstop here\b`, "i"),
  ...CONDITIONS,
];
/** A yes that comes with something first: "yes but legal first", "sure, as long as it stays under 25". */
const YES_BUT = /^(?:yes|yep|yeah|ok|okay|sure|fine|good|go ahead|approved?|agreed)\b.*\b(?:if|unless|once|after|before|until|when|provided|providing|assuming|as long as|depending|first(?=\s*(?:$|[.,;!)])))\b/i;
/** Whether an answer to a question sets a condition, which gw can't hold Build to. It leans towards yes: the person is only shown it once. */
export const setsCondition = (answer: string): boolean => YES_BUT.test(answer) || CONDITIONS.some((r) => r.test(answer));

/** In prose, "send it" could be the plan going back. */
const SENDS_PLAY = new RegExp(String.raw`\bsend ${PLAY}`, "i");
/** In an option, "send it" is about the plan unless it says how or where to, and doesn't come back or wait for someone's yes. */
const SENDS_PLAY_BACK = new RegExp(
  String.raw`\bsend (?:(?:it|this)\b(?! (?:to|into|in|by|via|on|at|as|from|through|over|every|each|daily|weekly|monthly|straight|directly|only)\b)|(?:it|this)\b[^.;]*\b(?:back|again|first|legal|compliance|security|planner|planning|plan|replan|rework|review|approval|approve)\b|the (?:whole )?(?:play|plan|version|approval|gate|spec|design|build|workflow|function|routine|draft)\b)`,
  "i",
);
/** Words that say the plan is meant, not what it works on. */
const ABOUT_PLAY = /\b(?:plans?|versions?|v\d+|play|approval|gate|spec|design|build|workflow|function|routine|draft|idea|proposal|replan|planner)\b/i;
/** "Reject leads under 50 employees": what the workflow does with records. Anything else after "reject" could be the plan. */
const REJECTS_RECORDS = new RegExp(
  String.raw`^reject(?:s|ing)? (?:(?!(?:it|this|that|both|and|or|but|until|till|to|now|here|for|at|by|as|if|unless|when|while|because|since|once|after|before|with|without|so|on|in|of|from|not|no|yet|then|today)\b)[\w&'’-]+ ){0,3}(?:leads?|accounts?|contacts?|compan(?:y|ies)|rows?|records?|people|persons?|domains?|e?-?mails?|addresses|deals?|opportunit(?:y|ies)|prospects?|sign-?ups?|candidates?|duplicates?|customers?|competitors?|partners?|entries|submissions?|titles?|profiles?|anyone|anything)\b`,
  "i",
);
/** What a sentence can open with before it says what it means: "No, stop here". */
const OPENING = /^(?:(?:no|nope|yes|yep|ok|okay|well|sorry|actually|then|so|please|just|better|and|but|or)\b[\s,.:;!–—-]*)+/i;
/** A text as it stands, and each of its sentences without the words it opens with: every rule that looks at the start looks at each. */
const starts = (text: string): string[] => [text, ...text.split(/(?<=[.?!])\s+/).map((s) => s.replace(OPENING, ""))];
const stops = (text: string, sends: RegExp): boolean => starts(text).some((x) => sends.test(x) || NOT_NOW.some((r) => r.test(x)));

/** The end of an option's sentence, or of its first part. */
const DONE = String.raw`\s*(?:$|[.,;:!–—-])`;
const THE_PLAN = String.raw`(?:plan|version|spec|design|play|build|workflow|function|routine|draft|approval)\b`;
/** An option beside "builds this version" that says nothing is built, or that the plan changes first: "Skip this version", "Needs a new plan". Short ones only, whole: "Skip it when the domain is missing" is what a workflow does. */
const NOT_BUILT = [
  new RegExp(String.raw`^(?:skip|abandon|shelve|park|kill|abort|ditch|bin|forget|pass on|delay|leave)(?:ing)?(?:\s+(?:it|this|that|this one|(?:(?:this|the|that) )?(?:whole )?${THE_PLAN}))?(?: (?:for now|for later|alone|here|entirely|altogether))?${DONE}`, "i"),
  new RegExp(String.raw`\b(?:needs?|requires?|wants?|calls for|make|write|draft|get|wait for) (?:(?:a|an|the|some) )?(?:whole |completely |entirely )?(?:new|different|another|other|second|revised|updated|changed|better|next) ${THE_PLAN}`, "i"),
  new RegExp(String.raw`^(?:(?:a|an) )?(?:new|different|another|next) ${THE_PLAN}`, "i"),
  new RegExp(String.raw`^not (?:(?:in|for|with|part of) )?(?:this|the current) ${THE_PLAN}${DONE}`, "i"),
  new RegExp(String.raw`^(?:(?:do|build|ship|launch|run|make) nothing|nothing (?:is|gets|will be) (?:built|shipped|launched|run|made)|no (?:build|go|launch|${THE_PLAN})|never ?mind)${DONE}`, "i"),
  new RegExp(String.raw`^(?:(?:start|do it|plan it|plan this|plan|try) (?:over|again)|redesign(?: (?:it|this))?|(?:go )?back to (?:the )?(?:plan|planning|planner|spec|design|drawing board))${DONE}`, "i"),
  new RegExp(String.raw`\b(?:change|fix|redo|rewrite|update|correct) (?:the|this) ${THE_PLAN}`, "i"),
];

/** Whether "as recommended" can settle a decision with this recommendation, `all` being the file's text from it on. In doubt it can't, and the person is asked. */
export function followable(text: string, quoted = false, all = text): boolean {
  if ([text, all, short(all)].some((x) => NOT_TO_APPROVE.test(x))) return false;
  return works(text, quoted, SENDS_PLAY);
}

/**
 * Whether an option the plan marks as fine to approve (`decisions`) says so too. Beside that mark, "send it to the AE" and
 * "reject leads under 50 employees" are what the workflow does; in prose, with no mark, `followable` still doubts them.
 */
export function optionWorks(text: string): boolean {
  const refuses = (x: string) => /\b(?:do not|don\W?t) approve\b/i.test(x) || (/^reject/i.test(x) && (!REJECTS_RECORDS.test(x) || ABOUT_PLAY.test(x)));
  return !starts(text).some((x) => refuses(x) || NOT_BUILT.some((r) => r.test(x))) && works(text, /\brecommend/i.test(text), SENDS_PLAY_BACK);
}

function works(text: string, quoted: boolean, sends: RegExp): boolean {
  if (text.length > 2000 || stops(text, sends)) return false;
  if (quoted) return !/\b(?:not|never|nothing|cannot|neither|nor|hardly|against)\b|n['’]t\b/i.test(text);
  const first = /^.*?[.?!](?=\s|$)/.exec(text)?.[0] ?? text;
  return !["open", "stop"].includes(unsettled(first) ?? "");
}

type Said = Pick<Decision, "question" | "recommendation" | "quoted" | "follow" | "stated">;

/** What a question's lines recommend, and their text without it. This decides what is shown, never what is asked. */
function recommendationIn(lines: string[]): Said {
  const text = lines.map(plain).filter(Boolean).join("\n");
  const whole = plain(lines.join("\n"));
  const all = recommended(whole)?.said;
  if (!all) return { question: short(whole.replace(NO_RECOMMENDATION, "").trim()), recommendation: null, follow: false, stated: false };
  const found = [...text.matchAll(new RegExp(RECOMMENDS, "gi"))];
  const after = (m: RegExpExecArray) => text.slice(m.index + m[0].length);
  const stated = STATED.test(lines.join("\n"));
  // Taken apart only where it is a statement of its own. "I don't recommend raising it" and "25 is recommended: 50 breaks it" aren't.
  const rec = found.find((m) => {
    const [word] = m;
    const before = text.slice(0, m.index);
    if (["", ")"].includes(text.charAt(m.index + word.length))) return false;
    if (/^(?:I|we)\b/i.test(word)) return !/(?:\b(?:not|never|nothing)\b|n['’]t\b)(?:\s+\w+){0,3}\s*$|(?:^|[.?!\n]\s*)(?:only )?(?:if|unless|once|until|when)\b[^.?!\n]*$/i.test(before);
    // Read from the end: a text that says "recommends" thousands of times is gone over once.
    const end = before.trimEnd();
    const last = end.slice(-1);
    return !end || ".?!;:|·".includes(last) || (",(–—-".includes(last) && word.includes(":")) || (before.slice(end.length).includes("\n") && !/^[a-z]/.test(word));
  });
  if (rec) {
    const said = oneLine(after(rec)).replace(/^(?:is|would be) (?:to )?/i, "");
    return { question: short(oneLine(text.slice(0, rec.index)) || oneLine(text)), recommendation: said.replace(/\.$/, ""), follow: followable(said, false, all), stated };
  }
  const sentence = text.split(/(?<=[.?!])\s+|\n(?![a-z])/).find((s) => /\brecommend/i.test(s) && (!/\?\W*$/.test(s) || /\(recommended\)/i.test(s)));
  return sentence ? { question: short((text.endsWith(sentence) && oneLine(text.slice(0, -sentence.length))) || oneLine(text)), recommendation: oneLine(sentence), quoted: true, follow: followable(oneLine(sentence), true, all), stated } : { question: short(whole), recommendation: null, follow: false, stated };
}

/** A question as the file has it, before it has a name. */
interface Item extends Said {
  /** Its number in the file, or null. */
  mark: string | null;
  title: string;
  /** The heading it stands under, which tells questions with the same number apart. */
  under?: string;
}

function item(mark: string | null, heading: string, body: string[], under?: string): Item {
  // The bold words it opens with, or its first sentence.
  const lead = heading.split(/\*\*|__/).find((x) => x.trim()) ?? "";
  return { mark: mark && numberName(mark), title: plain(/^.*?[.?!](?=\s|$)/.exec(lead)?.[0] ?? lead), under, ...recommendationIn([heading, ...body].join("\n").split("\n")) };
}

/**
 * Every item with the name a ruling on it starts with: its number in the file, or the next number nothing else has. When
 * the file uses a number twice, gw numbers them all, so no question hides behind another. `Q3` and `U1` name
 * something else in the play, so their first use stays.
 */
function named(items: Item[]): Decision[] {
  const own = items.map((x) => x.mark).filter((m) => m && !isId(m));
  const repeated = new Set(own).size < own.length;
  const kept = items.map(({ mark }, i) => (isId(mark) ? (items.findIndex((x) => x.mark === mark) === i ? mark : null) : repeated ? null : mark));
  let next = 0;
  return items.map(({ mark: _, under, ...rest }, i) => {
    let name = kept[i];
    if (!name) do name = String(++next); while (kept.includes(name));
    return { ...rest, name, question: repeated && under ? short(`${under}: ${rest.question}`) : rest.question, ...(kept[i] ? {} : { numberedBy: repeated ? "repeated" as const : "none" as const }) };
  });
}

function tableRows(lines: string[]): Item[] {
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(plain);
  const rec = cells(lines.find((l) => /^\s*\|/.test(l) && /recommend/i.test(l)) ?? "").findIndex((c) => /recommend/i.test(c));
  return lines.flatMap((line) => {
    const name = LABELLED.exec(line)?.[3];
    if (!name) return [];
    const row = cells(line);
    const said = row[rec] || null;
    const quoted = /\brecommend/i.test(said ?? "");
    const own = rec > 0 ? { question: short(row.filter((c, i) => i && i !== rec && c).join(" · ")), recommendation: said, quoted, follow: Boolean(said) && followable(said!, quoted), stated: Boolean(said) } : recommendationIn([row.slice(1).join(" · ")]);
    return [{ mark: numberName(name), title: row[1] ?? "", ...own, stated: own.stated || RECOMMENDS.test(row.join(" ")) }];
  });
}

/** The questions in needs-ruling.md, by their number (or `Q3`, when that is how the planner listed them). Never empty for a file that says anything. */
export function askedIn(text: string): Decision[] {
  return named(itemsIn(breaks(text)));
}

function itemsIn(text: string): Item[] {
  const lines = text.split("\n");
  const marks = lines.map((line) => LABELLED.exec(line));
  const kind = (i: number) => (marks[i] ? (marks[i]![2]?.trim()[0] ?? "1") : "");
  const has = (k: string) => marks.some((_, i) => kind(i) === k);
  const isBullet = (i: number) => /^\s*[-*+]\s+\S/.test(lines[i]!) && !/^\s*[-*+]\s+(?:\*\*|__)?(?:I |my |we )?recommend/i.test(lines[i]!);
  const indent = (i: number) => /^\s*/.exec(lines[i]!)![0].length;
  const all = lines.map((_, i) => i);
  const outermost = (at: number[]) => at.filter((i) => indent(i) <= Math.min(...at.map(indent)));

  let starts: number[];
  if (has("#")) starts = all.filter((i) => kind(i) === "#");
  // A question that has its own id is asked too, whatever list it stands in.
  else if (has("1")) starts = outermost(all.filter((i) => kind(i) === "1" || (/^[-*+]$/.test(kind(i)) && /^Q/i.test(marks[i]![3]!))));
  else if (has("|")) return tableRows(lines);
  else {
    const sections = all.filter((i) => /^#{2,6}\s+\S/.test(lines[i]!));
    const asks = sections.filter((i, n) => /\?|recommend/i.test(lines.slice(i, sections[n + 1]).join("\n")));
    starts = asks.length ? asks : outermost(all.filter(isBullet));
  }
  if (!starts.length) return [item("1", lines.filter((l) => !/^#/.test(l)).join("\n").trim() || text, [])];
  const bodies = starts.map((at, n) => {
    const mark = marks[at];
    const body = lines.slice(at + 1, starts[n + 1]);
    // A list item ends at any heading; a heading's question at the next one of its level.
    const level = /^#*/.exec(lines[at]!)![0].length || 6;
    const end = body.findIndex((l) => new RegExp(`^#{1,${level}}\\s`).test(l));
    const above = lines.slice(0, at).filter((l) => /^#{2,6}\s/.test(l) && !LABELLED.test(l)).at(-1);
    return { mark: mark?.[3] ?? null, under: above && plain(above.replace(/^#+/, "")).replace(/:$/, ""), heading: mark ? mark[4]! : lines[at]!.replace(/^\s*(?:#{1,6}|[-*+])\s+/, ""), body: end < 0 ? body : body.slice(0, end) };
  });
  const found = bodies.map((x) => item(x.mark, x.heading, x.body, x.under));
  // "Recommended: owner; no." once, under the last question, is for all of them, unless a repeated number leaves that in doubt.
  const own = found.flatMap((x) => x.mark ?? []);
  const repeats = new Set(own).size < own.length;
  const last = found.at(-1)!;
  const said = bodies.map((x) => recommended(plain([x.heading, ...x.body].join("\n")))?.said.replace(/\.$/, ""));
  const under = bodies.at(-1)!.body.findIndex((l, i, b) => /^\S/.test(l) && i > 0 && !b[i - 1]!.trim() && RECOMMENDS.test(l));
  if (found.length > 1 && !repeats && under >= 0 && last.recommendation && said.pop() && !said.some(Boolean)) return found.map((d) => ({ ...d, recommendation: last.recommendation, quoted: last.quoted, follow: last.follow }));
  return found;
}

/** A section about decisions that puts none to anyone: no question mark, no recommendation, nothing left to a person. */
const settledText = (heading: string, body: string): boolean =>
  !/\bopen\b/i.test(heading) && !/[?\uff1f]/.test(body) && !RECOMMENDS.test(body) && !/\b(?:tbd|tbc|undecided|unresolved|you|your)\b|\b(?:needs?|awaits?|asks? for|requires?)\b.*\b(?:ruling|decision)\b/i.test(body);

/**
 * The decisions a function's or routine's spec.md leaves to Gate A: everything under a heading that says so, a numbered
 * item elsewhere that comes with a recommendation (specs written before the heading existed), and each Decompose unknown
 * whose assumption asks for a ruling. Acceptance criteria are numbered too, and never one. `besideData`: the spec's
 * decisions are data, so text under "## Design decisions" that asks and recommends nothing is what was settled.
 */
export function openInSpec(spec: string, besideData = false): Decision[] {
  const found: Item[] = [];
  const sections = breaks(spec).split(/^(?=#{2,6}\s)/m).map((s) => ({ heading: /^#{2,6}\s+(.*)/.exec(s)?.[1] ?? "", body: s.replace(/^#{2,6}\s.*\n?/, "").trim() }));
  const states = (h: string) => /\bopen\b|\bdecisions?\b|\brulings?\b/i.test(h);
  for (const { heading, body } of sections) if (states(heading) && body && !/^\W*(?:none|no|nothing|n\/a)\b/i.test(body) && !(besideData && settledText(heading, body))) found.push(...itemsIn(body));
  for (const { heading, body } of sections) if (!states(heading) && !/acceptance|standards|assumptions/i.test(heading) && /^\s*(?:[-*+]\s+)?(?:\*\*)?\d+(?:\*\*)?[.):]/m.test(body)) found.push(...itemsIn(body).filter((d, _, all) => (isId(d.mark) ? all.find((x) => x.mark === d.mark)! : d).stated));
  for (const line of breaks(spec).split("\n")) {
    const u = /^(?:[-*+]\s+)?(?:\*\*)?(U\d+)(?:\*\*)?\s*[:.–—-]\s*(.*)$/.exec(line.trim());
    const settledBy = u && /\b(?:decision|question)\s+#?(\d+)\b/i.exec(u[2]!)?.[1];
    if (u && /\b(?:needs?|awaits?|asks? for|requires?|your)\b.*\b(?:ruling|decision)\b/i.test(u[2]!) && !/\bno (?:ruling|decision)\b/i.test(u[2]!) && !found.some((d) => d.mark && (d.mark === numberName(u[1]!) || d.mark === numberName(settledBy ?? "")))) found.push(item(u[1]!, u[2]!, []));
  }
  return named(found);
}
