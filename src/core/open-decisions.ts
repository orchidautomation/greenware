import { oneLine, unsettled } from "./reasons.ts";

/**
 * The decisions a plan or spec leaves to the person at Gate A, read out of the agent's prose by code, so an approval can
 * be checked against each one (ORCHID-756). When the text is unclear this errs towards one decision too many: the person
 * sees it listed and answers it, where a missed one would go to Build with nobody having decided it.
 */

export interface Decision extends Recommendation {
  /** What a ruling on it starts with: `1`, `Q3`, `D1`, `1.2`, `A`, `consent.eu`, an audience cut's name. */
  name: string;
  /** On one line, without its recommendation. */
  question: string;
  /** Its heading or first sentence: a blocked requirement named there is what the question is about. */
  title: string;
  /** Where gw numbered it itself: `none`, the file gave it no number; `repeated`, the file uses a number more than once. */
  numberedBy?: "none" | "repeated";
}

export interface Recommendation {
  /** Null when none is given. The planner's own sentence (`quoted`) when it can't be put as "recommended: …". */
  recommendation: string | null;
  quoted?: boolean;
  /** False for one that says no, waits or sets a condition: "as recommended" can't settle it. */
  follow: boolean;
  /** It is stated as one ("Recommendation: …", "I recommend …"), not the word in passing. */
  stated: boolean;
}

/** A question's number as both sides write it: `01`, `(1)` and `1` are the same, and so are `d-01` and `D1`. */
export const numberName = (label: string): string => label.toUpperCase().replace(/-/g, "").replace(/\d+/g, (n) => String(Number(n)));
/** Whether a decision goes by a number or letter, not by a key or an audience cut's name. */
export const isNumberName = (name: string): boolean => /^(?:[A-Z]{0,3}\d+(?:\.\d+)*[A-Z]?|[IVX]{1,4}|[A-Z])$/.test(name);

/** Heads the planner's questions in a gate's feedback file, under the person's rulings. */
export const QUESTIONS_HEADING = "## Which question each number is";
/** A feedback file without the planner's questions, for a check on what the person themselves named. */
export const personsWords = (feedback: string): string => {
  const at = feedback.lastIndexOf(`\n${QUESTIONS_HEADING}\n`);
  return at < 0 ? feedback : feedback.slice(0, at);
};

// ---------------------------------------------------------------------------------------------------------
// Numbers

const EM = String.raw`(?:\*{1,3}|_{1,3})?`;
const WORD = String.raw`(?:open\s+)?(?:decision|question|ruling)\s+`;
const NUM = String.raw`(?:[A-Z]{1,3}-?\d{1,3}|\d{1,3}(?:\.\d{1,2})*[a-z]?)`;
const LETTER = "(?:[A-Z]|[ivx]{2,4})";
const label = (source: string) => new RegExp(`^${EM}${source}`, "i");
/** `1.`, `**2)**`, `Decision 3:`, `Q4 —`, `1.1.`, `| 5 |`; `(1)`, `[1]`; `Question 1 (cap)`, `Question 1`; `#1`. */
const SURE = [
  label(String.raw`(?:${WORD})?#?(${NUM})${EM}\s*(?:[.):]${EM}(?=\s|\*|_|$)|\s[–—-]\s|\|)${EM}\s*(.*)$`),
  label(String.raw`\(\s*(?:${WORD})?#?(${NUM}|${LETTER})\s*\)${EM}\s*[:.–—-]?${EM}\s*(.*)$`),
  label(String.raw`\[\s*(${NUM})\s*\](?!\()${EM}\s*[:.–—-]?${EM}\s*(.*)$`),
  label(String.raw`${WORD}#?(${NUM}|${LETTER})\b${EM}\s*(?:[:.)–—-]${EM}\s*)?((?:\(.*|(?<=[:.)–—-]\s*${EM}\s*).*)?)$`),
  label(String.raw`#(${NUM})\b[.):]?${EM}\s+(.*)$`),
];
/** Numbers only beside others like them: `1.1 Cap`, `1)Cap`, `## 1 Cap`; and letters, `a)`, `B.`, `ii.`, from A or I on. */
const LIKELY = [label(String.raw`(\d{1,2}(?:\.\d{1,2})+)${EM}\s+(.*)$`), /^(\d{1,3})[.)](?=[A-Z*_"“])(.*)$/, /^(\d{1,3})\s+(\S.*)$/];
const LETTERED = label(String.raw`(${LETTER})${EM}(?:[.):]${EM}(?=\s|\*|_|$)|\s[–—]\s|\s*\|)${EM}\s*(.*)$`);

interface Mark {
  indent: number;
  /** What stands in front: a heading, a bullet, a table cell, or nothing (`1`). */
  kind: "#" | "-" | "|" | "1";
  name: string;
  rest: string;
  /** Which of LIKELY, or `letter`; undefined when it is SURE. */
  like?: number | "letter";
}

function markOf(line: string): Mark | null {
  const [, space, front, said] = /^(\s*(?:>\s*)*)(#{1,6}\s+|[-*+]\s+|\|\s*)?(.*)$/.exec(line)!;
  const text = said!.replace(/^\[[ x]?\]\s+/i, "").replace(/^(\d)\uFE0F?\u20E3\s*/, "$1. ").replace(/^(\**\w+)\\([.)])/, "$1$2");
  const kind = front ? (/[*+-]/.test(front[0]!) ? "-" : (front[0] as "#" | "|")) : "1";
  const mark = (m: RegExpExecArray | null, like?: Mark["like"]): Mark | null =>
    // `v2:` is a word; `q3:` is the question it names.
    m && !/^(?![qu]\d)[a-z]+-?\d/.test(m[1]!) ? { indent: space!.length, kind, name: numberName(m[1]!), rest: m[2]!, like: like ?? (/^\D+$/.test(m[1]!) ? "letter" : undefined) } : null;
  for (const r of SURE) {
    const m = mark(r.exec(text));
    if (m) return m;
  }
  for (const [i, r] of LIKELY.entries()) if (i < 2 || kind === "#") {
    const m = mark(r.exec(text), i);
    if (m) return m;
  }
  return mark(LETTERED.exec(text), "letter");
}

function marksIn(lines: string[]): (Mark | null)[] {
  const all = lines.map(markOf);
  const like = (m: Mark) => all.filter((x) => x && x.kind === m.kind && x.like === m.like);
  return all.map((m) => {
    if (!m || m.like === undefined) return m;
    if (m.like !== "letter") return like(m).length > 1 ? m : null;
    // Letters beside numbers are a question's options.
    const names = new Set(like(m).map((x) => x!.name));
    const runs = (names.has("A") && names.has("B")) || (names.has("I") && names.has("II"));
    return runs && !all.some((x) => x && x.kind === m.kind && x.like !== "letter") ? m : null;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Recommendations

const RECOMMEND = String.raw`(?:recommend(?:ed|ation|s)?|suggest(?:ed|ion)?)`;
/** `Recommended: …`, `**My recommendation** — …`, `Recommended answer: …`. */
const LABELLED = new RegExp(String.raw`\b(?:(?:I|we|my|our|the|strong|strongly)\s+)*${RECOMMEND}(?:\s+(?:answer|ruling|option|choice|default|value))?\s*(?:\([^)\n]{0,40}\))?\s*(?::|=|–|—|\s-\s)\s*`, "gi");
/** `I recommend …`, `we'd suggest …`. A negation in front isn't one of the words between, so "I don't recommend" never matches. */
const SAYS = /\b(?:I|we)(?:['’]d| would| do| strongly| still| also| both| therefore)*\s+(?:recommend|suggest)\b\s*/gi;
/** `Recommend weekly.`, `Recommended 25.` */
const OPENS = /\b(?:recommend(?:ed)?|suggest)\s+(?!by\b|for\b|as\b|because\b|since\b)/gi;
/** `My recommendation is …`, `The recommended answer is …`. */
const IS = /\b(?:my|our|the)\s+(?:(?:recommendation|suggestion)|recommended (?:answer|ruling|option|choice|default))\s+(?:is|would be)\s+(?:to\s+)?/gi;
const NO_RECOMMENDATION = /\bno (?:\w+ )?(?:recommendation|suggestion)\b/i;
const NEGATED = /\b(?:not|never|nothing|cannot|neither|nor|hardly|against)\b|n['’]t\b/i;

/** Says not to go on with the play itself, or to wait: "don't approve", "hold off until …", "yes, once legal signs". */
const NOT_NOW = [
  /\b(?:do not|don\W?t|never|should not|shouldn\W?t|cannot|can\W?t|against|not to) (?:\w+ )?(?:approv(?:e|ing)|build(?:ing)?|publish(?:ing)?|proceed(?:ing)?|go(?:ing)? (?:ahead|live)|ship(?:ping)?|launch(?:ing)?|run(?:ning)? (?:this|it|the play))\b/i,
  /^not (?:approving|building|publishing|proceeding|going ahead|shipping|launching)\b/i,
  /\b(?:not|never|cannot) (?:\w+ )?recommend|n['’]t (?:\w+ )?recommend/i,
  // "Reject them", said of rows, is an answer; "reject", "reject it" and "reject this plan" are about the approval.
  /^reject(?:ed|ing)?\s*(?:$|[.,;:!–—-]|(?:and|it|now|for now|at gate)\b|(?:this|the)\s+(?:whole\s+)?(?:play|plan|version|approval|gate|spec|design|workflow|function|routine)\b)/i,
  /^(?:replan\b|send (?:it|this|the (?:play|plan|spec)) back\b)/i,
  /\bhold(?:ing)? off\b|^(?:hold|wait|pause|postpone|defer)\b(?! \d)|\b(?:not yet|not until|not before|unless|contingent on|subject to|depends on|provided that|assuming)\b/i,
  /\bpending (?:the |a |your |their |our )?(?:legal|client|customer|approval|review|sign|confirmation|decision|answer)/i,
  /\b(?:if|once|until|till|provided|as long as)\b[^.;]*\b(?:agree|confirm|approve|sign|ok|okay|allow|decide|clear|accept)(?:s|d|ed|es)?\b/i,
  /\b(?:after|when)\s+(?:the |our |your |their )?(?:client|customer|legal|security|finance|team|owner|you|they|we)\b[^.;]*\b(?:agree|confirm|approve|sign|say|okay|allow|decide|clear|accept|answer)(?:s|d|ed|es)?\b/i,
];

/** Whether "as recommended" can settle a decision with this recommendation. */
export function followable(text: string, quoted = false): boolean {
  if (quoted && NEGATED.test(text)) return false;
  const first = /^.*?[.?!](?=\s|$)/.exec(text)?.[0] ?? text;
  return !NOT_NOW.some((r) => r.test(text)) && (quoted || !["open", "stop"].includes(unsettled(first) ?? ""));
}

const plain = (text: string) => oneLine(text.replace(/\*\*|__|`/g, "").replace(/^\s*[-*+]\s+/gm, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
const short = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const NONE: Recommendation = { recommendation: null, follow: false, stated: false };

/** Whether a clause starts at the end of `before`, so what follows isn't the tail of another sentence ("25 is recommended: …"). `\n` is a line of the file. */
const startsClause = (before: string, next: string, ends: RegExp) => !before.trim() || ends.test(before) || (/\n\s*$/.test(before) && !/^[a-z]/.test(next));

/** What the text recommends, and the text without it. Only a sentence that states a recommendation is taken apart; any other is quoted whole. */
function recommendationIn(lines: string[]): Recommendation & { question: string } {
  const text = lines.map(plain).filter(Boolean).join("\n");
  const none = { ...NONE, question: oneLine(text) };
  if (NO_RECOMMENDATION.test(text)) return { ...none, question: oneLine(text.replace(/\bno (?:recommendation|suggestion)\b\W*/i, "")) };
  const forms: [RegExp, (before: string, next: string) => boolean][] = [
    [LABELLED, (b, n) => startsClause(b, n, /[.?!;:,·(|–—-]\s*$/)],
    [SAYS, (b) => !/(?:\b(?:not|never|nothing|cannot)\b|n['’]t\b)(?:\s+\w+){0,3}\s*$/i.test(b) && !/(?:^|[.?!\n]\s*)(?:only )?(?:if|unless|once|until|when|assuming|provided)\b[^.?!\n]*$/i.test(b)],
    [OPENS, (b, n) => startsClause(b, n, /[.?!;:]\s*$/)],
    [IS, (b, n) => startsClause(b, n, /[.?!;:,(–—-]\s*$/)],
  ];
  const stated = forms.flatMap(([form, ok]) => [...text.matchAll(form)].filter((m) => ok(text.slice(0, m.index), m[0]))).sort((a, b) => a.index - b.index || b[0].length - a[0].length);
  for (const m of stated) {
    let before = text.slice(0, m.index).trim();
    let said = text.slice(m.index + m[0].length).trim();
    if (before.endsWith("(") && said.includes(")")) [before, said] = [`${before.slice(0, -1).trim()} ${said.slice(said.indexOf(")") + 1).trim()}`.trim(), said.slice(0, said.indexOf(")"))];
    if (!said) continue;
    if (/^(?:none|n\/a)\b/i.test(said)) return none;
    const whole = oneLine(said);
    return { question: oneLine(before) || none.question, recommendation: short(whole.replace(/\.$/, "")), follow: followable(whole), stated: !/^suggest/i.test(m[0]) };
  }
  // "I don't recommend raising it", "25 (recommended) or 50?": in the planner's words, never turned into a recommendation.
  const sentence = text.split(/(?<=[.?!])\s+|\n(?![a-z])/).find((s) => /\brecommend/i.test(s) && (!/\?\W*$/.test(s) || /\(recommended\)/i.test(s)));
  if (!sentence) return none;
  return { question: oneLine(text.replace(sentence, " ")) || none.question, recommendation: short(oneLine(sentence)), quoted: true, follow: followable(oneLine(sentence), true), stated: false };
}

// ---------------------------------------------------------------------------------------------------------
// Questions

interface Item extends Recommendation {
  /** Its number in the file, or null. */
  mark: string | null;
  question: string;
  title: string;
  /** The heading it stands under, which tells questions with the same number apart. */
  under: string;
}

function item(mark: string | null, heading: string, body: string[], under = ""): Item {
  // The bold words it opens with, or its first sentence.
  const lead = heading.split(/\*\*|__/).find((x) => x.trim()) ?? "";
  const { question, ...rec } = recommendationIn([heading, ...body].join("\n").split("\n"));
  return { mark, question, title: plain(/^.*?[.?!](?=\s|$)/.exec(lead)?.[0] ?? lead), under, ...rec };
}

/**
 * Every item with the name a ruling on it starts with: its number in the file, or the next number nothing else has. When
 * the file uses a number twice, gw numbers them all, so no question hides behind another. `Q3` names the person's own
 * question, so it stays.
 */
function named(items: Item[]): Decision[] {
  const seen = new Set<string>();
  const marks = items.map((i) => (i.mark && /^Q\d/.test(i.mark) && seen.has(i.mark) ? null : (i.mark && seen.add(i.mark), i.mark)));
  const own = marks.filter((m) => m && !/^Q\d/.test(m));
  const repeated = new Set(own).size < own.length;
  const kept = marks.map((m) => (repeated && m && !/^Q\d/.test(m) ? null : m));
  let next = 0;
  return items.map(({ mark: _, under, question, ...rest }, i) => {
    let name = kept[i];
    if (!name) do name = String(++next); while (kept.includes(name));
    return { ...rest, name, question: short(repeated && under && !question.startsWith(under) ? `${under}: ${question}` : question), ...(kept[i] ? {} : { numberedBy: repeated ? "repeated" as const : "none" as const }) };
  });
}

const asks = (text: string) => /\?(?=[\s"”')*_]|$)/.test(text);
const headingText = (line: string) => plain(line.replace(/^\s*#{1,6}\s+/, "")).replace(/:$/, "");

function tableItems(lines: string[], marks: (Mark | null)[]): Item[] {
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(plain);
  const header = cells(lines.find((l) => /^\s*\|/.test(l) && /recommend/i.test(l)) ?? "").findIndex((c) => /recommend/i.test(c));
  const numbered = marks.some((m) => m?.kind === "|");
  const rule = lines.findIndex((l) => /^\s*\|?\s*:?-{2,}/.test(l) && l.includes("|"));
  return lines.flatMap((line, i) => {
    const mark = marks[i]?.kind === "|" ? marks[i]!.name : null;
    if (numbered ? !mark : i <= rule || !/^\s*\|/.test(line)) return [];
    const row = cells(line).slice(mark ? 1 : 0);
    const at = header < 0 ? -1 : header - (mark ? 1 : 0);
    if (at < 0) return [{ ...item(mark, row.join(" · "), []), title: row[0] ?? "" }];
    const said = row[at] ?? "";
    const rec = !said || /^(?:none|n\/a|-|–|—)$/i.test(said) ? NONE : { recommendation: short(said.replace(/\.$/, "")), quoted: /\brecommend/i.test(said), follow: followable(said), stated: true };
    return [{ mark, question: row.filter((c, n) => n !== at && c).join(" · "), title: row[0] ?? "", under: "", ...rec }];
  });
}

/** The questions a text lists. Never empty for one that says anything. */
function itemsIn(text: string, under = ""): Item[] {
  const lines = text.split(/\r?\n/);
  const marks = marksIn(lines);
  const all = lines.map((_, i) => i);
  const has = (kind: Mark["kind"]) => marks.some((m) => m?.kind === kind);
  const isHeading = (i: number) => /^#{1,6}\s+\S/.test(lines[i]!);
  const isBullet = (i: number) => /^\s*[-*+]\s+\S/.test(lines[i]!) && !/^\s*[-*+]\s+(?:\*\*|__)?(?:I |my |we )?recommend/i.test(lines[i]!);
  const indent = (i: number) => /^\s*/.exec(lines[i]!)![0].length;
  const outermost = (at: number[]) => at.filter((i) => indent(i) <= Math.min(...at.map(indent)));

  let starts: number[];
  if (has("#")) starts = all.filter((i) => marks[i]?.kind === "#");
  // A question that has its own id is asked too, whatever list it stands in.
  else if (has("1")) starts = outermost(all.filter((i) => marks[i]?.kind === "1" || (marks[i]?.kind === "-" && /^Q\d/.test(marks[i]!.name))));
  else if (has("|") || lines.some((l) => /^\s*\|[\s:|-]*-{2,}[\s:|-]*$/.test(l))) {
    const rows = tableItems(lines, marks);
    if (rows.length) return rows;
    starts = [];
  } else {
    const sections = all.filter((i) => /^#{2,6}\s+\S/.test(lines[i]!));
    const asking = sections.filter((i, n) => /\?|recommend/i.test(lines.slice(i, sections[n + 1]).join("\n")));
    starts = asking.length ? asking : outermost(all.filter(isBullet));
  }
  // "1. Targeting" over "1.1 Which countries?" is a heading, not a question.
  starts = starts.filter((at, n) => {
    const child = marks[starts[n + 1] ?? -1]?.name;
    return !(marks[at] && child?.startsWith(`${marks[at]!.name}.`) && !/\?|recommend/i.test(lines.slice(at, starts[n + 1]).join("\n")));
  });
  if (!starts.length) return [item("1", lines.filter((l) => !/^#{1,6}\s/.test(l)).join("\n").trim() || text, [], under)];

  const above = (at: number) => all.filter((i) => i < at && isHeading(i) && !marks[i] && !/^#\s/.test(lines[i]!)).at(-1);
  const taken = new Set<number>(all.filter((i) => i < starts[0]!));
  const found = starts.flatMap((at, n) => {
    const mark = marks[at];
    let body = lines.slice(at + 1, starts[n + 1]);
    // A list item ends at any heading; a heading's question at the next one of its level.
    const level = /^#*/.exec(lines[at]!)![0].length || 6;
    const end = body.findIndex((l) => new RegExp(`^#{1,${level}}\\s`).test(l));
    if (end >= 0) body = body.slice(0, end);
    for (let i = at; i <= at + body.length; i++) taken.add(i);
    const heading = mark ? mark.rest : lines[at]!.replace(/^\s*(?:#{1,6}|[-*+])\s+/, "");
    const from = above(at);
    const where = from === undefined ? under : headingText(lines[from]!);
    // A title over questions of their own: those are asked, each on its own.
    const inside = marksIn(body);
    const first = body.findIndex((l, i) => (inside[i] && inside[i]!.kind !== "|") || (!mark && /^\s*[-*+]\s/.test(l)));
    if (first >= 0 && !/\?|recommend/i.test([heading, ...body.slice(0, first)].join("\n"))) {
      const each = itemsIn(body.slice(first).join("\n"), plain(heading).replace(/[.:]$/, ""));
      if (each.length > 1 && each.every((x) => asks(x.question) || x.stated)) return each;
    }
    return [item(mark?.name ?? null, heading, body, where)];
  });
  // "Recommended: owner; no." once, under the last question, is for all of them.
  const last = found.at(-1)!;
  const tail = lines.slice(starts.at(-1)! + 1);
  const shared = tail.findIndex((l, i) => /^\S/.test(l) && i > 0 && !tail[i - 1]!.trim() && /\b(?:recommend|suggest)/i.test(l));
  if (found.length > 1 && shared >= 0 && last.recommendation && found.slice(0, -1).every((d) => !d.recommendation)) {
    const { recommendation, quoted, follow, stated } = last;
    for (const d of found) Object.assign(d, { recommendation, quoted, follow, stated });
  }
  // What the list doesn't cover still gets asked: a question listed before it, or a section after it.
  const early = all.filter((i) => i < starts[0]! && (marks[i]?.kind === "1" || isBullet(i)) && asks(lines[i]!)).map((i) => item(marks[i]?.name ?? null, marks[i]?.rest ?? lines[i]!, [], under));
  const late = all.filter((i) => isHeading(i) && !taken.has(i)).flatMap((i) => {
    const end = all.find((x) => x > i && (isHeading(x) || taken.has(x))) ?? lines.length;
    const said = lines.slice(i + 1, end);
    if (/\b(?:context|background|notes?|evidence|why|changed)\b/i.test(lines[i]!) || !(said.some((l) => /\?\W*$/.test(l)) || item(null, said.join("\n"), []).stated)) return [];
    return itemsIn(said.join("\n"), headingText(lines[i]!)).map((x) => (x.mark === "1" && !marksIn(said).some(Boolean) ? { ...x, mark: null } : x));
  });
  return [...early, ...found, ...late];
}

/** The questions in needs-ruling.md, by their number (or `Q3`, when that is how the planner listed them). Never empty for a file that says anything. */
export function askedIn(text: string): Decision[] {
  return named(itemsIn(text));
}

/** An item that says it was already settled. */
const SETTLED = /^(?:decided|settled|resolved|agreed|already (?:decided|settled|agreed))\b|\((?:decided|settled|resolved|agreed)\)|^~~/i;

/**
 * The decisions a function's or routine's spec.md leaves to Gate A: everything under a heading that says so, a numbered
 * item elsewhere that comes with a recommendation (specs written before the heading existed), and each Decompose unknown
 * whose assumption asks for a ruling. Acceptance criteria are numbered too, and never one.
 */
export function openInSpec(spec: string): Decision[] {
  const sections = spec.split(/^(?=#{2,6}\s)/m).map((s) => ({ heading: /^#{2,6}\s+(.*)/.exec(s)?.[1] ?? "", body: s.replace(/^#{2,6}\s.*\n?/, "").trim() }));
  const made = (h: string) => /\b(?:decided|made|settled|closed|resolved|taken|already)\b/i.test(h) && !/\bopen\b/i.test(h);
  const states = (h: string) => /\bopen\b|\bdecisions?\b|\brulings?\b/i.test(h);
  const none = (body: string) => /^\W*(?:(?:there(?:'s| is| are)?|we have) )?(?:none|no|nothing|n\/a)\b/i.test(body) && !asks(body) && !/\brecommend/i.test(body.replace(/^.*\n?/, ""));
  const items = [
    ...sections.filter((s) => states(s.heading) && !made(s.heading) && s.body && !none(s.body)).flatMap((s) => itemsIn(s.body)).filter((d) => !SETTLED.test(d.question)),
    ...sections.filter((s) => !states(s.heading) && !/acceptance|standards|assumptions/i.test(s.heading) && marksIn(s.body.split("\n")).some((m) => m && /^\d/.test(m.name) && m.kind !== "#")).flatMap((s) => itemsIn(s.body, plain(s.heading)).filter((d) => d.stated)),
  ];
  const found = named(items);
  for (const line of spec.split("\n")) {
    const u = /^(?:[-*+]\s+)?(?:\*\*)?(U\d+)(?:\*\*)?\s*[:.–—-]\s*(.*)$/.exec(line.trim());
    const settledBy = u && /\b(?:decision|question)\s+#?(\d+)\b/i.exec(u[2]!)?.[1];
    if (u && /\b(?:needs?|awaits?|asks? for|requires?|your)\b.*\b(?:ruling|decision)\b/i.test(u[2]!) && !/\bno (?:ruling|decision)\b/i.test(u[2]!) && !found.some((d) => d.name === settledBy || d.name === numberName(u[1]!))) found.push(...named([item(numberName(u[1]!), u[2]!, [])]));
  }
  return found;
}
