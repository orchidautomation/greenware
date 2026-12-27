import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BLANK, type Condition, type Field, type Held, isField, type Outcome, outcome, readCut, type Scope, scopes, type Test, tests, testsThrough } from "./cut-query.ts";
import { flagDiffers, type Meaning, MEANING_KINDS, MEANINGS_FILE, type Meanings, MeaningsSnapshot, STAGE_KINDS } from "./field-meanings.ts";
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
 * Only what is certain is refused. A cut this can't read to the end, one that leans on the CRM's own flags, and a play
 * that means something else on purpose are lines at Gate A: a plan stuck on a valid cut costs as much as one waved
 * through. A cut by a settled field passes without a line only when it was proven to pick what a person approved.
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

const says = (key: string, m: Meaning) => `the client's ${labelOf(key)} is "${m.field.name}" = ${quoted(m.values)} (\`${m.field.id}\`)`;
const labelOf = (key: string) => MEANING_KINDS.find((k) => k.key === key)!.label.toLowerCase();
const dated = (iso: string) => iso.slice(0, 10);

/**
 * What one cut makes of the client's meanings for one field, by meaning. A cut that touches the field or the CRM's flags
 * is refused, or is a line at Gate A, or was proven to pick exactly what a person approved: never silent for any other reason.
 */
function judge(g: Group, cut: Written): Array<{ key: string; found: Finding }> {
  const held = g.meanings.filter(([key]) => MEANING_KINDS.find((k) => k.key === key)?.held);
  if (!held.length) return [];
  const out: Array<{ key: string; found: Finding }> = [];
  const add = (key: string, certain: boolean, text: string) => { out.push({ key, found: { certain: certain && cut.runs, text: `${cut.where} ${text}` } }); };
  const [first] = held[0]!;
  const unread = (how: string) => add(first, false, `${how}, so gw can't tell whether it uses the values a person approved: compare it with "${g.name}" in client-facts.md`);

  const query = readCut(cut.text);
  if (!query) {
    const names = [g.field.id, ...Object.values(g.marks).map((x) => x.id)].map((x) => x.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"));
    if (new RegExp(`(?<![\\w.])(?:\\w+\\.)*(?:${names.join("|")})(?![\\w.])`, "i").test(cut.text)) unread(`has a query that isn't complete (\`${cut.text}\`)`);
    return out;
  }

  for (const s of scopes(query)) {
    const own = viewOf(g, s.of, s.entity, false, s.negated);
    if (!own.tests.length) continue;
    const odd = own.tests.find((x) => x.unread);
    if (odd) {
      unread(`compares "${odd.mark ? (g.marks[odd.mark]?.name ?? paths(odd.test)[0]) : g.name}" in a way gw doesn't read${odd.test.kind === "unsure" ? ` (\`${odd.test.text}\`)` : ""}`);
      continue;
    }
    const views = [own, ...s.within.map((x) => viewOf(g, x.of, query.entity, true, x.negated)).filter((v) => !v.tests.some((x) => x.unread))];
    const before = out.length;
    for (const [key, m] of held) judgeMeaning(g, views, key, m, add);
    if (out.slice(before).some((x) => x.found.certain)) continue;
    const line = lineFor(g, views, latest(held[0]![1]), out.length > before);
    if (line) add(first, false, line);
  }
  return out;
}

/** What is wrong with one view for one meaning, on the counts it was approved with. */
function judgeMeaning(g: Group, views: readonly View[], key: string, m: Meaning, add: (key: string, certain: boolean, text: string) => void): void {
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
  if (miswritten.length) return miswritten.forEach((x) => add(key, !m.truncated, m.truncated ? x : `${x}, and ${settled}`));
  const unseen = strange.filter((v) => ![...stored].some((x) => alike(x, v)));
  if (unseen.length && !m.truncated) add(key, false, `cuts by ${quoted(unseen)}: ${unseen.length === 1 ? `"${unseen[0]}" is not a value` : "those are not values"} "${g.name}" held when it was read`);

  const marks = view.tests.filter((x) => x.mark);
  if (marks.some((x) => x.mark === "won")) {
    const [then, now] = [astray(view, m), astray(view, latest(m))];
    const differs = (on: Counts, values: typeof then) => flagDiffers({ ...m, ...on, seen: values }).join("; ");
    const picks = marks.some(({ test, negated, mark }) => mark === "won" && test.kind === "flag" && test.on !== negated);
    const flag = m.flag?.name;
    if (then.length && now.length) return add(key, picks, `cuts by "${flag}", which ${picks ? "doesn't pick the same deals" : "doesn't agree with it for every deal"}: ${settled}, and ${differs(m, then)}`);
    if (now.length) add(key, false, `cuts by "${flag}", which no longer picks the deals a person approved: ${settled}, and when gw read Clay again on ${dated(latest(m).asOf)}, ${differs(latest(m), now)}`);
    if (then.length) add(key, false, `cuts by "${flag}", which picks the same deals as of ${dated(latest(m).asOf)} but didn't when a person approved them: ${settled}, and on ${dated(m.asOf)}, ${differs(m, then)}`);
  }

  const known = [...new Set([...stored, ...said])];
  const can = (v: Held) => ideal(view, v);
  const named = said.filter((v) => m.values.includes(v));
  if (!marks.length && named.length && !can(null).t && known.every((v) => !can(v).t)) return add(key, true, `matches nothing: it asks one ${m.entityType === "deals" ? "deal" : "record"} for several values of "${g.name}" at once, and ${settled}`);
  // A closed flag that wasn't counted the same on every deal leaves a value open either way.
  const counted = (v: string) => !marks.some((x) => x.mark === "closed") || approvedState(g, v, m).closed !== undefined;
  if (!same(view)) {
    const rest = m.values.filter((v) => asText(can(v)) === asText(can(null)));
    const missing = rest.length && rest.length < m.values.length ? rest : m.values.filter((v) => !named.includes(v));
    return add(key, m.values.every(counted), `leaves out ${quoted(missing.length ? missing : m.values.filter((v) => asText(can(v)) !== asText(can(m.values[0]!))))}, but ${settled}`);
  }
  // "Won or lost" is two meanings, each whole: a value counts as added only when it isn't part of another whole one.
  if (!can(m.values[0]!).t || can(null).t) return;
  const added = known.filter((v) => said.includes(v) && !m.values.includes(v) && can(v).t && !unseen.includes(v) && !g.meanings.some(([, o]) => o.values.includes(v) && o.values.every((x) => can(x).t)));
  if (added.length) add(key, !view.negated, view.negated ? `leaves out records with ${quoted(added)} along with ${labelOf(key)}: ${settled}` : `counts ${quoted(added)} as ${labelOf(key)} too, but ${settled}`);
}

/** The line a cut nothing is wrong with still needs, or null when it was proven to pick exactly what a person approved. `told`: something was said about it already. */
function lineFor(g: Group, views: readonly View[], now: Counts, told: boolean): string | null {
  const values = g.meanings.map(([, m]) => m.values);
  const meant = new Set(values.flat());
  const said = views[0]!.tests.flatMap(({ test, mark }) => (test.kind === "in" && !mark ? test.values : []));
  const rest = [...new Set([...now.seen.filter((v) => v.count > 0).map((v) => v.value), ...said])].filter((v) => !meant.has(v));
  const wonValues = g.meanings.find(([key]) => key === "closed_won")?.[1].values;
  /** Closed, and in no meaning: nothing says whether those deals were won or lost. */
  const unclear = wonValues ? now.seen.filter((v) => v.count > 0 && v.closed === "all" && !g.meanings.some(([key, m]) => key !== "closed_unclear" && m.values.includes(v.value))) : [];

  const read = (view: View) => {
    const flagged = view.tests.some((x) => x.mark);
    const can = (v: Held) => ask(g, view, v, approvedState(g, v, now));
    const [any, blank] = [can(null), can(BLANK)];
    const whole = values.every((of) => new Set(of.map((v) => asText(can(v)))).size === 1);
    const out = (x: Outcome) => !x.t;
    const like = (x: Outcome) => asText(x) === asText(any);
    const firsts = values.map((of) => can(of[0]!));
    // Named values only, each meaning whole or not at all; or everything but whole meanings.
    const proven = whole && (out(any)
      ? out(blank) && (firsts.every(out) ? !flagged && rest.every((v) => out(can(v)) || (seenIn(now, v) && !unclear.some((x) => x.value === v))) : rest.every((v) => out(can(v))))
      : like(blank) && firsts.some(out) && firsts.every((x) => out(x) || like(x)) && rest.every((v) => like(can(v))));
    return { view, can, any, blank, proven };
  };
  const all = views.map(read);
  const { view, can, any, blank, proven } = all.find((x) => x.proven) ?? all[0]!;

  const marks = [...new Set(view.tests.flatMap((x) => (x.mark ? [x.mark] : [])))];
  const flags = marks.map((k) => `"${g.marks[k]?.name ?? (k === "won" ? "is_won" : "is_closed")}"`).join(" and ");
  const settled = g.meanings.filter(([key]) => (marks.length === 1 && marks[0] === "won" && wonValues ? key === "closed_won" : MEANING_KINDS.find((k) => k.key === key)!.held)).map(([key, m]) => says(key, m)).join(", and ");
  const lines: string[] = [];
  if (marks.length && proven && !told) {
    const whole = !now.truncated && !now.blank && !now.leftOut && now.seen.every((v) => v.count === 0 || marks.every((k) => (k === "won" ? wonStates(now, v.value) : v.closed && v.closed !== "mixed")));
    lines.push(whole
      ? `cuts by ${flags}, which picked the same deals as the approved values when gw last counted them (${dated(now.asOf)}): ${settled}`
      : `cuts by ${flags}, which agrees with the approved values wherever it was counted (${dated(now.asOf)}), but not every deal could be compared: ${settled}`);
  }
  if (!proven && !told) {
    const known = [...meant, ...rest];
    const by = [flags, view.tests.some((x) => !x.mark) ? `"${g.name}"` : ""].filter(Boolean).join(" and ");
    const list = (x: readonly string[]) => (x.length > 6 ? `${quoted(x.slice(0, 6))} and ${x.length - 6} more` : quoted(x));
    const [takes, some, leaves] = [known.filter((v) => can(v).t && !can(v).f), known.filter((v) => can(v).t && can(v).f), known.filter((v) => !can(v).t)];
    // Behind a `not`, what the condition takes is what the cut keeps out.
    const [take, takesIt, not] = view.negated ? ["keep out", "keeps out", "doesn't keep out"] : ["take", "takes", "leaves out"];
    const does = [
      takes.length ? `${takesIt} ${list(takes)}` : "",
      some.length ? `may ${take} ${list(some)}` : "",
      leaves.length ? `${not} ${list(leaves)}` : "",
      any.t ? `${any.f ? `may ${take}` : takesIt} any other value` : "",
      asText(blank) !== asText(any) ? `${blank.t ? takesIt : not} records with nothing there` : "",
    ].filter(Boolean);
    lines.push(`cuts by ${by} in a way that isn't exactly what a person approved${marks.length ? ` (flags counted ${dated(now.asOf)})` : ""}: it ${does.join(", ")}. On the sheet, ${settled}`);
  }
  // A cut that keeps won deals out lets these in: if they were won after all, customers are reached.
  const won = wonValues && can(wonValues[0]!);
  const keepsOut = won && (view.negated ? won.t && !any.t : !won.t && any.t);
  const through = keepsOut ? unclear.filter((v) => can(v.value).t !== won.t) : [];
  if (through.length) lines.push(`treats deals at ${through.map((v) => `"${v.value}" (${v.count})`).join(", ")} as not won: ${through.length === 1 ? "that stage is" : "those stages are"} closed, and nothing on the client's sheet says they were won or lost`);
  return lines.length ? lines.join(`. It `) : null;
}

/** Every held meaning with what the play's cuts make of it, each said once. */
function read(dir: string): Array<{ key: string; label: string; why: string | null; found: Finding[] }> {
  const meanings = meaningsIn(dir);
  if (!meanings) return [];
  const cuts = cutsOf(dir);
  const all = groupsOf(meanings).flatMap((g) => cuts.flatMap((cut) => judge(g, cut)));
  return MEANING_KINDS.flatMap(({ key, label, held }) => {
    if (!held || !meanings[key]?.values.length) return [];
    const found = all.filter((x) => x.key === key).map((x) => x.found);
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
    const fields = [...new Map(held.flatMap((m) => [m.field, ...(m.flag ? [m.flag] : []), ...Object.values(m.marks ?? {})]).filter((x) => names.has(x.id)).map((x) => [x.id, x.name])).values()];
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
