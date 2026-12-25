import { oneLine } from "./reasons.ts";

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
  /** Null when none is given. */
  recommendation: string | null;
  /** Its heading or first sentence: a blocked requirement named there is what the question is about. */
  title: string;
  /** The recommendation is stated as one ("Recommendation: …", "I recommend …"), not the word in passing. */
  stated: boolean;
}

/** `1.`, `**2)**`, `## Decision 3:`, `- Q4 —`, `| 5 |`: the mark in front, the number, what follows it. */
const LABELLED = /^(\s*)(#{1,6}\s+|[-*+]\s+|\|\s*)?(?:\*\*|__)?(?:(?:decision|question|ruling)\s+)?#?([QU]?\d{1,3})(?:\*\*|__)?\s*(?:[.):](?=\s|\*|_|$)|\s[–—-]\s|\|)(?:\*\*|__)?\s*(.*)$/i;
const RECOMMENDS = /\b(?:(?:I|we|my|our|the)\s+)?(?:recommend(?:ed|ation|s)?|suggest(?:ed|ion)?)\b[\s:*_–—-]*/i;
const STATED = /\brecommend(?:ed|ation)?\b\W{0,4}:|\b(?:I|we) recommend\b/i;
const NO_RECOMMENDATION = /\bno (?:recommendation|suggestion)\b/i;

const plain = (text: string) => oneLine(text.replace(/\*\*|__|`/g, "").replace(/^\s*[-*+]\s+/gm, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
const short = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

function recommendationIn(text: string): { before: string; said: string } | null {
  const at = NO_RECOMMENDATION.test(text) ? null : RECOMMENDS.exec(text);
  const said = at ? text.slice(at.index + at[0].length).trim() : "";
  return at && said && !/^(?:none|n\/a)\b/i.test(said) ? { before: text.slice(0, at.index).trim(), said } : null;
}

function decision(name: string, heading: string, body: string[]): Decision {
  const text = plain([heading, ...body].join("\n"));
  const rec = recommendationIn(text);
  // The bold words it opens with, or its first sentence.
  const lead = heading.split(/\*\*|__/).find((x) => x.trim()) ?? "";
  const title = plain(/^.*?[.?!](?=\s|$)/.exec(lead)?.[0] ?? lead);
  return { name: name.toUpperCase(), question: short(rec?.before || (rec ? text : text.replace(NO_RECOMMENDATION, "").trim())), recommendation: rec && short(rec.said.replace(/\.$/, "")), title, stated: Boolean(rec) && STATED.test([heading, ...body].join("\n")) };
}

/** A name for each item without one: the next number nothing else has. */
function numbered(items: { name: string | null; heading: string; body: string[] }[]): Decision[] {
  const taken = new Set(items.map((i) => i.name?.toUpperCase()));
  let next = 1;
  const seen = new Set<string>();
  return items.flatMap((i) => {
    while (!i.name && taken.has(String(next))) next++;
    const d = decision(i.name ?? String(next++), i.heading, i.body);
    return seen.has(d.name) ? [] : (seen.add(d.name), [d]);
  });
}

function tableRows(lines: string[]): Decision[] {
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(plain);
  const rec = cells(lines.find((l) => /^\s*\|/.test(l) && /recommend/i.test(l)) ?? "").findIndex((c) => /recommend/i.test(c));
  return lines.flatMap((line) => {
    const name = LABELLED.exec(line)?.[3];
    if (!name) return [];
    const row = cells(line);
    const own = recommendationIn(row.slice(1).join(" · "));
    const said = rec > 0 ? row[rec] || null : own?.said ?? null;
    return [{ name: name.toUpperCase(), question: short(rec > 0 ? row.filter((c, i) => i && i !== rec && c).join(" · ") : own?.before || row.slice(1).join(" · ")), recommendation: said, title: row[1] ?? "", stated: Boolean(said) }];
  });
}

/** The questions in needs-ruling.md, by their number (or `Q3`, when that is how the planner listed them). Never empty for a file that says anything. */
export function askedIn(text: string): Decision[] {
  const lines = text.split(/\r?\n/);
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
  if (!starts.length) return numbered([{ name: null, heading: lines.filter((l) => !/^#/.test(l)).join("\n").trim() || text, body: [] }]);
  const items = starts.map((at, n) => {
    const mark = marks[at];
    const body = lines.slice(at + 1, starts[n + 1]);
    // A list item ends at any heading; a heading's question at the next one of its level.
    const level = /^#*/.exec(lines[at]!)![0].length || 6;
    const end = body.findIndex((l) => new RegExp(`^#{1,${level}}\\s`).test(l));
    return { name: mark?.[3] ?? null, heading: mark ? mark[4]! : lines[at]!.replace(/^\s*(?:#{1,6}|[-*+])\s+/, ""), body: end < 0 ? body : body.slice(0, end) };
  });
  const found = numbered(items);
  // "Recommended: owner; no." once, under the last question, is for all of them.
  const last = found.at(-1)!;
  const under = items.at(-1)!.body.findIndex((l, i, b) => /^\S/.test(l) && i > 0 && !b[i - 1]!.trim() && RECOMMENDS.test(l));
  if (found.length > 1 && under >= 0 && last.recommendation && found.slice(0, -1).every((d) => !d.recommendation)) return found.map((d) => ({ ...d, recommendation: last.recommendation }));
  return found;
}

/**
 * The decisions a function's or routine's spec.md leaves to Gate A: everything under a heading that says so, a numbered
 * item elsewhere that comes with a recommendation (specs written before the heading existed), and each Decompose unknown
 * whose assumption asks for a ruling. Acceptance criteria are numbered too, and never one.
 */
export function openInSpec(spec: string): Decision[] {
  const found: Decision[] = [];
  const add = (more: Decision[]) => found.push(...more.filter((d) => !found.some((x) => x.name === d.name)));
  const sections = spec.split(/^(?=#{2,6}\s)/m).map((s) => ({ heading: /^#{2,6}\s+(.*)/.exec(s)?.[1] ?? "", body: s.replace(/^#{2,6}\s.*\n?/, "").trim() }));
  const states = (h: string) => /\bopen\b|\bdecisions?\b|\brulings?\b/i.test(h);
  for (const { heading, body } of sections) if (states(heading) && body && !/^\W*(?:none|no|nothing|n\/a)\b/i.test(body)) add(askedIn(body));
  for (const { heading, body } of sections) if (!states(heading) && !/acceptance|standards|assumptions/i.test(heading) && /^\s*(?:[-*+]\s+)?(?:\*\*)?\d+(?:\*\*)?[.):]/m.test(body)) add(askedIn(body).filter((d) => d.stated));
  for (const line of spec.split("\n")) {
    const u = /^(?:[-*+]\s+)?(?:\*\*)?(U\d+)(?:\*\*)?\s*[:.–—-]\s*(.*)$/.exec(line.trim());
    const settledBy = u && /\b(?:decision|question)\s+#?(\d+)\b/i.exec(u[2]!)?.[1];
    if (u && /\b(?:needs?|awaits?|asks? for|requires?|your)\b.*\b(?:ruling|decision)\b/i.test(u[2]!) && !/\bno (?:ruling|decision)\b/i.test(u[2]!) && !found.some((d) => d.name === settledBy)) add([decision(u[1]!, u[2]!, [])]);
  }
  return found;
}
