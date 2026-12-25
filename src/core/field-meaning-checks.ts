import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Field, isField, outcome, readCut, type ScopeOf, scopes, tests } from "./cut-query.ts";
import { flagAgrees, flagDiffers, type Meaning, MEANING_KINDS, MEANINGS_FILE, type Meanings, MeaningsSnapshot } from "./field-meanings.ts";
import type { QuestionsFile } from "./schemas.ts";
import { clayText, ruleShown } from "./client-text.ts";
import { clientOfPlay, parseClientJson } from "./standards.ts";
import { planExistingAudienceIds } from "./validate.ts";
import { readWorkspaceFacts, summarizeAudienceFilter } from "./workspace.ts";

/**
 * Holding a play to the client's approved field meanings (ORCHID-763), from the files in its folder only. A plan or a
 * saved cut that means closed-won uses the approved values, all of them and no others, so two plays for one client never
 * disagree; and Clarify doesn't ask what a person already settled. A client without approved meanings is unaffected.
 *
 * Only what is certain is refused. A cut this can't read to the end, and a play that means something else on purpose, are
 * lines at Gate A: a plan stuck on a valid cut costs as much as one waved through.
 */

/** The meanings in a play's context snapshot, or null when the client had none approved when the play started. */
export function meaningsIn(dir: string): Meanings | null {
  const p = join(dir, ".greenware", "context", "client", MEANINGS_FILE);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), MeaningsSnapshot, clientOfPlay(dir), MEANINGS_FILE).meanings : null;
}

const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

interface Written {
  /** Where it is, for the message: `prereqs.json "[GREENWARE] won"`. */
  where: string;
  text: string;
  /** The play runs it. False where plan.md only talks about it: then nothing is refused, and Gate A shows it. */
  runs: boolean;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null; // its own schema check reports it
  }
}

const QUERY_START = /\b(?:count|select)\b[^\n"'`;()]*?\bfrom\s+(?:people|companies|opportunities|deals)\b/gi;
const LOOKS_LIKE_A_CUT = /\bexists\s*\(|\bfrom\s+(?:people|companies|opportunities|deals)\b/i;

/** The queries in a code span or block: on their own, in JSON, or quoted in a command. */
function queriesIn(code: string): string[] {
  try {
    return strings(JSON.parse(code)).filter((x) => LOOKS_LIKE_A_CUT.test(x));
  } catch {}
  const starts = [...code.matchAll(QUERY_START)].map((m) => m.index);
  if (!starts.length) return LOOKS_LIKE_A_CUT.test(code) ? [code] : [];
  return starts.map((at, i) => {
    const quote = code[at - 1];
    const rest = code.slice(at);
    if (quote === '"' || quote === "'") {
      const end = new RegExp(`(?<!\\\\)${quote}`).exec(rest);
      return (end ? rest.slice(0, end.index) : rest).replace(/\\(["'])/g, "$1");
    }
    return rest.slice(0, (starts[i + 1] ?? code.length) - at).split(/;|\n\s*\n/)[0]!;
  });
}

const FENCED = /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
const withoutFences = (text: string) => text.replace(FENCED, "");
/** The sections of plan.md that say what Build makes. */
const RUNS = /^## (?:Audiences|Primitives|Build steps)\b/;

function planSections(dir: string): string[] {
  const plan = join(dir, "plan.md");
  return existsSync(plan) ? readFileSync(plan, "utf8").split(/^(?=## )/m) : [];
}

/** Every cut the play's artifacts write as a query, and the ones plan.md quotes, in a line or a block. */
function cutsOf(dir: string): Written[] {
  const cuts: Written[] = [];
  const audiences = readJson(join(dir, "prereqs.json"))?.audiences;
  if (Array.isArray(audiences)) {
    for (const a of audiences as Array<{ name?: unknown; query?: unknown } | null>) if (typeof a?.query === "string") cuts.push({ where: `prereqs.json "${String(a.name ?? "an audience")}"`, text: a.query, runs: true });
  }
  for (const file of ["segment.json", "search.json"]) {
    const query = readJson(join(dir, file))?.query;
    if (typeof query === "string") cuts.push({ where: file, text: query, runs: true });
  }
  for (const section of planSections(dir)) {
    const code = [...[...section.matchAll(FENCED)].map((m) => m[2]!), ...[...withoutFences(section).matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!)];
    for (const text of code.flatMap(queriesIn)) cuts.push({ where: "plan.md", text, runs: RUNS.test(section) });
  }
  return cuts;
}

const reasoned = (s: unknown): s is string => typeof s === "string" && s.split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w)).length >= 3;

/**
 * Why this play means it differently, where the person at Gate A is shown it: a line of its own under `## Risks`, or
 * `departsFrom` in the segment.json or search.json of a play that has no plan. Naming the meaning anywhere else is no departure.
 */
function departure(dir: string, key: string): string | null {
  const risks = withoutFences(planSections(dir).find((s) => /^## Risks\b/.test(s)) ?? "");
  const line = new RegExp(`^\\s*(?:[-*]\\s+)?\\**Departs from\\**\\s+\\**\`fields\\.${key}\`\\**\\s*:\\**\\s*(.+)$`, "im").exec(risks)?.[1]?.trim();
  if (reasoned(line)) return line;
  for (const file of ["segment.json", "search.json"]) {
    const said = (readJson(join(dir, file))?.departsFrom as Record<string, unknown> | undefined)?.[`fields.${key}`];
    if (reasoned(said)) return said.trim();
  }
  return null;
}

interface Finding {
  /** Certain: the plan is refused. Otherwise it is a line at Gate A. */
  certain: boolean;
  text: string;
}

const alike = (a: string, b: string) => a !== b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Whether a cut that names the flag, alone or with values, picks exactly the meaning's deals: `stage = "Closed Won" or
 * is_won = true` does when the flag brings in the other won stages and nothing else. Worked out for every value the field
 * held, with every state the flag was counted in there. What else the cut asks (a date) is left open.
 */
function flagCompletes(m: Meaning, s: ScopeOf, field: Field, flag: Field): boolean {
  // Something unread beside it that names either field could change which deals it picks.
  if (tests(s.of).some(({ test }) => test.kind === "unsure" && test.paths.some((p) => isField(p, s.entity, field) !== false || isField(p, s.entity, flag) !== false))) return false;
  const marks = (counts: boolean) => new Set(m.seen.filter((v) => v.count > 0 && v.wonYes !== undefined && m.values.includes(v.value) === counts).flatMap((v) => [
    ...(v.wonYes! > 0 ? [true] : []),
    ...(v.wonYes! < v.count ? [false] : []),
  ].map((on) => outcome(s.of, s.entity, field, v.value, false, { ...flag, on })).map((x) => `${x.t}${x.f}`)));
  const [ours, others] = [marks(true), marks(false)];
  if (ours.size !== 1 || others.size > 1) return false;
  const [mine, theirs] = [[...ours][0]!, [...others][0] ?? null];
  // One side has to be left out for certain: `true` first means it can be let through.
  return mine !== theirs && (theirs === null || !mine.startsWith("true") || !theirs.startsWith("true"));
}

/** What one cut makes of one meaning. Certain only when the query was read whole and the values leave no other reading. */
function findings(m: Meaning, key: string, cut: Written, meanings: Meanings): Finding[] {
  const label = MEANING_KINDS.find((k) => k.key === key)!.label.toLowerCase();
  const settled = `the client's ${label} is "${m.field.name}" = ${quoted(m.values)} (\`${m.field.id}\`)`;
  const field = { entityType: m.entityType, id: m.field.id };
  const sure = (text: string): Finding => ({ certain: cut.runs, text: `${cut.where} ${text}` });
  const open = (text: string): Finding => ({ certain: false, text: `${cut.where} ${text}` });
  const unread = (how: string) => open(`${how}, so gw can't tell whether it uses the values a person approved: compare it with "${m.field.name}" in client-facts.md`);

  const query = readCut(cut.text);
  if (!query) return new RegExp(`(?<![\\w.])(?:\\w+\\.)*${m.field.id.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")}(?![\\w.])`, "i").test(cut.text) ? [unread(`has a query that isn't complete (\`${cut.text}\`)`)] : [];
  const all = scopes(query);
  const out: Finding[] = [];

  // The CRM's own flag stands in for the values only where it was counted to pick the same deals, alone or beside them.
  const whole = new Set<ScopeOf>();
  if (m.flag) {
    const flag = { entityType: m.entityType, id: m.flag.id };
    for (const s of all) if (tests(s.of).some(({ test }) => test.kind === "flag" && isField(test.path, s.entity, flag)) && flagCompletes(m, s, field, flag)) whole.add(s);
    const counted = !m.truncated && !m.blank && !m.leftOut && m.seen.every((v) => v.count === 0 || v.wonYes !== undefined);
    if (whole.size && !counted) out.push(open(`cuts by "${m.flag.name}", which agrees with ${settled} wherever it was counted, but not every deal could be compared`));
    const uses = all.filter((s) => !whole.has(s)).flatMap((s) => tests(s.of).flatMap(({ test, negated }) => (test.kind === "flag" && isField(test.path, s.entity, flag) ? [test.on !== negated] : [])));
    const differs = flagDiffers(m);
    if (uses.length && differs.length) out.push(uses.includes(true) ? sure(`cuts by "${m.flag.name}", which doesn't pick the same deals: ${settled}, and ${differs.join("; ")}`) : open(`cuts by "${m.flag.name}", which doesn't agree with it for every deal: ${settled}, and ${differs.join("; ")}`));
    else if (uses.includes(true) && flagAgrees(m) !== true) out.push(open(`cuts by "${m.flag.name}", which agrees with ${settled} wherever it was counted, but not every deal could be compared`));
  }

  const on = all.filter((s) => !whole.has(s)).map((s) => ({ ...s, tests: tests(s.of).map((x) => x.test).filter((x) => (x.kind === "unsure" ? x.paths : [x.path]).some((p) => isField(p, s.entity, field) !== false)) })).filter((s) => s.tests.length);
  if (!on.length) return out;
  const odd = on.flatMap((s) => s.tests.filter((x) => x.kind === "unsure" || x.kind === "flag" || isField(x.path, s.entity, field) === null));
  if (odd.length) return [...out, unread(`compares "${m.field.name}" in a way gw doesn't read${odd[0]!.kind === "unsure" ? ` (\`${odd[0]!.text}\`)` : ""}`)];

  const said = [...new Set(on.flatMap((s) => s.tests.flatMap((x) => (x.kind === "in" ? x.values : []))))];
  const stored = new Set([...m.values, ...m.seen.map((v) => v.value)]);
  const strange = said.filter((v) => !stored.has(v));
  const miswritten = strange.flatMap((v) => m.values.filter((x) => alike(x, v)).map((x) => `writes "${v}", but the stored value is "${x}"`));
  if (miswritten.length) return [...out, ...miswritten.map((x) => (m.truncated ? open(x) : sure(`${x}, and ${settled}`)))];
  const unseen = strange.filter((v) => ![...stored].some((x) => alike(x, v)));
  if (unseen.length && !m.truncated) out.push(open(`cuts by ${quoted(unseen)}: ${unseen.length === 1 ? `"${unseen[0]}" is not a value` : "those are not values"} "${m.field.name}" held when it was read`));

  const known = [...new Set([...stored, ...said])];
  const mark = (x: { t: boolean; f: boolean }) => `${x.t}${x.f}`;
  // Over several `exists`, joined with or: together they may hold the whole meaning that each has a part of.
  const overall = (v: string | null) => mark(outcome(query.where!, query.entity, field, v, true));
  const together = new Set(m.values.map(overall)).size === 1 && overall(m.values[0]!) !== overall(null);
  const others = Object.values(meanings).filter((o) => o.entityType === m.entityType && o.field.id === m.field.id && o.values.length);
  for (const s of on) {
    const can = (v: string | null) => outcome(s.of, s.entity, field, v);
    const named = s.tests.flatMap((x) => (x.kind === "in" ? x.values : [])).filter((v) => m.values.includes(v));
    if (named.length && !can(null).t && known.every((v) => !can(v).t)) {
      out.push(sure(`matches nothing: it asks one ${m.entityType === "deals" ? "deal" : "record"} for several values of "${m.field.name}" at once, and ${settled}`));
      continue;
    }
    if (new Set(m.values.map((v) => mark(can(v)))).size > 1) {
      if (together) continue;
      const rest = m.values.filter((v) => mark(can(v)) === mark(can(null)));
      const missing = rest.length && rest.length < m.values.length ? rest : m.values.filter((v) => !named.includes(v));
      out.push(sure(`leaves out ${quoted(missing.length ? missing : m.values.filter((v) => mark(can(v)) !== mark(can(m.values[0]!))))}, but ${settled}`));
      continue;
    }
    // "Won or lost" is two meanings, each whole: a value counts as added only when it isn't part of another whole one.
    if (!can(m.values[0]!).t || can(null).t) continue;
    const added = known.filter((v) => !m.values.includes(v) && can(v).t && !unseen.includes(v) && !others.some((o) => o.values.includes(v) && o.values.every((x) => can(x).t)));
    if (added.length) out.push(s.negated ? open(`leaves out records with ${quoted(added)} along with ${label}: ${settled}`) : sure(`counts ${quoted(added)} as ${label} too, but ${settled}`));
  }
  return out;
}

/** Every held meaning with what the play's cuts make of it, each said once. */
function read(dir: string): Array<{ key: string; label: string; why: string | null; found: Finding[] }> {
  const meanings = meaningsIn(dir);
  if (!meanings) return [];
  const cuts = cutsOf(dir);
  return MEANING_KINDS.flatMap(({ key, label, held }) => {
    const m = meanings[key];
    if (!held || !m?.values.length) return [];
    const found = cuts.flatMap((cut) => findings(m, key, cut, meanings));
    return [{ key, label: label.toLowerCase(), why: departure(dir, key), found: found.filter((x, i) => found.findIndex((y) => y.text === x.text) === i) }];
  });
}

/** Check every cut of a plan, saved segment or search against the client's approved field meanings. Only what is certain is an error. */
export function checkFieldMeanings(dir: string): string[] {
  const planned = existsSync(join(dir, "plan.md"));
  const how = (key: string) => (planned || !existsSync(join(dir, "segment.json")) && !existsSync(join(dir, "search.json"))
    ? `write this line under "## Risks", which the person approving is shown: - Departs from \`fields.${key}\`: <why this play means something else>`
    : `add "departsFrom": {"fields.${key}": "<why this play means something else>"} to ${existsSync(join(dir, "segment.json")) ? "segment.json" : "search.json"}, which the person approving is shown`);
  return read(dir).flatMap(({ key, why, found }) => (why ? [] : found.filter((x) => x.certain).map((x) => `${x.text}. Use it whole (\`fields.${key}\` in client-facts.md), or ${how(key)}`)));
}

/** The saved audiences a plan reuses by id: their cut is Clay's own filter, not a query, so a person compares it. */
function reusedLines(dir: string, meanings: Meanings): string[] {
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return [];
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const held = MEANING_KINDS.flatMap(({ key, held: whole }) => (whole && meanings[key]?.values.length ? [meanings[key]!] : []));
  if (!held.length) return [];
  return planExistingAudienceIds(readFileSync(plan, "utf8")).flatMap((id) => {
    const audience = Object.values(facts?.audiences ?? {}).flat().find((a) => a.id === id);
    const what = `plan.md reuses ${audience ? `"${clayText(audience.name)}" (${id})` : id}`;
    if (audience?.filter === undefined || audience.filter === null) return [`${what}, and gw hasn't read its filter, so gw can't tell whether it uses the values a person approved: compare it with client-facts.md.`];
    const names = new Set(strings(audience.filter).flatMap((x) => [x, x.split(".").at(-1)!]));
    const fields = [...new Map(held.flatMap((m) => [m.field, ...(m.flag ? [m.flag] : [])]).filter((x) => names.has(x.id)).map((x) => [x.id, x.name])).values()];
    if (!fields.length) return [];
    const filter = ruleShown(summarizeAudienceFilter(audience.filter)).replaceAll("`", "");
    return [`${what}, whose filter compares ${fields.map((x) => `"${x}"`).join(" and ")} in a way gw doesn't read (${filter}), so gw can't tell whether it uses the values a person approved: compare it with client-facts.md.`];
  });
}

const strings = (x: unknown): string[] => (typeof x === "string" ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(strings) : []);

/** What the person at Gate A reads: where the play means something else on purpose, and what the check can't be sure of. */
export function meaningLines(dir: string): string[] {
  return [...new Set(read(dir).flatMap(({ label, why, found }) => [
    ...(why ? [`This play means ${label} differently from the client's sheet: ${why}`] : []),
    // An uncertain one is always shown; a certain one passed only because the play says why.
    ...found.filter((x) => why || !x.certain).map((x) => `${x.text}.`),
  ]).concat(reusedLines(dir, meaningsIn(dir) ?? {})))];
}

/** Asks what something is: which stage counts as it, what it means, how it is told apart. */
const ASKS_MEANING = [
  /\b(?:what|which)\s+(?:[\w-]+\s+){0,3}(?:stages?|values?|status(?:es)?|types?|fields?)\b[^.?!]{0,60}\b(?:counts?|means?|marks?|represents?|indicates?|qualif\w+|is|are|says?|tells?)\b/i,
  /\bwhat\b[^.?!]{0,60}\b(?:means?|counts? as|qualif\w+ as|is considered)\b/i,
  /\bhow\b[^.?!]{0,60}\b(?:defin\w+|identif\w+|recogni[sz]\w*|represent\w*|mark(?:ed|s)?|tell)\b/i,
];
/** How far back, how many or how big: this play's own choice, which no meaning settles. */
const ASKS_HOW_MUCH = /\b(?:days?|weeks?|months?|quarters?|years?|all[- ]time|windows?|since|recent\w*|last|older|newer|how (?:far|long|old|many|much|big))\b/i;

/** Open questions for the person that ask what an approved meaning already says. */
export function checkSettledQuestions(dir: string, q: QuestionsFile): string[] {
  const meanings = meaningsIn(dir);
  if (!meanings) return [];
  return q.questions.flatMap((x) => {
    if (x.source !== "human" || x.status !== "open" || ASKS_HOW_MUCH.test(x.question) || !ASKS_MEANING.some((re) => re.test(x.question))) return [];
    const kind = MEANING_KINDS.find((k) => meanings[k.key]?.values.length && k.asked.test(x.question));
    if (!kind) return [];
    const m = meanings[kind.key]!;
    return [`questions.json: ${x.id} asks what ${kind.label.toLowerCase()} means, which the client's sheet already settles: "${m.field.name}" = ${quoted(m.values)} (\`fields.${kind.key}\` in client-facts.md). Answer it from there (source auto, status answered, answeredBy agent), or ask only what this play does differently`];
  });
}
