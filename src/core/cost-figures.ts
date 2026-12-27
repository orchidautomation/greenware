/**
 * What a client brief says a play costs, held against ops.md (ORCHID-784). An agent writes the briefs and they go to the
 * client, so a figure that isn't in the record, one that lost its "at least" and a cost that lost its "not known" go
 * back to the agent, like any other wrong file. ops.md's own lines, copied, always pass.
 *
 * Pure: two texts in, errors out. It reads amounts in credits, and in money under the cost heading. It doesn't judge
 * the rest of the prose. Where it can't tell what an amount is for, the amount only has to be one ops.md has.
 */
import { oneLine } from "./reasons.ts";

type Kind = "record" | "pass" | "month";
interface Known { low: number; high: number; atLeast: boolean; says: string }
/** `live`: null in an ops.md from before gw wrote what a play costs once live. A cost is null there when it isn't known. */
interface OpsCosts { tests: number[]; live: { [K in Kind]?: Known | null } | null; numbers: Set<number>; copied: string[] }

const N = String.raw`\d[\d,]*(?:\.\d+)?`;
const num = (s: string) => Number(s.replaceAll(",", ""));
const LEADS: [Kind, RegExp][] = [["record", /^One record:\s*/i], ["pass", /^One scheduled pass:\s*/i], ["month", /^A month, once it is on:\s*/i]];
/** The figure of a line, without what makes it so. */
const firstPart = (l: string) => l.split(/\. (?=[A-Z])/)[0]!;

/** The costs ops.md records. */
export function opsCosts(ops: string): OpsCosts {
  const lines = ops.split("\n");
  const at = lines.findIndex((l) => /^- What it costs once live:/.test(l));
  const end = lines.findIndex((l, i) => i > at && !/^\s+- /.test(l));
  const own = at < 0 ? [] : lines.slice(at + 1, end < 0 ? undefined : end).map((l) => l.replace(/^\s*- /, "").trim());
  const measured = lines.find((l) => /^- Measured credits per run:/.test(l)) ?? "";
  const tests = [.../^- Measured credits per run: (\S+) credits \((\S+) data \+ (\S+) action\)(?:.*?the costliest (\S+))?/.exec(measured) ?? []].slice(1).flatMap((x) => (x && /^\d/.test(x) ? [num(x)] : []));
  const live: OpsCosts["live"] = at < 0 ? null : {};
  if (live && own.some((l) => /^Not known/.test(l))) Object.assign(live, { record: null, month: null });
  for (const l of own) for (const [kind, lead] of LEADS) {
    if (!live || !lead.test(l)) continue;
    const m = new RegExp(`^(about|at least) (${N})(?: to (${N}))? credits`, "i").exec(l.replace(lead, ""));
    live[kind] = m ? { low: num(m[2]!), high: num(m[3] ?? m[2]!), atLeast: /least/i.test(m[1]!), says: firstPart(l) } : null;
  }
  const cost = [measured, ...own, ...(at < 0 ? lines.filter((l) => /\bcredits?\b/i.test(l)) : [])];
  return { tests, live, numbers: new Set(cost.flatMap((l) => [...l.matchAll(new RegExp(`(?<![\\w.,-])${N}`, "g"))].map((m) => num(m[0])))), copied: own.flatMap((l) => l.split(/\. (?=[A-Z])/)).map(plain).filter((l) => /\d/.test(l)) };
}

/** A brief's words without its marks. */
const plain = (s: string) => oneLine(s.replace(/[*`]|(?<![\w])_|_(?![\w])/g, "").replace(/\u00a0/g, " ").replace(/\\(?=[$~])/g, "")).trim().replace(/[.\s]+$/, "");

/** One thing said: a sentence, a list item, or a cell of a table with the names of its row and column. `cost`: it stands under the cost heading. */
interface Said { text: string; cost: boolean }
function saidIn(brief: string): Said[] {
  const out: Said[] = [];
  let cost = false;
  let paragraph: string[] = [];
  let head: string[] | null = null;
  const flush = () => {
    if (paragraph.length) for (const s of plain(paragraph.join(" ")).split(/(?<=[.!?;])\s+(?=\S)/)) if (s.trim()) out.push({ text: s, cost });
    paragraph = [];
  };
  // The flow picture draws steps, and has no prices to hold against anything unless it says credits: it is read like the rest.
  for (const l of brief.replace(/<!--[\s\S]*?-->/g, "").split("\n")) {
    if (/^\s*\|.*\|\s*$/.test(l)) {
      flush();
      const cells = l.trim().slice(1, -1).split("|").map(plain);
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      if (!head) { head = cells; if (!cells.some((c) => /\d/.test(c))) continue; }
      cells.forEach((c, i) => { if (/\d/.test(c)) out.push({ text: [i && !/\d/.test(cells[0]!) ? cells[0]! : "", head![i] === c ? "" : head![i] ?? "", c].filter(Boolean).join(": "), cost }); });
      continue;
    }
    head = null;
    if (/^#{1,6}\s/.test(l)) {
      flush();
      if (/^#{1,2}\s/.test(l)) cost = /^##\s+Cost\b/i.test(l);
      continue;
    }
    if (!l.trim() || /^\s*```/.test(l)) { flush(); continue; }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) flush();
    paragraph.push(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/^\s*>\s?/, "").trim());
  }
  flush();
  return out;
}

const TO = String.raw`(?:\s*(?:-|–|—|to)\s*~?|\s+and\s+)`;
/** What a figure is for, by the word it is counted in. A week or a day is a pass: ops.md prices no other. */
const KINDS: [Kind | "none", RegExp][] = [
  ["month", /^(?:month|months|monthly|mo)$/i], ["pass", /^(?:pass|passes|batch|batches|week|weeks|weekly|day|days|daily|night|nightly|schedule|scheduled)$/i],
  ["none", /^(?:year|years|yearly|annual|annually|quarter|quarters|quarterly)$/i],
  ["record", /^(?:record|run|row|deal|lead|account|company|contact|person|signup|sign-up|request|form|seed|customer|item|opportunity|visitor|reply|event|prospect)s?$/i],
];
const kindOf = (w: string): Kind | "none" | null => KINDS.find(([, re]) => re.test(w))?.[0] ?? null;

interface Amount { values: number[]; text: string; before: string; after: string; plus: boolean }
/** The amounts of credits in one thing said, each with the words around it that no other amount stands between. */
function amountsIn(text: string): Amount[] {
  const amount = `(${N})(k?)(\\+?)(?:${TO}(${N})(k?)(\\+?))?`;
  const found = new Map<number, { end: number; m: RegExpMatchArray }>();
  const add = (re: string, only = true) => { if (only) for (const m of text.matchAll(new RegExp(re, "gi"))) { const at = m.index + m[0].indexOf(m[1]!); if (![...found].some(([from, x]) => at < x.end && at >= from)) found.set(at, { end: m.index + m[0].length, m }); } };
  const START = String.raw`(?<![\w.,$€£])`;
  add(`${START}${amount}[\\s-]*(?:(?:clay|data|action|metered)\\s+)*(?:credits?|cr)\\b`);
  // "Credits a month: 2,433", also as a table has it, and "14 credits a record, 2,433 a month".
  add(String.raw`\bcredits?\b[^.;:|\d]{0,60}[:=|]\s*(?:about|around|at least|up to|roughly|~|≈|\s)*${amount}(?![\w%]|\s*(?:%|[a-z]))`);
  add(`${START}${amount}\\s*(?:a|an|per|each|every|/)\\s*(?:run|record|month|pass|week|day|year)\\b`, /\bcredits?\b/i.test(text));
  const all = [...found].sort(([a], [b]) => a - b);
  return all.map(([at, { end, m }], i) => ({
    values: [[m[1], m[2]], [m[4], m[5]]].flatMap(([n, k]) => (n ? [num(n) * (k ? 1000 : 1)] : [])),
    text: text.slice(at, end), before: text.slice(i ? all[i - 1]![1].end : 0, at), after: text.slice(end, all[i + 1]?.[0]), plus: !!(m[3] || m[6]),
  }));
}

/** What the amount is said to be for. Null where the words don't tell. */
function forWhat(a: Amount, text: string): Kind | "none" | null {
  const own = /(?:\ba|\bper|\/)\s*(month|run|record|pass|week|day|year)$/i.exec(a.text);
  if (own) return kindOf(own[1]!);
  const next = /^[\s,]*(?:or so\s+)?(?:(?:a|an|per|each|every|for (?:a|an|one|each|every|the))\s+|\/\s*)(?:(?:scheduled|whole|full|calendar|single|input|closed-won|new)\s+)*([a-z-]+)/i.exec(a.after) ?? /^\s*(monthly|weekly|daily|yearly|annually|quarterly)\b/i.exec(a.after);
  const said = next && kindOf(next[1]!);
  if (said) return said;
  // "2 credits per mailbox", "~1 credit/candidate": a thing nobody listed is still one thing.
  if (/^\s*(?:(?:per|each|every)\s+|\/\s*)(?!time\b)[a-z]/i.test(a.after)) return "record";
  // Else the last word before it that says so: "The weekly run costs 14 credits" speaks of a pass. One amount takes it from another ("14 credits a record, or for a month 2,433").
  const lead = a.before || text;
  const last = [...lead.matchAll(/[a-z-]+/gi)].map((m) => ({ kind: kindOf(m[0]), word: m[0], at: m.index })).filter((x) => x.kind).filter((x) => x.kind !== "record" || /(?:\ba|\ban|\bper|\bone|\beach|\bevery|\bthe)\s+(?:[a-z-]+\s+)?$/i.test(lead.slice(0, x.at)) || /^(?:record|run)s?$/i.test(x.word));
  const strong = last.filter((x) => x.kind !== "record").at(-1);
  // "A weekly run", "each run of the month": the longer time is what it is for.
  return (strong ?? last.at(-1))?.kind ?? null;
}

const LIMIT = String.raw`(?:budget|limit|cap|capped|allowance|ceiling|quota)`;
/** A limit a person set, not a cost: "capped at 500 credits", "a 2,000 credit budget". */
const isLimit = (a: Amount): boolean =>
  new RegExp(`\\b${LIMIT}\\b(?![^]*\\b(?:costs?|spends?|uses?|takes?|needs?)\\b)[^]{0,60}$`, "i").test(`${a.before}${/^[^\d]*/.exec(a.text)![0]}`) || new RegExp(`^\\s*(?:(?:a|per)\\s+(?:month|run)\\s+|monthly\\s+)?${LIMIT}\\b`, "i").test(a.after);
const AT_LEAST = /\b(?:at least|no less than|not less than|a minimum of|minimum|the least)\b[^]{0,40}$/i;
const OR_MORE = /^\s*(?:(?:a|per)\s+\w+\s*)?,?\s*(?:or more|and up|at (?:the )?least|at a minimum|minimum)\b/i;
const IN_TESTS = /\b(?:tests?|tested|testing|average|averaged|mean|measured|typical|typically)\b/i;
const UNKNOWN = /\b(?:not (?:yet )?(?:known|measured)|(?:isn['’]t|aren['’]t|wasn['’]t|weren['’]t) (?:yet )?(?:known|measured)|unknown|(?:can['’]t|cannot|couldn['’]t|can not) (?:yet )?(?:be )?(?:told|tell|known|say|said)|nobody knows|no (?:monthly )?figure)\b/i;
const NUMBER_WORDS = /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|dozens?)(?:\s+of)?\s+(?:(?:clay|data|action|metered)\s+)?credits?\b/i;
const MONEY = new RegExp(`(?:[$€£]\\s?${N}\\s?[km]?\\b|\\b${N}\\s?(?:usd|eur|gbp|dollars?|euros?|pounds?)\\b)`, "i");
const MANY = new RegExp(`^\\s*(?:per|for|every|each)\\s+(?:about\\s+)?(?:(?!1\\b)${N}|hundred|thousand|dozen|ten)\\b`, "i");
const PER: Record<Kind, string> = { record: "one record", pass: "one scheduled pass", month: "a month" };

/** Why one amount isn't what ops.md has, or null. */
function wrong(a: Amount, said: Said, ops: OpsCosts): string | null {
  const text = said.text;
  if (isLimit(a)) return null;
  const { live } = ops;
  const notThere = a.values.filter((v) => !ops.numbers.has(v));
  const kind = forWhat(a, text);
  if (!live) return notThere.length ? "ops.md has no such figure" : null;
  if (kind === "none") return "ops.md has no figure for a quarter or a year";
  if (kind && kind !== "record" && !live[kind]) return kind === "month" || live[kind] === null ? `ops.md says that what ${PER[kind]} costs isn't known` : "ops.md has no scheduled pass, so no cost for one";
  if (notThere.length) return "ops.md has no such figure";
  const tested = a.values.every((v) => ops.tests.includes(v)) && (IN_TESTS.test(text) || /\bcostliest\b/i.test(text) || /\b(?:data|action)\s+credits?$/i.test(a.text));
  const has = (k: Kind) => { const x = live[k]; return !!x && a.values.every((v) => v === x.low || v === x.high); };
  const of = kind ?? (["month", "pass", "record"] as const).find(has) ?? null;
  if (!of) return tested || a.values.every((v) => ops.tests.includes(v)) ? null : "ops.md doesn't give that as a cost";
  if (of === "record" && a.values.every((v) => ops.tests.includes(v) || has("record")) && MANY.test(a.after)) return "in ops.md that is the cost of one record";
  if (of === "record" && tested) return null;
  const x = live[of];
  if (!x) return `ops.md says that what ${PER[of]} costs isn't known`;
  if (!has(of)) return `ops.md doesn't give that for ${PER[of]}`;
  if (x.atLeast && !a.plus && !AT_LEAST.test(a.before) && !OR_MORE.test(a.after)) return `ops.md says "at least" there, because it can cost more`;
  if (!x.atLeast && x.low < x.high && a.values.every((v) => v === x.low)) return "ops.md has a higher figure beside that one";
  return null;
}

/** Everything a brief says of its cost that ops.md doesn't. */
export function costFigureErrors(file: string, brief: string, ops: string): string[] {
  const known = opsCosts(ops);
  const says = (kind: Kind | "none" | null) => { const x = kind && kind !== "none" ? known.live?.[kind] : null; return x ? ` It has "${x.says}".` : ""; };
  const errors: string[] = [];
  const all = saidIn(brief);
  for (const s of all) {
    // The engine's own words, copied whole, say what ops.md says.
    if (known.copied.some((l) => s.text.toLowerCase().includes(l.toLowerCase()) && amountsIn(s.text).length === amountsIn(l).length)) continue;
    const quote = `"${s.text.length > 160 ? `${s.text.slice(0, 160).trimEnd()}…` : s.text}"`;
    for (const a of amountsIn(s.text)) {
      const why = wrong(a, s, known);
      if (why) errors.push(`${file}: ${quote} says ${a.text.trim()}, and ${why}.${says(forWhat(a, s.text))} Give a cost as ops.md has it, with its "at least" or "not known", or leave it out`);
    }
    if (NUMBER_WORDS.test(s.text)) errors.push(`${file}: ${quote} gives credits in words. Write them in digits, as ops.md has them`);
    if (s.cost && MONEY.test(s.text) && !new RegExp(`\\b${LIMIT}\\b`, "i").test(s.text)) errors.push(`${file}: ${quote} gives a cost in money, and ops.md has it only in credits. Give it in credits, as ops.md has it`);
  }
  const cost = all.filter((s) => s.cost).map((s) => s.text);
  if (cost.length && known.live && !cost.some((l) => UNKNOWN.test(l))) {
    const lost = (["record", "pass", "month"] as const).filter((k) => known.live![k] === null);
    if (lost.length) errors.push(`${file}: "## Cost" doesn't say that what ${PER[lost.at(-1)!]} costs isn't known, and ops.md does. Say so, with the reason ops.md gives`);
  }
  return [...new Set(errors)];
}
