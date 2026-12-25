import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flagAgrees, type Meaning, MEANING_KINDS, MEANINGS_FILE, type Meanings, MeaningsSnapshot } from "./field-meanings.ts";
import type { QuestionsFile } from "./schemas.ts";
import { clientOfPlay, parseClientJson } from "./standards.ts";

/**
 * Holding a play to the client's approved field meanings (ORCHID-763), from the files in its folder only. A plan or a
 * saved cut that means closed-won uses the approved values, all of them and no others, so two plays for one client never
 * disagree; and Clarify doesn't ask what a person already settled. A client without approved meanings is unaffected.
 */

/** The meanings in a play's context snapshot, or null when the client had none approved when the play started. */
export function meaningsIn(dir: string): Meanings | null {
  const p = join(dir, ".greenware", "context", "client", MEANINGS_FILE);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), MeaningsSnapshot, clientOfPlay(dir), MEANINGS_FILE).meanings : null;
}

const escapeRe = (x: string) => x.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

/** The bodies of every `opportunities.exists(…)` in a text, and the text without them. */
function dealTests(text: string): { deals: string[]; rest: string } {
  const deals: string[] = [];
  let rest = "";
  let at = 0;
  for (const m of text.matchAll(/\bopportunities\.exists\s*\(/gi)) {
    if (m.index < at) continue;
    let i = m.index + m[0].length;
    const from = i;
    let quote = "";
    for (let depth = 1; i < text.length && depth > 0; i++) {
      const c = text[i]!;
      if (quote) quote = c === quote ? "" : quote;
      else if (c === '"' || c === "'") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    deals.push(text.slice(from, i - 1));
    rest += text.slice(at, m.index);
    at = i;
  }
  return { deals, rest: rest + text.slice(at) };
}

/** The values one group of conditions accepts for a field: `f = "a"` and `f in ("a", "b")`. A `!=` accepts nothing. */
function accepted(group: string, field: string): string[] {
  const id = `(?<![\\w.])(?:account\\.)?${escapeRe(field)}`;
  const out: string[] = [];
  for (const m of group.matchAll(new RegExp(`${id}\\s*=\\s*(["'])((?:(?!\\1).)*)\\1`, "gi"))) out.push(m[2]!);
  for (const m of group.matchAll(new RegExp(`(?<!\\bnot\\s)${id}\\s+in\\s*\\(([^)]*)\\)`, "gi"))) for (const v of m[1]!.matchAll(/(["'])((?:(?!\1).)*)\1/g)) out.push(v[2]!);
  return [...new Set(out)];
}

interface Cut {
  /** Where it is, for the message: `prereqs.json "[GREENWARE] won"`. */
  where: string;
  text: string;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null; // its own schema check reports it
  }
}

/** Every cut the play's artifacts write as a query, and the ones plan.md quotes. */
function cutsOf(dir: string): Cut[] {
  const cuts: Cut[] = [];
  const audiences = readJson(join(dir, "prereqs.json"))?.audiences;
  if (Array.isArray(audiences)) {
    for (const a of audiences as Array<{ name?: unknown; query?: unknown } | null>) if (typeof a?.query === "string") cuts.push({ where: `prereqs.json "${String(a.name ?? "an audience")}"`, text: a.query });
  }
  for (const file of ["segment.json", "search.json"]) {
    const query = readJson(join(dir, file))?.query;
    if (typeof query === "string") cuts.push({ where: file, text: query });
  }
  const plan = join(dir, "plan.md");
  if (existsSync(plan)) for (const line of readFileSync(plan, "utf8").split("\n")) for (const m of line.matchAll(/`([^`]+)`/g)) if (/\bexists\s*\(|\bfrom\s+(?:people|companies)\b/i.test(m[1]!)) cuts.push({ where: "plan.md", text: m[1]! });
  return cuts;
}

/** A person at Gate A reads why this play means it differently: its own line, naming the key. */
function departs(dir: string, key: string): boolean {
  const said = (file: string, heading?: RegExp) => {
    const p = join(dir, file);
    if (!existsSync(p)) return false;
    const text = readFileSync(p, "utf8");
    const body = heading ? (text.split(/^(?=## )/m).find((s) => heading.test(s)) ?? "") : text;
    return body.split("\n").some((l) => l.includes(`\`fields.${key}\``) && l.replace(/`[^`]*`/g, "").split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w)).length >= 3);
  };
  return said("plan.md", /^## Risks/) || said("spec.md");
}

function breaks(m: Meaning, key: string, cut: Cut, meanings: Meanings): string | null {
  const { deals, rest } = dealTests(cut.text);
  const groups = m.entityType === "deals" ? deals : [rest];
  const label = MEANING_KINDS.find((k) => k.key === key)!.label.toLowerCase();
  const settled = `the client's ${label} is "${m.field.name}" = ${quoted(m.values)} (\`${m.field.id}\`)`;
  const all = groups.flatMap((g) => accepted(g, m.field.id));
  if (all.some((v) => m.values.includes(v))) {
    const missing = m.values.filter((v) => !all.includes(v));
    if (missing.length) return `${cut.where} leaves out ${quoted(missing)}, but ${settled}`;
    // "Won or lost" is two meanings, each whole: a value counts as added only when it isn't part of another whole one.
    const others = Object.values(meanings).filter((o) => o.entityType === m.entityType && o.field.id === m.field.id && o.values.length);
    const added = groups.map((g) => accepted(g, m.field.id)).filter((vs) => vs.some((v) => m.values.includes(v)))
      .flatMap((vs) => vs.filter((v) => !m.values.includes(v) && !others.some((o) => o.values.includes(v) && o.values.every((x) => vs.includes(x)))));
    if (added.length) return `${cut.where} counts ${quoted([...new Set(added)])} as ${label} too, but ${settled}`;
  }
  // The CRM's own flag stands in for the values only where it was counted to pick the same deals.
  if (m.flag && flagAgrees(m) !== true && groups.some((g) => new RegExp(`(?<![\\w.])${escapeRe(m.flag!.id)}\\s*=\\s*true\\b`, "i").test(g))) return `${cut.where} cuts by "${m.flag.name}", which doesn't pick the same deals: ${settled}`;
  return null;
}

/** Check every cut of a plan, saved segment or search against the client's approved field meanings. */
export function checkFieldMeanings(dir: string): string[] {
  const meanings = meaningsIn(dir);
  if (!meanings) return [];
  const cuts = cutsOf(dir);
  const errors: string[] = [];
  for (const { key, held } of MEANING_KINDS) {
    const m = meanings[key];
    if (!held || !m?.values.length || departs(dir, key)) continue;
    const seen = new Set<string>();
    for (const cut of cuts) {
      const wrong = breaks(m, key, cut, meanings);
      if (wrong && !seen.has(wrong)) errors.push(`${wrong}. Use it whole (\`fields.${key}\` in client-facts.md), or say on its own line under "## Risks", naming \`fields.${key}\`, why this play means something else`);
      if (wrong) seen.add(wrong);
    }
  }
  return errors;
}

const ASKS_MEANING = /\b(?:what|which|how)\b[^.?!]{0,80}\b(?:counts?|means?|mean|qualif\w+|defin\w+|stages?|values?|identif\w+|represents?|marks?)\b/i;

/** Open questions for the person that ask what an approved meaning already says. */
export function checkSettledQuestions(dir: string, q: QuestionsFile): string[] {
  const meanings = meaningsIn(dir);
  if (!meanings) return [];
  return q.questions.flatMap((x) => {
    if (x.source !== "human" || x.status !== "open" || !ASKS_MEANING.test(x.question)) return [];
    const kind = MEANING_KINDS.find((k) => meanings[k.key]?.values.length && k.asked.test(x.question));
    if (!kind) return [];
    const m = meanings[kind.key]!;
    return [`questions.json: ${x.id} asks what ${kind.label.toLowerCase()} means, which the client's sheet already settles: "${m.field.name}" = ${quoted(m.values)} (\`fields.${kind.key}\` in client-facts.md). Answer it from there (source auto, status answered, answeredBy agent), or ask only what this play does differently`];
  });
}
