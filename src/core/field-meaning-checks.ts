import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BLANK, type Condition, conjuncts, type Cut, entityOf, existsIn, type Field, type Held, isField, type Outcome, outcome, readCut, type Scope, scopes, type Test, tests, testsThrough } from "./cut-query.ts";
import { type FieldRef, type Meaning, MEANING_KINDS, MEANINGS_FILE, type Meanings, MeaningsSnapshot, type SeenValue, STAGE_KINDS } from "./field-meanings.ts";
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
 * Only what is certain is refused: a plan stuck on a valid cut costs as much as one waved through. A cut passes without a
 * line only in one of a few exact shapes (`isExact`). Every other one that touches a settled field, a field whose name
 * says how a deal stands, or something gw can't read is a line at Gate A that says what gw knows about it. Nothing here
 * tries to prove that a cut in another shape picks the same records.
 */

/** The meanings in a play's context snapshot, or null when the client had none approved when the play started. */
export const meaningsIn = (dir: string): Meanings | null => snapshotIn(dir)?.meanings ?? null;

function snapshotIn(dir: string) {
  const p = join(dir, ".greenware", "context", "client", MEANINGS_FILE);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), MeaningsSnapshot, clientOfPlay(dir), MEANINGS_FILE) : null;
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
  /** The meaning it breaks. Null for a line that says what a cut does, whatever the play departs from. */
  key: string | null;
  /** Certain: the plan is refused. Otherwise it is a line at Gate A. */
  certain: boolean;
  /** Every place that writes the same cut. */
  places: string[];
  text: string;
}
const said = (x: Finding) => `${x.places[0]}${x.places.length > 1 ? ` (also ${x.places.slice(1).join(", ")})` : ""} ${x.text}`;

const alike = (a: string, b: string) => a !== b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** A client's meanings that are values of one field, read together: a cut by a stage is about won, lost and open at once. */
interface Group {
  field: Field;
  name: string;
  meanings: Array<readonly [key: string, m: Meaning]>;
  /** The CRM's own won and closed flags, where the workspace has them. */
  marks: Partial<Record<Mark, { id: string; name: string }>>;
}
type Mark = "won" | "closed";
const MARKS: readonly Mark[] = ["won", "closed"];
type Counts = Pick<Meaning, "seen" | "truncated" | "blank" | "leftOut" | "asOf">;
/** What gw counted: when a person approved it, and since then, when it read Clay again. */
const latest = (m: Meaning & { counted?: Counts }): Counts => m.counted ?? m;

function groupsOf(meanings: Meanings): Group[] {
  const groups = new Map<string, Group>();
  for (const [key, m] of Object.entries(meanings)) {
    if (!m.values.length) continue;
    const id = `${m.entityType}:${m.field.id}`;
    const g = groups.get(id) ?? { field: { entityType: m.entityType, id: m.field.id }, name: m.field.name, meanings: [], marks: {} };
    groups.set(id, { ...g, meanings: [...g.meanings, [key, m]], marks: { ...(m.flag ? { won: m.flag } : {}), ...m.marks, ...g.marks } });
  }
  return [...groups.values()];
}

/** Which of the CRM's flags a name is, or null. One gw never counted (`is_closed` where none was found) is known by its name. */
function markOf(g: Group, path: string, entity: Scope): Mark | null {
  const { entityType } = g.field;
  const counted = MARKS.find((k) => g.marks[k] && isField(path, entity, { entityType, id: g.marks[k]!.id }) !== false);
  if (counted || !g.meanings.some(([key]) => STAGE_KINDS.includes(key))) return counted ?? null;
  const last = path.split(".").at(-1)!;
  const said = /^(?:is_?)?(won|closed)$/i.exec(last)?.[1]!.toLowerCase() as Mark | undefined;
  return said && isField(path, entity, { entityType, id: last }) !== false ? said : null;
}

const paths = (x: Test) => (x.kind === "unsure" ? x.paths : [x.path]);

/** One condition as a whole: the body of an `exists`, or the `and`s and `or`s around several. */
interface View {
  of: Condition;
  entity: Scope;
  through: boolean;
  /** It sits behind a `not`: what meets it is left out. */
  negated: boolean;
  /** Its tests of the field and of the CRM's flags. */
  tests: Array<{ test: Test; negated: boolean; mark: Mark | null; unread: boolean }>;
}

function viewOf(g: Group, of: Condition, entity: Scope, through: boolean, negated: boolean): View {
  const all = through ? testsThrough(of, entity) : tests(of).map((x) => ({ ...x, entity }));
  return {
    of, entity, through, negated,
    tests: all.flatMap(({ test, negated, entity }) => {
      const marks = paths(test).flatMap((p) => markOf(g, p, entity) ?? []);
      const onField = paths(test).map((p) => isField(p, entity, g.field)).filter((x) => x !== false);
      if (!marks.length && !onField.length) return [];
      const [mark = null] = onField.length ? [] : marks;
      // Whose field it is has to be known, and a flag is compared with yes, no or nothing, a stage never with yes or no.
      const unread = test.kind === "unsure" || onField.includes(null) || (mark ? test.kind === "in" || markField(g, mark, test.path, entity) === null : test.kind === "flag");
      return [{ test, negated, mark, unread }];
    }),
  };
}
const markField = (g: Group, mark: Mark, path: string, entity: Scope) => isField(path, entity, { entityType: g.field.entityType, id: g.marks[mark]?.id ?? path.split(".").at(-1)! });

const asText = (x: Outcome) => `${x.t}${x.f}`;
type State = Partial<Record<Mark, boolean | null>>;

/** What a view makes of a record with this value, its flags as given; a flag that isn't given may be anything. */
function ask(g: Group, view: View, value: Held, state: State): Outcome {
  const flags = MARKS.flatMap((k) => (state[k] === undefined || !g.marks[k] ? [] : [{ entityType: g.field.entityType, id: g.marks[k]!.id, on: state[k]! }]));
  return outcome(view.of, view.entity, g.field, value, view.through, flags);
}

const seenIn = (counts: Counts, value: Held) => counts.seen.find((v) => v.value === value);
/** The states the won flag was counted in on deals that hold this value. Undefined: it wasn't counted there. */
function wonStates(counts: Counts, value: string): Array<boolean | null> | undefined {
  const v = seenIn(counts, value);
  if (!v || v.wonYes === undefined || v.wonNo === undefined) return undefined;
  return [...(v.wonYes ? [true] : []), ...(v.wonNo ? [false] : []), ...(v.wonYes + v.wonNo < v.count ? [null] : [])];
}

/** How the flags read if they said just what the approved values say. The closed flag stands for itself: it has no meaning of its own. */
function approvedState(g: Group, value: Held, counts: Counts): State {
  const won = g.meanings.find(([key]) => key === "closed_won")?.[1];
  const closed = seenIn(counts, value)?.closed;
  return {
    ...(won ? { won: typeof value === "string" && won.values.includes(value) } : {}),
    ...(typeof value !== "string" ? { closed: false } : closed === "all" || closed === "none" ? { closed: closed === "all" } : {}),
  };
}

/** How a flag reads on the deals at one stage. Null: gw didn't count it there. */
interface Reads { yes: number; no: number; of: number }
function readsAt(counts: Counts, mark: Mark, value: string): Reads | null {
  const v = seenIn(counts, value);
  const [yes, no] = mark === "won" ? [v?.wonYes, v?.wonNo] : [v?.closedYes, v?.closedNo];
  if (!v) return null;
  if (yes !== undefined && no !== undefined) return { yes, no, of: v.count };
  const all = v[mark];
  return all === "all" ? { yes: v.count, no: 0, of: v.count } : all === "none" ? { yes: 0, no: v.count, of: v.count } : null;
}

/**
 * What gw counted for one of the CRM's flags, whatever the cut does with it: always the latest count, with every stage
 * where it differs from what a person approved, and every stage it changed at since. `also`: stages to name in any case.
 */
function flagSays(g: Group, mark: Mark, also: readonly string[] = []): string {
  const m = g.meanings[0]![1];
  const now = latest(m);
  const again = now !== m;
  const name = `"${g.marks[mark]!.name}"`;
  /** Whether a person's answers put the flag on at this stage. Null: they don't say. */
  const meant = (v: string): boolean | null => {
    const key = g.meanings.find(([k, x]) => STAGE_KINDS.includes(k) && x.values.includes(v))?.[0];
    if (mark === "won") return g.meanings.some(([k]) => k === "closed_won") ? key === "closed_won" : null;
    return key === "closed_won" || key === "closed_lost" ? true : key === "open_deal" ? false : null;
  };
  let all = !now.truncated && !now.blank && !now.leftOut;
  const differs: string[] = [];
  const moved: string[] = [];
  for (const v of now.seen.filter((x: SeenValue) => x.count > 0)) {
    const is = readsAt(now, mark, v.value);
    const was = again ? readsAt(m, mark, v.value) : null;
    const before = !again ? "" : was ? ` (${was.yes} of ${was.of} on ${dated(m.asOf)})` : seenIn(m, v.value) ? ` (not counted on ${dated(m.asOf)})` : ` (no such stage on ${dated(m.asOf)})`;
    if (!is) {
      all = false;
      if (also.includes(v.value) || was) differs.push(`not counted for the ${v.count} "${v.value}" deals${before}`);
      continue;
    }
    const kind = (x: Reads) => (x.yes === x.of ? "on" : x.no === x.of ? "off" : `${x.yes}/${x.no}`);
    const blank = is.of - is.yes - is.no;
    const text = `on for ${is.yes} of ${is.of} "${v.value}" deals${blank > 0 ? `, blank for ${blank}` : ""}${was && kind(was) === kind(is) ? "" : before}`;
    const on = meant(v.value);
    if (on === null ? is.yes > 0 : on ? is.yes !== is.of : is.no !== is.of) differs.push(text);
    else if (also.includes(v.value) || (was && kind(was) !== kind(is))) moved.push(text);
  }
  const approved = mark === "won" ? "the client's closed-won deals" : "the deals a person approved as won or lost";
  const partly = all ? "" : ". Not every deal could be compared";
  return differs.length
    ? `${name} doesn't fit ${approved} (counted ${dated(now.asOf)}): ${[...differs, ...moved].join("; ")}${partly}`
    : `${name} was on for ${all ? "exactly " : ""}${approved} when gw last counted (${dated(now.asOf)})${moved.length ? `, but it changed: ${moved.join("; ")}` : ""}${partly}`;
}

const says = (key: string, m: Meaning) => `the client's ${labelOf(key)} is "${m.field.name}" = ${quoted(m.values)} (\`${m.field.id}\`)`;
const labelOf = (key: string) => MEANING_KINDS.find((k) => k.key === key)!.label.toLowerCase();
const dated = (iso: string) => iso.slice(0, 10);

type Add = (key: string | null, certain: boolean, text: string) => void;

/** What one cut makes of the client's meanings for one field: what is certainly wrong, then what a person should know. */
function judge(g: Group, cut: Written, fields: readonly FieldRef[] | undefined): Finding[] {
  const out: Finding[] = [];
  const add: Add = (key, certain, text) => { out.push({ key, certain: certain && cut.runs, places: [cut.where], text }); };
  const query = readCut(cut.text);
  if (!query) {
    if (names(g, cut.text) || (isStage(g) && ABOUT_DEALS.test(cut.text))) add(null, false, `has a query that isn't complete (\`${cut.text}\`)${cantTell(g)}`);
    return out;
  }
  const held = g.meanings.filter(([key]) => MEANING_KINDS.find((k) => k.key === key)?.held);
  const wrong = new Set<Condition>();
  for (const s of scopes(query)) {
    const own = viewOf(g, s.of, s.entity, false, s.negated);
    if (!own.tests.length) continue;
    if (!own.tests.some((x) => x.unread)) {
      const views = [own, ...s.within.map((x) => viewOf(g, x.of, query.entity, true, x.negated)).filter((v) => !v.tests.some((x) => x.unread))];
      for (const [key, m] of held) if (judgeMeaning(g, views, key, m, add)) wrong.add(s.of);
    }
    const through = unclearThrough(g, own);
    if (through) add(null, false, through);
  }
  const line = lineFor(g, cut.text, query, fields, wrong);
  if (line) add(null, false, line);
  return out;
}

/** What is certainly wrong with one view for one meaning, on the counts it was approved with. Whether something is. */
function judgeMeaning(g: Group, views: readonly View[], key: string, m: Meaning, add: Add): boolean {
  const refuse = (text: string) => { add(key, true, text); return true; };
  const settled = says(key, m);
  const ideal = (view: View, v: Held) => ask(g, view, v, approvedState(g, v, m));
  const same = (view: View) => new Set(m.values.map((v) => asText(ideal(view, v)))).size === 1;

  /** Values on which the won flag, as counted, makes the cut pick other deals than the approved values do. */
  const astray = (view: View, on: Counts) => (key !== "closed_won" || !m.flag ? [] : on.seen.filter((v) => v.count > 0 && wonStates(on, v.value)?.some((won) => asText(ask(g, view, v.value, { ...approvedState(g, v.value, on), won })) !== asText(ideal(view, v.value)))));
  const tells = (view: View) => same(view) && asText(ideal(view, m.values[0]!)) !== asText(ideal(view, null));
  // Several `exists` joined together may hold the whole meaning that each has a part of.
  const view = views.find((x) => tells(x) && !astray(x, m).length) ?? views.find(tells) ?? views[0]!;

  const said = [...new Set(view.tests.flatMap(({ test, mark }) => (test.kind === "in" && !mark ? test.values : [])))];
  const stored = new Set([...m.values, ...m.seen.map((v) => v.value), ...g.meanings.flatMap(([, o]) => o.values)]);
  const strange = said.filter((v) => !stored.has(v));
  const miswritten = strange.flatMap((v) => m.values.filter((x) => alike(x, v)).map((x) => `writes "${v}", but the stored value is "${x}"`));
  if (miswritten.length) {
    for (const x of miswritten) add(key, !m.truncated, m.truncated ? x : `${x}, and ${settled}`);
    return !m.truncated;
  }
  const unseen = strange.filter((v) => ![...stored].some((x) => alike(x, v)));
  if (unseen.length && !m.truncated) add(key, false, `cuts by ${quoted(unseen)}: ${unseen.length === 1 ? `"${unseen[0]}" is not a value` : "those are not values"} "${g.name}" held when it was read`);

  const marks = view.tests.filter((x) => x.mark);
  if (marks.some((x) => x.mark === "won")) {
    const [then, now] = [astray(view, m), astray(view, latest(m))];
    const picks = marks.some(({ test, negated, mark }) => mark === "won" && test.kind === "flag" && test.on !== negated);
    // Where the two counts disagree, or it leaves deals out, the cut's own line gives the counts.
    if (then.length && now.length) return picks && refuse(`cuts by "${m.flag!.name}", which doesn't pick the same deals: ${settled}, and ${flagSays(g, "won", now.map((v) => v.value))}`);
  }

  const known = [...new Set([...stored, ...said])];
  const can = (v: Held) => ideal(view, v);
  const named = said.filter((v) => m.values.includes(v));
  if (!marks.length && named.length && !can(null).t && known.every((v) => !can(v).t)) return refuse(`matches nothing: it asks one ${m.entityType === "deals" ? "deal" : "record"} for several values of "${g.name}" at once, and ${settled}`);
  // A closed flag that wasn't counted the same on every deal leaves a value open either way.
  const counted = (v: string) => !marks.some((x) => x.mark === "closed") || approvedState(g, v, m).closed !== undefined;
  if (!same(view)) {
    const rest = m.values.filter((v) => asText(can(v)) === asText(can(null)));
    const missing = rest.length && rest.length < m.values.length ? rest : m.values.filter((v) => !named.includes(v));
    return m.values.every(counted) && refuse(`leaves out ${quoted(missing.length ? missing : m.values.filter((v) => asText(can(v)) !== asText(can(m.values[0]!))))}, but ${settled}`);
  }
  // "Won or lost" is two meanings, each whole: a value counts as added only when it isn't part of another whole one.
  if (!can(m.values[0]!).t || can(null).t || view.negated) return false;
  const added = known.filter((v) => said.includes(v) && !m.values.includes(v) && can(v).t && !unseen.includes(v) && !g.meanings.some(([, o]) => o.values.includes(v) && o.values.every((x) => can(x).t)));
  return added.length > 0 && refuse(`counts ${quoted(added)} as ${labelOf(key)} too, but ${settled}`);
}

/** Closed or not known to be open, and said by nobody to be won or lost: a cut that keeps won deals out lets these in, and if they were won, customers are reached. */
function unclearThrough(g: Group, view: View): string | null {
  const won = g.meanings.find(([key]) => key === "closed_won")?.[1].values[0];
  if (won === undefined || view.tests.some((x) => x.unread)) return null;
  const now = latest(g.meanings[0]![1]);
  const settled = (v: string) => g.meanings.some(([key, m]) => key !== "closed_unclear" && m.values.includes(v));
  const asked = (v: string) => g.meanings.some(([key, m]) => key === "closed_unclear" && m.values.includes(v));
  const can = (v: Held) => ask(g, view, v, approvedState(g, v, now));
  const keepsOut = view.negated ? can(won).t && !can(null).t : !can(won).t && can(null).t;
  const through = keepsOut ? now.seen.filter((v) => v.count > 0 && !settled(v.value) && (asked(v.value) || (v.closed !== undefined && v.closed !== "none")) && can(v.value).t !== can(won).t) : [];
  return through.length ? `treats deals at ${through.map((v) => `"${v.value}" (${v.count})`).join(", ")} as not won, and nothing on the client's sheet says whether they were won or lost` : null;
}

const isStage = (g: Group) => g.meanings.some(([key]) => STAGE_KINDS.includes(key));
const cantTell = (g: Group) => `, so gw can't tell whether it uses the values a person approved: compare it with "${g.name}" in client-facts.md`;
const escaped = (x: string) => x.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
/** Whether a text names the field, or one of the CRM's flags for it. */
const names = (g: Group, text: string) => new RegExp(`(?<![\\w-])(?:${[g.field.id, g.name, ...Object.values(g.marks).flatMap((x) => [x.id, x.name])].map(escaped).join("|")})(?![\\w-])`, "i").test(text);
const ABOUT_DEALS = /\b(?:opportunit(?:y|ies)|deals?)\b/i;

/** Words that say how a deal stands. "Close Date" isn't one, however it is written. */
const tells = (text: string) => /won|lost|closed|status|stage|(?<![a-z])open(?![a-z])/i.test(text.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/close[ _-]?date/gi, ""));
/** A comparison with nothing in it but one field and plain values. Anything else (a function, a formula, a subquery, a name in quotes) isn't read. */
const DAY = String.raw`(?:today|now)\(\)(?:\s*[-+]\s*interval\s+'?\d+'?\s+(?:day|week|month|quarter|year)s?)?`;
const VALUE = String.raw`(?:-?\d+(?:\.\d+)?|"[^"\\]*"|'[^'\\]*'|true|false|${DAY})`;
const PLAIN = new RegExp(String.raw`^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*(?:(?:<=|>=|<>|!=|<|>|=)\s*${VALUE}|(?:not\s+)?(?:contains|like|ilike)\s+${VALUE}|(?:not\s+)?between\s+${VALUE}\s+and\s+${VALUE})$`, "i");

function written(x: Test): string {
  if (x.kind === "unsure") return x.text;
  if (x.kind === "in") return x.values.length === 1 ? `${x.path} = "${x.values[0]}"` : `${x.path} in (${quoted(x.values)})`;
  return x.kind === "null" ? `${x.path} is null` : `${x.path} = ${x.on}`;
}

type Touch =
  /** The field itself, compared with values or with nothing. */
  | { kind: "field" }
  | { kind: "flag"; mark: Mark }
  /** Another field that says how a deal stands, or one gw doesn't know: `what` names it. */
  | { kind: "other"; what: string }
  | { kind: "unread" };

/** What one condition has to do with the field, or null for nothing. For a stage, any deal field that says how the deal stands counts too. */
function touch(g: Group, x: Test, entity: Scope, fields: readonly FieldRef[] | undefined): Touch | null {
  const plain = x.kind === "unsure" ? PLAIN.exec(x.text.trim()) : null;
  const all = plain ? [plain[1]!] : paths(x);
  const own = all.map((p) => isField(p, entity, g.field));
  const mark = all.map((p) => markOf(g, p, entity)).find((k) => k !== null);
  if (own.some((k) => k !== false)) return own.includes(true) && (x.kind === "in" || x.kind === "null") ? { kind: "field" } : { kind: "unread" };
  if (mark) return (x.kind === "flag" || x.kind === "null") && g.marks[mark] && markField(g, mark, all[0]!, entity) ? { kind: "flag", mark } : { kind: "unread" };
  const [path = ""] = all;
  const dot = path.lastIndexOf(".");
  const of = dot < 0 ? entity : entityOf(path.slice(0, dot).split(".").at(-1)!);
  if (x.kind === "unsure" && !plain) {
    if (names(g, x.text)) return { kind: "unread" };
    return isStage(g) && (entity === "deals" || ABOUT_DEALS.test(x.text)) ? { kind: "unread" } : null;
  }
  // A signal's own field, or one of a record gw doesn't know, that is called what the field is called.
  if (of === "other" || of === null) return names(g, path.slice(dot + 1)) || (entity === "deals" && isStage(g)) ? { kind: "unread" } : null;
  if (!isStage(g) || of !== "deals") return null;
  const id = path.slice(dot + 1);
  const known = fields?.find((f) => f.id.toLowerCase() === id.toLowerCase());
  const text = `\`${written(x)}\``;
  if (tells(id) || (known && tells(known.name))) return { kind: "other", what: `"${known?.name ?? id}" (${text})` };
  if (fields ? !known : /\d|^audf_/i.test(id)) return { kind: "other", what: `a deal field gw doesn't know the name of (${text})` };
  // `outcome = "Closed Won"`: what it is compared with says how the deal stands.
  const values = x.kind === "in" ? x.values : [...x.kind === "unsure" ? x.text.matchAll(/"([^"]*)"|'([^']*)'/g) : []].map((q) => q[1] ?? q[2]!);
  return values.some((v) => /\b(?:won|lost|closed)\b/i.test(v) || g.meanings.some(([, m]) => m.values.some((y) => y.toLowerCase() === v.toLowerCase()))) ? { kind: "other", what: `"${known?.name ?? id}" (${text})` } : null;
}

/** Everything before the first condition is `count from …` or a list of plain names. */
const PLAIN_START = /^\s*(?:count|select\s+[\w.*]+(?:\s*,\s*[\w.*]+)*)\s+from\s+\w+\s+where\b/i;

/**
 * The only cuts that pass without a line: exactly one meaning's values, all of them and nothing else, in the one condition
 * that touches the field, joined with plain `and`s.
 * - `exists(stage in (…) and …)` or `not exists(…)`. For a stage it is the query's only condition on deals.
 * - For a field of the counted records themselves: `status in (…)` or `status not in (…)`.
 */
function isExact(g: Group, text: string, cut: Cut, hits: ReadonlyArray<{ test: Test }>): boolean {
  const [hit] = hits;
  if (hits.length !== 1 || hit!.test.kind !== "in" || !cut.where || !PLAIN_START.test(text)) return false;
  const { test } = hit as { test: Extract<Test, { kind: "in" }> };
  if (!g.meanings.some(([, m]) => m.values.length === new Set(test.values).size && m.values.every((v) => test.values.includes(v)))) return false;
  const top = conjuncts(cut.where).map((x) => (x.kind === "not" ? x.of : x));
  if (top.includes(test)) return !isStage(g);
  const all = existsIn(cut.where);
  const at = all.find((x) => x.of && conjuncts(x.of).includes(test));
  if (!at || !top.includes(at) || existsIn(at.of).length) return false;
  return !isStage(g) || all.filter((x) => x.entity === "deals").length === 1;
}

/** What one condition lets through, by value: only what the values themselves say, with everything else left open. */
function takes(g: Group, view: View): string {
  const now = latest(g.meanings[0]![1]);
  const said = view.tests.flatMap(({ test, mark }) => (test.kind === "in" && !mark ? test.values : []));
  const known = [...new Set([...said, ...g.meanings.flatMap(([, m]) => m.values), ...now.seen.filter((v) => v.count > 0).map((v) => v.value)])];
  const can = (v: Held) => outcome(view.of, view.entity, g.field, v);
  const list = (x: readonly string[]) => (x.length > 6 ? `${quoted(x.slice(0, 6))} and ${x.length - 6} more` : quoted(x));
  const [any, blank] = [can(null), can(BLANK)];
  const some = known.filter((v) => can(v).t);
  const none = known.filter((v) => !can(v).t);
  const verb = view.negated ? "keeps out" : "takes";
  const empty = blank.t === any.t ? "" : `records with no "${g.name}"`;
  if (!any.t) return some.length || empty ? `${verb} ${[some.length ? list(some) : "", empty].filter(Boolean).join(" and ")} only` : `${verb} nothing by its values`;
  const but = [none.length ? list(none) : "", empty && "an empty one"].filter(Boolean).join(" and ");
  const always = known.filter((v) => !can(v).f);
  if (any.f && always.length) return `${verb} ${list(always)}, and by its other conditions any other value${but ? ` but ${but}` : ""}`;
  return `${verb} any value${but ? ` but ${but}` : ""}`;
}

/**
 * What a person is told about a cut that isn't in one of the exact shapes, in one line: what its values take, what gw
 * counted for each flag it uses, and what gw can't read. `wrong`: conditions something was said to be wrong with already.
 */
function lineFor(g: Group, text: string, cut: Cut, fields: readonly FieldRef[] | undefined, wrong: ReadonlySet<Condition>): string | null {
  const all = scopes(cut).map((s) => ({ s, hits: tests(s.of).flatMap(({ test }) => { const t = touch(g, test, s.entity, fields); return t ? [{ test, t }] : []; }) })).filter((x) => x.hits.length);
  const hits = all.flatMap((x) => x.hits);
  if (!hits.length || isExact(g, text, cut, hits)) return null;
  const marks = MARKS.filter((k) => hits.some((x) => x.t.kind === "flag" && x.t.mark === k));
  const others = [...new Set(hits.flatMap((x) => (x.t.kind === "other" ? [x.t.what] : [])))];
  const unread = [...new Set(hits.flatMap((x) => (x.t.kind === "unread" ? [`\`${written(x.test)}\``] : [])))];
  const by = all.filter((x) => x.hits.some((y) => y.t.kind === "field"));
  const values = [...new Set(by.filter((x) => !wrong.has(x.s.of)).map(({ s }) => takes(g, viewOf(g, s.of, s.entity, false, s.negated))))];
  const apart = existsIn(cut.where).filter((x) => x.entity === g.field.entityType).length;
  // Joined by an `or`, or inside a `not (…)`: what its other conditions say decides too.
  const at = (c: Condition | null) => (c ? conjuncts(c).map((x) => (x.kind === "not" ? x.of : x)) : []);
  const loose = all.some(({ s, hits }) => (s.of !== cut.where && !at(cut.where).some((x) => x.kind === "exists" && x.of === s.of)) || hits.some((x) => x.t.kind === "flag" && !at(s.of).includes(x.test)));
  const parts = [
    values.length ? `${values.join("; and ")}${by.length && apart > 1 ? `, in one of ${apart} separate conditions on ${g.field.entityType}` : ""}` : "",
    ...marks.map((k) => flagSays(g, k)),
    others.length ? `it also uses ${others.join(" and ")}, which nobody compared with the approved values` : "",
    unread.length ? `it compares ${unread.join(" and ")} in a way gw doesn't read${cantTell(g)}` : "",
  ].filter(Boolean);
  if (!parts.length) return null;
  if (loose) parts.push("Its other conditions can change that, so read the whole cut");
  const flags = all.flatMap(({ s }) => tests(s.of).filter((x) => hits.some((y) => y.test === x.test && y.t.kind === "flag")).map((x) => `\`${x.negated ? "not " : ""}${written(x.test)}\``));
  const used = [...(by.length ? [`"${g.name}"`] : []), ...new Set(flags)];
  return used.length ? `cuts by ${used.join(" and ")}: ${parts.join(". ")}` : parts.join(". ").replace(/^it (?:also )?/, "");
}

/** What the play's cuts make of the client's meanings: each thing said once, with every place it is true of. */
function read(dir: string): { why: Map<string, string>; found: Finding[] } {
  const client = snapshotIn(dir);
  const found: Finding[] = [];
  const why = new Map<string, string>();
  if (!client) return { why, found };
  const cuts = cutsOf(dir);
  for (const x of groupsOf(client.meanings).flatMap((g) => cuts.flatMap((cut) => judge(g, cut, client.dealFields)))) {
    const same = found.find((y) => y.text === x.text && y.key === x.key);
    if (!same) found.push(x);
    else {
      same.certain ||= x.certain;
      if (!same.places.includes(x.places[0]!)) same.places.push(x.places[0]!);
    }
  }
  for (const { key, held } of MEANING_KINDS) {
    const line = held && client.meanings[key]?.values.length ? departure(dir, key) : null;
    if (line) why.set(key, line);
  }
  return { why, found };
}

/** Check every cut of a plan, saved segment or search against the client's approved field meanings. Only what is certain is an error. */
export function checkFieldMeanings(dir: string): string[] {
  const planned = existsSync(join(dir, "plan.md"));
  const how = (key: string) => (planned || !existsSync(join(dir, "segment.json")) && !existsSync(join(dir, "search.json"))
    ? `write this line under "## Risks", which the person approving is shown: - Departs from \`fields.${key}\`: <why this play means something else>`
    : `add "departsFrom": {"fields.${key}": "<why this play means something else>"} to ${existsSync(join(dir, "segment.json")) ? "segment.json" : "search.json"}, which the person approving is shown`);
  const { why, found } = read(dir);
  return found.flatMap((x) => (x.certain && x.key && !why.has(x.key) ? [`${said(x)}. Use it whole (\`fields.${x.key}\` in client-facts.md), or ${how(x.key)}`] : []));
}

/** The saved audiences a plan reuses by id: their cut is Clay's own filter, not a query, so a person compares it. */
function reusedLines(dir: string): string[] {
  const plan = join(dir, "plan.md");
  const client = snapshotIn(dir);
  if (!existsSync(plan) || !client) return [];
  const { meanings, dealFields = [] } = client;
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const held = MEANING_KINDS.flatMap(({ key, held: whole }) => (whole && meanings[key]?.values.length ? [meanings[key]!] : []));
  if (!held.length) return [];
  return planExistingAudienceIds(readFileSync(plan, "utf8")).flatMap((id) => {
    const audience = Object.values(facts?.audiences ?? {}).flat().find((a) => a.id === id);
    const what = `plan.md reuses ${audience ? `"${clayText(audience.name)}" (${id})` : id}`;
    if (audience?.filter === undefined || audience.filter === null) return [`${what}, and gw hasn't read its filter, so gw can't tell whether it uses the values a person approved: compare it with client-facts.md.`];
    const names = new Set(strings(audience.filter).flatMap((x) => [x, x.split(".").at(-1)!]));
    const fields = [...new Map(held.flatMap((m) => [m.field, ...(m.flag ? [m.flag] : []), ...Object.values(m.marks ?? {})]).concat(held.some((m) => m.marks || m.flag) ? dealFields.filter((x) => tells(x.name)) : []).filter((x) => names.has(x.id)).map((x) => [x.id, x.name])).values()];
    if (!fields.length) return [];
    const filter = ruleShown(summarizeAudienceFilter(audience.filter)).replaceAll("`", "");
    return [`${what}, whose filter compares ${fields.map((x) => `"${x}"`).join(" and ")} in a way gw doesn't read (${filter}), so gw can't tell whether it uses the values a person approved: compare it with client-facts.md.`];
  });
}

const strings = (x: unknown): string[] => (typeof x === "string" ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(strings) : []);

/** What the person at Gate A reads: where the play means something else on purpose, and what the check can't be sure of. */
export function meaningLines(dir: string): string[] {
  const { why, found } = read(dir);
  return [
    ...[...why].map(([key, line]) => `This play means ${labelOf(key)} differently from the client's sheet: ${line}`),
    // An uncertain one is always shown; a certain one passed only because the play says why.
    ...found.filter((x) => !x.certain || why.has(x.key!)).map((x) => `${said(x)}.`),
    ...new Set(reusedLines(dir)),
  ];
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
