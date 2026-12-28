import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BLANK, type Condition, conjuncts, type Cut, entityOf, existsIn, type Field, type Held, isField, type Outcome, outcome, readCut, refusedByClay, type Scope, scopes, shared, type Test, tests, testsThrough } from "./cut-query.ts";
import { type DealField, labelIn, type Mapped, type Meaning, MEANING_KINDS, MEANINGS_FILE, type Meanings, MeaningsSnapshot, NOT_YES, type SeenValue, STAGE_KINDS, suspect, yesOrNo } from "./field-meanings.ts";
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
 * line only in one of a few exact shapes (`isExact`) that nothing slips through (`slips`). Every other one that touches a
 * settled field, any deal field but the few in `isPlainDeal`, or something gw can't read is a line at Gate A that says
 * what gw knows about it. Nothing here tries to prove that a cut in another shape picks the same records.
 */

/** The meanings in a play's context snapshot, or null when the client had none approved when the play started. */
export const meaningsIn = (dir: string): Meanings | null => snapshotIn(dir)?.meanings ?? null;

const inContext = (dir: string, file: string) => join(dir, ".greenware", "context", "client", file);
/** The file this play has that says what the client's fields mean. Without an approved sheet there is no client-facts.md, and a value corrected by then is only in field-meanings.json. */
const factsFile = (dir: string): string => (existsSync(inContext(dir, "client-facts.md")) ? "client-facts.md" : MEANINGS_FILE);
/** The same where nobody has said what any value means: then the field map is all there is. */
const mapFile = (dir: string, meanings: Meanings): string => (factsFile(dir) === MEANINGS_FILE && !Object.keys(meanings).length && existsSync(inContext(dir, "fields.yaml")) ? "fields.yaml" : factsFile(dir));

function snapshotIn(dir: string) {
  const p = inContext(dir, MEANINGS_FILE);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), MeaningsSnapshot, clientOfPlay(dir), MEANINGS_FILE) : null;
}

const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

interface Written {
  /** Where it is, for the message: `prereqs.json "[GREENWARE] won"`. */
  where: string;
  text: string;
  /** The play runs it. False where plan.md only talks about it: then nothing is refused, and Gate A shows it. */
  runs: boolean;
  /** Who is in it is left out of the play: the audience is one it suppresses. */
  suppresses?: boolean;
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
function queriesIn(code: string, start = QUERY_START, looks = LOOKS_LIKE_A_CUT, skip?: (code: string, at: number) => boolean): string[] {
  try {
    return strings(JSON.parse(code)).filter((x) => looks.test(x));
  } catch {}
  const starts = [...code.matchAll(start)].map((m) => m.index).filter((at) => !skip?.(code, at));
  if (!starts.length) return looks.test(code) ? [code] : [];
  return starts.map((at, i) => {
    const quote = code[at - 1];
    const rest = code.slice(at);
    if (quote === '"' || quote === "'") {
      const end = new RegExp(`(?<!\\\\)${quote}`).exec(rest);
      return (end ? rest.slice(0, end.index) : rest).replace(/\\(["'])/g, "$1");
    }
    return rest.slice(0, (starts[i + 1] ?? code.length) - at).split(STATEMENT)[0]!;
  });
}
/** What ends a query in a block. One goes on after a blank line where its `where` stands there. */
const STATEMENT = /;|\n\s*\n(?!\s*(?:where|and|or)\b)/i;

const FENCED = /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
const withoutFences = (text: string) => text.replace(FENCED, "");
/** What a section writes as code, in a block or a line. */
const codeIn = (section: string): string[] => [...[...section.matchAll(FENCED)].map((m) => m[2]!), ...[...withoutFences(section).matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!)];
/** The sections of plan.md that say what Build makes. */
const RUNS = /^## (?:Audiences|Primitives|Build steps)\b/;

function planSections(dir: string): string[] {
  const plan = join(dir, "plan.md");
  return existsSync(plan) ? readFileSync(plan, "utf8").split(/^(?=## )/m) : [];
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Every cut the play's artifacts write as a query, and the ones plan.md quotes, in a line or a block. */
function cutsOf(dir: string): Written[] {
  const cuts: Written[] = [];
  const audiences = readJson(join(dir, "prereqs.json"))?.audiences;
  if (Array.isArray(audiences)) {
    for (const a of audiences as Array<{ name?: unknown; query?: unknown; role?: unknown } | null>) if (typeof a?.query === "string") cuts.push({ where: `prereqs.json "${String(a.name ?? "an audience")}"`, text: a.query, runs: true, suppresses: a.role === "suppression" });
  }
  for (const file of ["segment.json", "search.json"]) {
    const query = readJson(join(dir, file))?.query;
    if (typeof query === "string") cuts.push({ where: file, text: query, runs: true });
  }
  const suppressed = new Set(cuts.filter((x) => x.suppresses).map((x) => oneLine(x.text)));
  for (const section of planSections(dir)) {
    for (const text of codeIn(section).flatMap((x) => queriesIn(x))) cuts.push({ where: "plan.md", text, runs: RUNS.test(section), suppresses: suppressed.has(oneLine(text)) });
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
  short?: string;
  /** It goes on from the first line about the same cut and field: Gate A has it after every first line. */
  more?: boolean;
  /** The field it cuts by is blank on most records: said once for all of a play's cuts. */
  blank?: string;
}
const said = ({ places: [first, ...rest], text }: Pick<Finding, "places" | "text">) => `${first}${rest.length ? ` (also ${rest.length > 3 ? `${rest.slice(0, 2).join(", ")} and ${rest.length - 2} more` : rest.join(", ")})` : ""} ${text}`;

/** What a person can read at a glance. A cut with more to say gets another line, and nothing is dropped. */
const WORDS = 36;
const wordsIn = (text: string) => text.split(/\s+/).filter(Boolean).length;
/** What the query itself says, cut short where it is long. */
const clipped = (text: string, words = 12) => (wordsIn(text) > words ? `${text.split(/\s+/).slice(0, words).join(" ")} …` : text);
/** Values listed in a line. */
const LISTED = 5;
const n = (x: number) => x.toLocaleString("en-US");

/**
 * A list as the lines it takes, five to a line. A long one names everything a person must see (`must`) however small, then
 * the largest of the rest up to five, and ends with how many records are behind the others and the command that lists them.
 */
function few<T>(g: Group, all: readonly T[], one: (x: T) => string, size: (x: T) => number, must: (x: T) => boolean, what = ""): string[] {
  const by = all.length > LISTED ? [...all].sort((a, b) => size(b) - size(a)) : all;
  const first = all.length > LISTED ? by.filter(must) : all;
  const rest = all.length > LISTED ? by.filter((x) => !must(x)) : [];
  const room = Math.max(0, LISTED - first.length);
  const left = rest.slice(room);
  const lines: string[][] = [];
  for (const x of [...first, ...rest.slice(0, room)].map(one)) {
    const last = lines.at(-1);
    if (last && last.length < LISTED && wordsIn([...last, x].join(" ")) <= 20) last.push(x);
    else lines.push([x]);
  }
  const hidden = left.reduce((sum, x) => sum + size(x), 0);
  const [single, many] = NOUN[g.field.entityType];
  const tail = left.length ? ` and ${left.length} more${what}${hidden ? `, ${n(hidden)} ${hidden === 1 ? single : many}` : ""}: \`${g.command}\`` : "";
  return lines.map((x, i) => `${x.join(", ")}${i === lines.length - 1 ? tail : ""}`);
}
const countOf = (g: Group, v: string) => seenIn(latest(g.meanings[0]![1]), v)?.count ?? 0;
/** A value nobody may miss: one a person approved as won, a customer or not to contact, one marked won, or one that reads like any of them. */
function risky(g: Group, v: string): boolean {
  const key = g.meanings.find(([, m]) => m.values.includes(v))?.[0];
  if (key && ["closed_won", "customer_value", "do_not_contact_value"].includes(key)) return true;
  return !!seenIn(latest(g.meanings[0]![1]), v)?.wonYes || (!key && g.meanings.some(([k]) => suspect(k, v)));
}
/** Values by name, as the lines they take. */
const byName = (g: Group, values: readonly string[], must: (v: string) => boolean = (v) => risky(g, v)) => few(g, values, (v) => (g.yesNo ? yesOrNo(v) : `"${v}"`), (v) => countOf(g, v), must);
/** The same inside a sentence, for values that are all of one meaning the sentence names. */
const valued = (g: Group, values: readonly string[]) => byName(g, values, () => false).join(", ");

const alike = (a: string, b: string) => a !== b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** A client's meanings that are values of one field, read together: a cut by a stage is about won, lost and open at once. */
interface Group {
  field: Field;
  name: string;
  meanings: Array<readonly [key: string, m: Meaning]>;
  /** The CRM's own won and closed flags, where the workspace has them. */
  marks: Partial<Record<Mark, { id: string; name: string }>>;
  /** A yes/no field: the approved value is "true" or "false", and its conditions are read as values (`asValues`). */
  yesNo?: boolean;
  /** What lists every value with its count. */
  command: string;
  /** The file in this play that says what the field means. */
  file: string;
}
type Mark = "won" | "closed";
const MARKS: readonly Mark[] = ["won", "closed"];
type Counts = Pick<Meaning, "seen" | "truncated" | "blank" | "leftOut" | "asOf">;
/** What gw counted: when a person approved it, and since then, when it read Clay again. */
const latest = (m: Meaning & { counted?: Counts }): Counts => m.counted ?? m;

function groupsOf(meanings: Meanings, command: string, file: string): Group[] {
  const groups = new Map<string, Group>();
  for (const [key, m] of Object.entries(meanings)) {
    if (!m.values.length) continue;
    const id = `${m.entityType}:${m.field.id}${m.yesNo ? `:${key}` : ""}`;
    const g = groups.get(id) ?? { field: { entityType: m.entityType, id: m.field.id }, name: m.field.name, meanings: [], marks: {}, command, file, ...(m.yesNo ? { yesNo: true } : {}) };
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

/**
 * A yes/no field's conditions as the approved value or anything but it, so that every rule about values holds for it.
 * Clay answers a stored no and an empty field alike, so `is_null` is `= false` and `is_not_null` is `= true` (ORCHID-798).
 * A comparison with something else (`= 1`, `= "Yes"`, a name alone) isn't one gw reads.
 */
function asValues(g: Group, c: Condition, entity: Scope): Condition {
  if (c.kind === "and" || c.kind === "or") return { kind: c.kind, of: c.of.map((x) => asValues(g, x, entity)) };
  if (c.kind === "not") return { kind: "not", of: asValues(g, c.of, entity) };
  if (c.kind === "exists") return c.of ? { ...c, of: asValues(g, c.of, c.entity) } : c;
  if (c.kind === "unsure" || isField(c.path, entity, g.field) === false) return c;
  if (c.kind === "in" || (c.kind === "flag" && c.bare)) return { kind: "unsure", paths: [c.path], text: c.kind === "in" ? written(c) : c.path };
  const [approved] = g.meanings[0]![1].values;
  const on = c.kind === "flag" && c.on;
  const is: Test = { kind: "in", path: c.path, values: [approved!], as: c.kind === "null" ? written(c) : `${c.path} = ${c.on}` };
  return String(on) === approved ? is : { kind: "not", of: is };
}

/**
 * The conditions that ask whether a yes/no field, or one of the CRM's own flags, is filled in. Clay's search has no answer
 * to that: `is_null` counts everybody who isn't a yes. One joined by `or` with "not yes" asks for no more than Clay gives.
 */
function asksIfFilledIn(g: Group, cut: Cut): string[] {
  const isFlag = (x: Test, entity: Scope) => paths(x).some((p) => (g.yesNo && isField(p, entity, g.field)) || MARKS.some((k) => g.marks[k] && isField(p, entity, { entityType: g.field.entityType, id: g.marks[k]!.id })));
  const walk = (c: Condition, entity: Scope): string[] => {
    if (c.kind === "exists") return c.of ? walk(c.of, c.entity) : [];
    if (c.kind === "not") return walk(c.of, entity);
    if (c.kind === "or") {
      const notYes = c.of.flatMap((x) => (x.kind === "flag" && !x.on && !x.bare ? [x.path] : x.kind === "not" && x.of.kind === "flag" && x.of.on && !x.of.bare ? [x.of.path] : []));
      return c.of.flatMap((x) => (x.kind === "null" && notYes.includes(x.path) ? [] : walk(x, entity)));
    }
    if (c.kind === "and") return c.of.flatMap((x) => walk(x, entity));
    return c.kind === "null" && isFlag(c, entity) ? [`\`${written(c)}\``] : [];
  };
  return cut.where ? [...new Set(walk(cut.where, cut.entity))] : [];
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
type State = Partial<Record<Mark, boolean>>;

/** What a view makes of a record with this value, its flags as given; a flag that isn't given may be anything. */
function ask(g: Group, view: View, value: Held, state: State): Outcome {
  const flags = MARKS.flatMap((k) => (state[k] === undefined || !g.marks[k] ? [] : [{ entityType: g.field.entityType, id: g.marks[k]!.id, on: state[k]! }]));
  return outcome(view.of, view.entity, g.field, value, view.through, flags);
}

const seenIn = (counts: Counts, value: Held) => counts.seen.find((v) => v.value === value);
/** The states the won flag was counted in on deals that hold this value. Undefined: it wasn't counted there. */
function wonStates(counts: Counts, value: string): boolean[] | undefined {
  const v = seenIn(counts, value);
  if (!v || v.wonYes === undefined || v.wonNo === undefined) return undefined;
  return [...(v.wonYes ? [true] : []), ...(v.wonYes < v.count ? [false] : [])];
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

/** How a flag reads on the deals at one stage; `no` is no or not filled in. Null: gw didn't count it there. */
interface Reads { yes: number; no: number; of: number }
function readsAt(counts: Counts, mark: Mark, value: string): Reads | null {
  const v = seenIn(counts, value);
  const [yes, no] = mark === "won" ? [v?.wonYes, v?.wonNo] : [v?.closedYes, v?.closedNo];
  if (!v) return null;
  if (yes !== undefined && no !== undefined) return { yes, no: Math.max(0, v.count - yes), of: v.count };
  const all = v[mark];
  return all === "all" ? { yes: v.count, no: 0, of: v.count } : all === "none" ? { yes: 0, no: v.count, of: v.count } : null;
}

/**
 * What gw counted for one of the CRM's flags, whatever the cut does with it: always the latest count, with the stages
 * where it differs from what a person approved, and whether that changed since. `also`: stages to name in any case.
 * `told`: stages the line has named already. The first is the sentence, and each other one more of its stages.
 */
function flagSays(g: Group, mark: Mark, told: ReadonlySet<string> = new Set(), also: readonly string[] = []): string[] {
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
  let since = false;
  const differs: Array<{ value: string; count: number; is: Reads | null }> = [];
  const moved: string[] = [];
  for (const v of now.seen.filter((x: SeenValue) => x.count > 0)) {
    const is = readsAt(now, mark, v.value);
    const was = again ? readsAt(m, mark, v.value) : null;
    const kind = (x: Reads | null) => (!x ? "not counted" : x.yes === x.of ? "on" : x.no === x.of ? "off" : `${x.yes}/${x.no}`);
    const changed = again && (was || !is || !seenIn(m, v.value)) && kind(was) !== kind(is);
    if (!is) all = false;
    const on = meant(v.value);
    if (is ? (on === null ? is.yes > 0 : on ? is.yes !== is.of : is.no !== is.of) : also.includes(v.value) || was) { differs.push({ value: v.value, count: v.count, is }); since ||= changed; }
    else if (is && changed && was) moved.push(v.value);
  }
  const approved = mark === "won" ? "the client's closed-won deals" : "the deals approved as won or lost";
  if (again && now.truncated && !now.seen.some((v) => v.count > 0)) return [`whether ${name} fits ${approved} hasn't been counted in this Clay workspace yet`];
  const partly = all ? "" : ". Not every deal could be compared";
  if (!differs.length) return [`${name} fitted ${all ? "exactly " : ""}${approved} (counted ${dated(now.asOf)})${moved.length ? `, but ${valued(g, moved)} changed since approval` : ""}${partly}`];
  const fresh = differs.filter((x) => !told.has(x.value));
  const how = ({ value, count, is }: (typeof differs)[number], unit = "") => (is ? `${is.yes === is.of && differs.length > 1 ? is.of : `${is.yes} of ${is.of}`} "${value}"${unit}` : `"${value}"${unit} (${count}, not counted)`);
  let units = 0;
  const [list = "", ...others] = few(g, fresh, (x) => how(x, units++ ? "" : " deals"), (x) => x.count, (x) => risky(g, x.value), fresh.length - LISTED === 1 ? " stage" : " stages");
  return [`${name} doesn't fit ${approved} (counted ${dated(now.asOf)})${fresh.length ? `: on for ${list}` : ""}${fresh.length < differs.length ? `${fresh.length ? " and" : ":"} the stages above` : ""}${since ? ", changed since approval" : ""}${partly}`, ...others.map((x) => `${name} is on for ${x}`)];
}

/** Whose a meaning is, as the client's own: "the client's current customers". */
const PEOPLE_OF: Record<string, string> = { customer_value: "current customers", do_not_contact_value: "do-not-contact people" };
const theirs = (key: string) => PEOPLE_OF[key] ?? labelIn(key);
const says = (g: Group, key: string, m: Meaning) => `the client's ${theirs(key)} ${PEOPLE_OF[key] ? "have" : "is"} "${m.field.name}" = ${valued(g, m.values)} (\`${m.field.id}\`)`;
const dated = (iso: string) => iso.slice(0, 10);

/** What the lines about one client's cuts are made from. */
interface Client {
  groups: readonly Group[];
  /** The fields the client's map names for a meaning, whether or not anybody approved values of it. */
  mapped: readonly Field[];
  dealFields: readonly DealField[] | undefined;
}

/** `short`: what Gate A says, where a refusal also gives the values to use. */
type Add = (key: string | null, certain: boolean, text: string, short?: string) => void;

/** What one cut makes of the client's meanings for one field: what is certainly wrong, then what a person should know. */
function judge(g: Group, cut: Written, client: Client): Finding[] {
  const out: Finding[] = [];
  const add: Add = (key, certain, text, short) => { out.push({ key, certain: certain && cut.runs, places: [cut.where], text, short }); };
  const parsed = readCut(cut.text);
  if (!parsed) {
    if (names(g, cut.text) || (isStage(g) && ABOUT_DEALS.test(cut.text))) add(null, false, `has a query that isn't complete (\`${clipped(cut.text)}\`)${cantTell(g)}`);
    return out;
  }
  const query = parsed.where ? { ...parsed, where: shared(g.yesNo ? asValues(g, parsed.where, parsed.entity) : parsed.where) } : parsed;
  const held = g.meanings.filter(([key]) => MEANING_KINDS.find((k) => k.key === key)?.held);
  const wrong = new Set<Condition>();
  for (const s of scopes(query)) {
    const own = viewOf(g, s.of, s.entity, false, s.negated);
    if (!own.tests.length || own.tests.some((x) => x.unread)) continue;
    const views = [own, ...s.within.map((x) => viewOf(g, x.of, query.entity, true, x.negated)).filter((v) => !v.tests.some((x) => x.unread))];
    for (const [key, m] of held) if (judgeMeaning(g, views, key, m, add)) wrong.add(s.of);
    // "takes "Nope" only" adds nothing to "that is not a value".
    const [m] = g.meanings.map(([, x]) => x);
    const all = saidIn(own);
    if (!m!.truncated && all.length && !ask(g, own, null, {}).t && all.every((v) => !seenIn(m!, v) && !g.meanings.some(([, x]) => x.values.includes(v)))) wrong.add(s.of);
  }
  const filled = asksIfFilledIn(g, parsed);
  if (filled.length) {
    const why = `asks with ${filled.join(" and ")} whether a yes/no field is filled in, which Clay can't tell: is_null counts everybody who is ${NOT_YES}, and is_not_null only the yes. Only = true is a safe test`;
    // `opted_out = false and opted_out is_not_null` is refused as matching nothing, and this is the reason.
    const refused = out.find((x) => x.certain);
    if (refused) refused.text += `. It ${why}`;
    add(null, false, why);
  }
  const { lines, blank } = linesFor(g, cut, query, client, wrong);
  for (const [i, text] of lines.entries()) out.push({ key: null, certain: false, places: [cut.where], text, ...(i ? { more: true } : {}) });
  if (blank) out.push({ key: null, certain: false, places: [cut.where], text: "", blank });
  return out;
}

/** What is certainly wrong with one view for one meaning, on the counts it was approved with. Whether something is. */
function judgeMeaning(g: Group, views: readonly View[], key: string, m: Meaning, add: Add): boolean {
  const refuse = (text: string, tail = "", short = text) => { add(key, true, text + tail, short); return true; };
  const settled = says(g, key, m);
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
    for (const x of miswritten) add(key, !m.truncated, m.truncated ? x : `${x}, and ${settled}`, x);
    return !m.truncated;
  }
  const unseen = strange.filter((v) => ![...stored].some((x) => alike(x, v)));
  if (unseen.length && !m.truncated) add(null, false, `cuts by ${valued(g, unseen)}: ${unseen.length === 1 ? `"${unseen[0]}" is not a value` : "those are not values"} "${g.name}" held when it was read`);

  const marks = view.tests.filter((x) => x.mark);
  if (marks.some((x) => x.mark === "won")) {
    const [then, now] = [astray(view, m), astray(view, latest(m))];
    const picks = marks.some(({ test, negated, mark }) => mark === "won" && test.kind === "flag" && test.on !== negated);
    // Where the two counts disagree, or it leaves deals out, the cut's own line gives the counts.
    if (then.length && now.length) return picks && refuse(`cuts by "${m.flag!.name}", which doesn't pick the same deals: ${settled}, and ${flagSays(g, "won", new Set(), now.map((v) => v.value)).join(". ")}`, "", `cuts by "${m.flag!.name}": ${flagSays(g, "won", new Set(), now.map((v) => v.value)).join(". ")}`);
  }

  const known = [...new Set([...stored, ...said])];
  const can = (v: Held) => ideal(view, v);
  const named = said.filter((v) => m.values.includes(v));
  if (!marks.length && named.length && !can(null).t && known.every((v) => !can(v).t)) return refuse(`matches nothing: it asks one ${m.entityType === "deals" ? "deal" : "record"} for several values of "${g.name}" at once`, `, and ${settled}`);
  // A closed flag that wasn't counted the same on every deal leaves a value open either way.
  const counted = (v: string) => !marks.some((x) => x.mark === "closed") || approvedState(g, v, m).closed !== undefined;
  if (!same(view)) {
    const rest = m.values.filter((v) => asText(can(v)) === asText(can(null)));
    const missing = rest.length && rest.length < m.values.length ? rest : m.values.filter((v) => !named.includes(v));
    return m.values.every(counted) && refuse(`leaves out ${valued(g, missing.length ? missing : m.values.filter((v) => asText(can(v)) !== asText(can(m.values[0]!))))}`, `, but ${settled}`, `leaves out ${valued(g, missing.length ? missing : m.values.filter((v) => asText(can(v)) !== asText(can(m.values[0]!))))}, part of the client's ${theirs(key)}`);
  }
  // "Won or lost" is two meanings, each whole: a value counts as added only when it isn't part of another whole one.
  if (!can(m.values[0]!).t || can(null).t || view.negated) return false;
  const added = known.filter((v) => said.includes(v) && !m.values.includes(v) && can(v).t && !unseen.includes(v) && !g.meanings.some(([, o]) => o.values.includes(v) && o.values.every((x) => can(x).t)));
  return added.length > 0 && refuse(`counts ${byName(g, added).join(", ")} as ${labelIn(key)} too`, `, but ${settled}`);
}

type Other = Test | Extract<Condition, { kind: "exists" }>;
/** The most other conditions that are tried in every combination. Past it, those that stand together count as one. */
const MOST = 10;

/** Who the whole cut lets in, for a record that meets one condition or doesn't, however the cut's other conditions come out. */
interface Reader {
  /** Its other conditions, each once: those beside the field's own, and those around an `exists`. */
  others: string[];
  /** One entry for every way they can come out: bit `k` of its place says how the `k`th does. */
  ways: ReadonlyArray<ReadonlySet<string>>;
  /** Whether a record with this value gets into the play. `state`: the CRM's flags on it, which otherwise count as other conditions. */
  lets: (value: Held, way: ReadonlySet<string>, state?: State) => boolean;
  /** How the condition itself can come out for this value. Two conditions that exclude each other are never both true. */
  can: (value: Held) => Outcome;
}

/** The whole cut, and the condition in it that is read. */
interface Read {
  whole: Condition;
  of: Condition;
}
/** Whether an `exists` holds that condition, itself or deeper. */
const holdsIt = (c: Extract<Condition, { kind: "exists" }>, of: Condition): boolean => !!c.of && (c.of === of || existsIn(c.of).some((x) => x.of === of));

/** The same cut with each run of `and`s or `or`s that says nothing about the field or a flag made into one. */
function shorter(view: View, { whole, of }: Read): Read {
  const about = (c: Condition): boolean => (c.kind === "and" || c.kind === "or" ? c.of.some(about) : c.kind === "not" ? about(c.of) : c.kind === "exists" ? holdsIt(c, of) : view.tests.some((x) => x.test === c));
  let count = 0;
  let body = of;
  const done = new Map<Condition, Condition>();
  const walk = (c: Condition): Condition => {
    const made = done.get(c) ?? make(c);
    done.set(c, made);
    if (c === of) body = made;
    return made;
  };
  const make = (c: Condition): Condition => {
    if (!about(c)) return { kind: "unsure", paths: [], text: `its other conditions${count++ ? ` (${count})` : ""}` };
    if (c.kind === "not") return { kind: "not", of: walk(c.of) };
    if (c.kind === "exists") return { ...c, of: walk(c.of!) };
    if (c.kind !== "and" && c.kind !== "or") return c;
    const rest = c.of.filter((x) => !about(x));
    return { kind: c.kind, of: [...c.of.filter(about).map(walk), ...(rest.length ? [walk(rest[0]!)] : [])] };
  };
  const cut = walk(whole);
  return { whole: cut, of: body };
}

/** Null: there are too many other conditions to try. */
function reader(g: Group, view: View, suppresses: boolean, cut: Read, again = false): Reader | null {
  const nameOf = (c: Other) => (c.kind === "exists" ? `a condition on its ${c.entity === "other" || c.entity === null ? "related records" : c.entity}` : (c.kind === "unsure" && !c.paths.length ? c.text : `\`${written(c)}\``));
  const own = new Set<Condition>(tests(cut.of).map((x) => x.test));
  // Two that read alike are one condition, except for whose field it is and for what is inside an `exists`, which the name doesn't say.
  const ids = new Map<Condition, string>();
  const called = new Map<string, string>();
  const name = (c: Other, apart: number | string) => {
    // `industry is not null` and `industry is null` are one condition, called what the query has first.
    const id = `${nameOf({ ...c, said: undefined } as Other)}\u0000${apart}`;
    ids.set(c, id);
    if (!called.has(id)) called.set(id, nameOf(c));
  };
  const collect = (c: Condition, deep: number): void => {
    if (c.kind === "and" || c.kind === "or") for (const x of c.of) collect(x, deep);
    else if (c.kind === "not") collect(c.of, deep);
    else if (c.kind === "exists" && holdsIt(c, cut.of)) collect(c.of!, deep + 1);
    else if (c.kind === "exists") { if (!ids.has(c)) name(c, ids.size); }
    else if (!own.has(c) || !isField(c.kind === "unsure" ? "" : c.path, view.entity, g.field)) name(c, `of ${deep}`);
  };
  collect(cut.whole, 0);
  const others = [...new Set(ids.values())];
  if (others.length > MOST) return again ? null : reader(g, view, suppresses, shorter(view, cut), true);
  const ways = Array.from({ length: 2 ** others.length }, (_, i) => new Set(others.filter((_, k) => i & (1 << k))));
  const holds = (c: Condition, value: Held, way: ReadonlySet<string>, state: State): boolean => {
    if (c.kind === "and") return c.of.every((x) => holds(x, value, way, state));
    if (c.kind === "or") return c.of.some((x) => holds(x, value, way, state));
    if (c.kind === "not") return !holds(c.of, value, way, state);
    const id = ids.get(c);
    if (id === undefined) return c.kind === "exists" ? holds(c.of!, value, way, state) : c.kind === "in" ? typeof value === "string" && c.values.includes(value) : c.kind === "null" && value === BLANK;
    const mark = own.has(c) && (c.kind === "flag" || c.kind === "null") ? markOf(g, c.path, view.entity) : null;
    const is = mark ? state[mark] : undefined;
    return is === undefined ? way.has(id) : c.kind === "flag" ? is === c.on : !is;
  };
  return {
    others: others.map((x) => called.get(x)!),
    ways,
    lets: (value, way, state = {}) => holds(cut.whole, value, way, state) !== suppresses,
    can: (value) => { const all = ways.map((way) => holds(cut.of, value, way, {})); return { t: all.includes(true), f: all.includes(false) }; },
  };
}

const saidIn = (view: View): string[] => view.tests.flatMap(({ test, mark }) => (test.kind === "in" && !mark ? test.values : []));
const NOUN = { people: ["person", "people"], companies: ["company", "companies"], deals: ["deal", "deals"] } as const;

/** How the CRM's flags read on a record with this value, if they say what a person approved. */
function settledState(g: Group, v: Held, now: Counts): State {
  const key = g.meanings.find(([, x]) => typeof v === "string" && x.values.includes(v))?.[0];
  return { ...approvedState(g, v, now), ...(isStage(g) && (key === "closed_won" || key === "closed_lost" || key === "open_deal") ? { closed: key !== "open_deal" } : {}) };
}

/**
 * The values the cut keeps out only where its other conditions say so too, so that some records with them get in, and the
 * conditions that decide it.
 */
function inPart(g: Group, view: View, read: Reader, suppresses: boolean): { values: string[]; by: string[] } {
  const approved = g.meanings.flatMap(([, m]) => m.values);
  const keepsOut = view.negated !== suppresses;
  const now = latest(g.meanings[0]![1]);
  const beside: Held[] = [null, ...(keepsOut ? approved : [])];
  const by = new Set<number>();
  /** A flag that reads the same on every record with this value. Any other is a condition like the rest. */
  const counted = (v: Held): State => Object.fromEntries(MARKS.flatMap((k) => { const is = typeof v === "string" ? readsAt(now, k, v) : null; return is?.of && (is.yes === is.of || is.no === is.of) ? [[k, is.yes === is.of]] : []; }));
  // Its flags as gw counted them, and as they read if they say what was approved: `is_won = true` keeps won deals out by itself.
  const kinds: Array<(v: Held) => State> = [counted, ...(view.tests.some((x) => x.mark) ? [(v: Held) => settledState(g, v, now)] : [])];
  const values = [...new Set([...saidIn(view), ...(keepsOut ? approved : [])])].filter((v) => kinds.some((state) => {
    const own = state(v);
    const lets = read.ways.map((way) => read.lets(v, way, own));
    // A flag that is open here is open on what it is compared with too.
    const others = beside.map((y) => [y, Object.fromEntries(Object.entries(state(y)).filter(([k]) => k in own)) as State] as const);
    const kept = lets.map((x, i) => !x && others.some(([y, is]) => read.lets(y, read.ways[i]!, is)));
    if (!lets.includes(true) || !kept.includes(true)) return false;
    read.others.forEach((_, k) => { if (kept.some((x, i) => x && lets[i ^ (1 << k)])) by.add(k); });
    return true;
  }));
  const decide = read.others.filter((_, k) => by.has(k));
  return { values, by: values.length && !decide.length ? read.others : decide };
}

/**
 * Who gets past a condition that keeps an approved meaning out, or in though a person approved not to contact them: values
 * nobody gave a meaning, values gw can't list, and on a field that is mostly blank, the blank ones. True of the exact shapes too, so each is a line.
 */
function slips(g: Group, view: View, read: Reader, part: readonly string[]): { past: string[]; blank: string; told: string[] } {
  const m = g.meanings[0]![1];
  const now = latest(m);
  const [one, many] = NOUN[g.field.entityType];
  const byValue = view.tests.some((x) => !x.mark);
  // Where only the won flag decides, only won deals are kept out. What the closed flag is on for is in its own words.
  const approved = g.meanings.flatMap(([key, x]) => (key === "closed_unclear" || (!byValue && key !== "closed_won") ? [] : x.values));
  const gets = (v: Held, states: State[]) => read.ways.some((way) => states.some((x) => read.lets(v, way, x)) && approved.some((a) => !read.lets(a, way, settledState(g, a, now))));
  const settled = (v: string) => (isStage(g) ? g.meanings.some(([key, x]) => key !== "closed_unclear" && x.values.includes(v)) : m.values.includes(v) || !!seenIn(m, v));
  const said = new Set(saidIn(view));
  const states = (v: SeenValue): State[] => {
    const won = wonStates(now, v.value) ?? [true, false];
    const c = readsAt(now, "closed", v.value);
    const closed = c ? [...(c.yes ? [true] : []), ...(c.yes < c.of ? [false] : [])] : [true, false];
    return won.flatMap((w) => closed.map((x): State => ({ won: w, closed: x })));
  };
  const unsaid = now.seen.filter((v) => v.count > 0 && !settled(v.value) && !said.has(v.value) && (byValue || v.closed !== "none") && gets(v.value, states(v)));
  const long = unsaid.length > LISTED;
  // Two or more with every deal marked won are said together, so "all marked won" is there once.
  const allWon = unsaid.filter((v) => v.wonYes && v.wonYes === v.count);
  const won = allWon.length > 1 ? allWon : [];
  const how = (v: SeenValue) => `"${v.value}" (${n(v.count)}${long ? "" : ` ${v.count === 1 ? one : many}`}${v.wonYes && !won.includes(v) ? `, ${v.wonYes === v.count ? "all" : n(v.wonYes)} ${long ? "" : "marked "}won` : ""})`;
  const wons = few(g, won, how, (v) => v.count, () => true);
  const others = few(g, unsaid.filter((v) => !won.includes(v)), how, (v) => v.count, (v) => risky(g, v.value));
  const kinds = `${unsaid.length} ${isStage(g) ? "stages nobody called won, lost or open" : "values nobody gave a meaning"}`;
  const other = gets(null, [{ won: false, closed: false }]);
  const total = now.seen.reduce((sum, v) => sum + v.count, 0) + now.blank + (now.leftOut ?? 0);
  const notIn = g.yesNo || view.negated ? [] : view.tests.filter((x) => x.negated && x.test.kind === "in" && !x.mark);
  // An audience a play reaches, not one it leaves out: whom a person approved not to contact shouldn't be in it.
  const blocked = g.meanings.find(([key]) => key === "do_not_contact_value")?.[1].values.filter((v) => !part.includes(v) && read.ways.some((way) => read.lets(v, way)) && read.ways.every((way) => read.lets(v, way) || !read.lets(null, way))) ?? [];
  const [whom, ...more] = g.yesNo ? [] : byName(g, blocked);
  const past = [
    blocked.length ? `lets in ${many} a person approved as do not contact${whom ? ` (${whom})` : ""}` : "",
    ...more.map((x) => `lets in do-not-contact ${x}`),
    !unsaid.length ? "" : long
      ? `lets in ${kinds}${wons.length ? `. ${won.length === unsaid.length ? "They are" : `${won.length} are`} all marked won: ${wons[0]}` : `: ${others[0]}`}`
      : `lets in ${[wons.length ? `${wons.join(", ")}, all marked won` : "", others.join(", ")].filter(Boolean).join(", and ")}: nobody has said ${isStage(g) ? `whether ${unsaid.length === 1 ? "that is" : "those are"} won, lost or open` : `what ${unsaid.length === 1 ? "that value means" : "those values mean"}`}`,
    ...(long ? [...wons.slice(1).map((x) => `more of those marked won: ${x}`), ...others.slice(wons.length ? 0 : 1).map((x) => `lets in ${x}`)] : []),
    byValue && other && now.truncated ? `lets in every value of "${g.name}" that gw didn't read, whatever it means` : "",
    byValue && other && now.leftOut ? `lets in ${n(now.leftOut)} ${now.leftOut === 1 ? one : many} whose "${g.name}" gw can't show` : "",
  ].filter(Boolean);
  return { past, told: [...(g.yesNo ? [] : blocked), ...unsaid.map((v) => v.value)], blank: notIn.length && now.blank * 2 > total ? `"${g.name}", blank for ${n(now.blank)} of ${n(total)} ${many}` : "" };
}

const isStage = (g: Group) => g.meanings.some(([key]) => STAGE_KINDS.includes(key));
const cantTell = (g: Group) => `, so gw can't tell whether it uses the approved values: see "${g.name}" in ${g.file}`;
const escaped = (x: string) => x.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
/** Whether a text names the field, or one of the CRM's flags for it. */
const names = (g: Group, text: string) => new RegExp(`(?<![\\w-])(?:${[g.field.id, g.name, ...Object.values(g.marks).flatMap((x) => [x.id, x.name])].map(escaped).join("|")})(?![\\w-])`, "i").test(text);
const ABOUT_DEALS = /\b(?:opportunit(?:y|ies)|deals?)\b/i;

/** The deal fields that say nothing about how a deal stands, by the id Clay or a CRM gives them and what they hold. Any other one is named. */
const PLAIN_DEAL: ReadonlyArray<readonly [id: RegExp, type: RegExp]> = [
  [/^(?:close_?date|created?_?(?:date|at))$/i, /date|time/i],
  [/^amount$/i, /number|numeric|currency|decimal|integer|float/i],
  [/^(?:hubspot_)?owner(?:_?(?:id|email|name))?$/i, /./],
];
function isPlainDeal(id: string, fields: readonly DealField[] | undefined): boolean {
  const known = fields?.find((f) => f.id.toLowerCase() === id.toLowerCase());
  const type = known?.dataType && known.dataType !== "unknown" ? known.dataType : null;
  return PLAIN_DEAL.some(([is, holds]) => is.test(id) && (type === null || holds.test(type)));
}
/** A comparison with nothing in it but one field and plain values. Anything else (a function, a formula, a subquery, a name in quotes) isn't read. */
const DAY = String.raw`(?:today|now)\(\)(?:\s*[-+]\s*interval\s+'?\d+'?\s+(?:day|week|month|quarter|year)s?)?`;
const VALUE = String.raw`(?:-?\d+(?:\.\d+)?|"[^"\\]*"|'[^'\\]*'|true|false|${DAY})`;
const PLAIN = new RegExp(String.raw`^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*(?:(?:<=|>=|<>|!=|<|>|=)\s*${VALUE}|(?:not\s+)?(?:contains|like|ilike)\s+${VALUE}|(?:not\s+)?between\s+${VALUE}\s+and\s+${VALUE})$`, "i");

function written(x: Test): string {
  if (x.said) return x.said;
  if (x.kind === "unsure") return x.text;
  if (x.kind === "in") return x.as ? x.as : x.values.length === 1 ? `${x.path} = "${x.values[0]}"` : `${x.path} in (${quoted(x.values)})`;
  return x.kind === "null" ? (x.as ?? `${x.path} is_null`) : `${x.path} = ${x.on}`;
}

/** The same with a "not" where the query has one that the comparison itself doesn't say. */
const asAsked = (x: Test, negated: boolean, words = Infinity) => `${x.kind !== "unsure" && negated !== !!x.said ? "not " : ""}${clipped(written(x), words)}`;

type Touch =
  /** The field itself, compared with values or with nothing. */
  | { kind: "field" }
  | { kind: "flag"; mark: Mark }
  /** Another field that may say the same or more, named by `what`. `meant`: it has an approved meaning of its own. */
  | { kind: "other"; what: string; meant?: boolean }
  | { kind: "unread" };

/** What a condition compares with, as text. */
const comparedWith = (x: Test): string[] => (x.kind === "in" ? x.values : [...x.kind === "unsure" ? x.text.matchAll(/"([^"]*)"|'([^']*)'/g) : []].map((q) => q[1] ?? q[2]!));
/** A value that says something by itself: "Closed Won", not "Yes" or 1. */
const TELLING = /^(?!(?:yes|no|y|n|true|false|on|off)$)(?=.*\p{L})/iu;
/** "Closed Won", "closed_won" and "closedwon" are one value. */
const plainly = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** Fields that hold a job or a trade, where part of a word says nothing about a deal (`title like "%Customer%"`). */
const TRADE = /^(?:job_?)?title$|^(?:department|seniority|industry)$/i;

/** Whether a condition on another field asks for something a person approved: one of the values, a pattern that finds one, or a deal's outcome in a word. */
function asksFor(g: Group, x: Test, id = ""): boolean {
  const approved = g.meanings.flatMap(([, m]) => m.values).filter((v) => TELLING.test(v.trim()));
  const like = x.kind === "unsure" ? /\b(contains|i?like)\s/i.exec(x.text)?.[1]!.toLowerCase() : undefined;
  return comparedWith(x).some((v) => {
    const text = v.replace(/^%+|%+$/g, "").trim();
    if (!TELLING.test(text)) return false;
    if (like && TRADE.test(id)) return false;
    if (approved.some((y) => plainly(y) === plainly(text)) || (isStage(g) && /(?:^|[^a-z])(?:won|lost|closed)(?:[^a-z]|$)/i.test(text))) return true;
    if (!like) return false;
    const pattern = new RegExp(`^${escaped(like === "contains" ? `%${v}%` : v).replace(/%/g, "[^]*").replace(/_/g, "[^]")}$`, "i");
    return approved.some((y) => pattern.test(y));
  });
}

/**
 * What one condition has to do with the field, or null for nothing. For a stage, every deal field but the plainest counts
 * too: no list of names could hold every way a CRM says how a deal stands. So does another record's field that is
 * compared with one of the approved values (`last_deal_stage = "Closed Won"`).
 */
function touch(g: Group, x: Test, entity: Scope, { mapped, groups, dealFields: fields }: Client): Touch | null {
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
    if (names(g, x.text) || (entity !== "deals" && asksFor(g, x))) return { kind: "unread" };
    return isStage(g) && (entity === "deals" || ABOUT_DEALS.test(x.text)) ? { kind: "unread" } : null;
  }
  // A signal's own field, or one of a record gw doesn't know, that is called what the field is called.
  if (of === "other" || of === null) return names(g, path.slice(dot + 1)) || (entity === "deals" && isStage(g)) ? { kind: "unread" } : null;
  const id = path.slice(dot + 1);
  const text = `\`${clipped(written(x))}\``;
  const meant = [...groups.flatMap((y) => (y === g ? [] : [y.field])), ...mapped].some((y) => isField(path, entity, y));
  if (of !== "deals") return !meant && asksFor(g, x, id) ? { kind: "other", what: `"${id}" (${text})` } : null;
  if (!isStage(g) || (isPlainDeal(id, fields) && !asksFor(g, x))) return null;
  const known = fields?.find((f) => f.id.toLowerCase() === id.toLowerCase());
  if (meant) return { kind: "other", what: `"${known?.name ?? id}" (${text})`, meant };
  return { kind: "other", what: (fields ? !known : /\d|^audf_/i.test(id)) ? `a deal field gw doesn't know the name of (${text})` : `"${known?.name ?? id}" (${text})` };
}

/** Everything before the first condition is `count from …` or a list of plain names. */
const PLAIN_START = /^\s*(?:count|select\s+[\w.*]+(?:\s*,\s*[\w.*]+)*)\s+from\s+\w+\s+where\b/i;

/**
 * The only cuts that pass without a line, as long as nothing `slips` through: exactly one meaning's values, all of them and
 * nothing else, in the one condition that touches the field, joined with plain `and`s.
 * - `exists(stage in (…) and …)`. For a stage it is the query's only condition on deals.
 * - For a field of the counted records themselves: `status in (…)` or `status not_in (…)`.
 * - What leaves records out has the values alone: `not exists(stage in (…))`, or the whole cut of an audience the play
 *   suppresses. Any condition beside them there lets some of those records in.
 */
function isExact(g: Group, { text, suppresses }: Written, cut: Cut, hits: ReadonlyArray<{ test: Test }>): boolean {
  if (suppresses && cut.limit !== undefined) return false;
  const [hit] = hits;
  if (hits.length !== 1 || hit!.test.kind !== "in" || !cut.where || !PLAIN_START.test(text)) return false;
  const { test } = hit as { test: Extract<Test, { kind: "in" }> };
  if (!g.meanings.some(([key, m]) => key !== "closed_unclear" && m.values.length === new Set(test.values).size && m.values.every((v) => test.values.includes(v)))) return false;
  const top = conjuncts(cut.where);
  if (suppresses && top.length > 1) return false;
  const bare = (x: Condition) => (x.kind === "not" ? x.of : x);
  if (top.some((x) => bare(x) === test)) return !isStage(g) && !(suppresses && top[0] !== test);
  const all = existsIn(cut.where);
  const at = all.find((x) => x.of && conjuncts(x.of).includes(test));
  const as = at && top.find((x) => bare(x) === at);
  if (!as || existsIn(at.of).length) return false;
  if (suppresses && as !== at) return false;
  if ((suppresses || as !== at) && at.of !== test) return false;
  return !isStage(g) || all.filter((x) => x.entity === "deals").length === 1;
}

/** What one condition lets through, by value: only what the values themselves say, with everything else left open. `told`: values the line has named already. */
function takes(g: Group, view: View, read: Reader | null, suppresses: boolean, told: Set<string>): string[] {
  const now = latest(g.meanings[0]![1]);
  const can = (v: Held) => (read ? read.can(v) : outcome(view.of, view.entity, g.field, v));
  const verb = view.negated !== suppresses ? "keeps out" : "takes";
  if (g.yesNo) return [`${verb} ${byYesOrNo(g, view, can)}`];
  const known = [...new Set([...saidIn(view), ...g.meanings.flatMap(([, m]) => m.values), ...now.seen.filter((v) => v.count > 0).map((v) => v.value)])];
  const more: string[] = [];
  const list = (x: readonly string[], reaches = false) => {
    const fresh = x.filter((v) => !told.has(v));
    for (const v of fresh) told.add(v);
    const [first = "", ...rest] = byName(g, fresh, reaches ? undefined : () => false);
    more.push(...rest.map((y) => `${verb} ${y} too`));
    return [first, fresh.length < x.length ? "those above" : ""].filter(Boolean).join(" and ");
  };
  const [any, blank] = [can(null), can(BLANK)];
  const some = known.filter((v) => can(v).t);
  const none = known.filter((v) => !can(v).t);
  const empty = blank.t === any.t ? "" : `records with no "${g.name}"`;
  const reaches = verb === "takes";
  if (!any.t) return [some.length || empty ? `${verb} ${[some.length ? list(some, reaches) : "", empty].filter(Boolean).join(" and ")} only` : `${verb} nothing by its values`, ...more];
  const always = known.filter((v) => !can(v).f);
  const first = any.f && always.length ? `${list(always, reaches)}, and by its other conditions any other value` : "any value";
  const but = [none.length ? list(none) : "", empty && "an empty one"].filter(Boolean).join(" and ");
  return [`${verb} ${first}${but ? ` but ${but}` : ""}`, ...more];
}

/** The records a yes/no field's condition is about: "people whose "Opted out" is no, or not filled in". */
function byYesOrNo(g: Group, view: View, can: (v: Held) => Outcome): string {
  const [, many] = NOUN[g.field.entityType];
  const all: Array<[string, Outcome]> = [["yes", can("true")], [NOT_YES, can("false")]];
  const through = all.filter(([, x]) => x.t);
  const always = through.filter(([, x]) => !x.f);
  const words = (x: typeof all) => x.map(([v]) => v).join(" or ");
  if (!through.length) return "nothing by its values";
  if (always.length && always.length < through.length) return `${many} whose "${g.name}" is ${words(always)}, and by its other conditions any other`;
  return through.length === all.length ? `any ${many}, whatever "${g.name}" says` : `${many} whose "${g.name}" is ${words(through)}`;
}

/** Parts of a line as lines no longer than a person reads at a glance. */
function packed(parts: readonly string[], room: number): string[] {
  const out: string[][] = [];
  let left = 0;
  for (const x of parts) {
    if (out.length && wordsIn(x) <= left) out.at(-1)!.push(x);
    else { out.push([x]); left = room; }
    left -= wordsIn(x);
  }
  return out.map((of) => of.map((x, i) => (i ? x[0]!.toUpperCase() + x.slice(1) : x)).join(". "));
}
/** The command that lists the rest, once in a line that shortens two lists. */
const once = (line: string, command: string) => line.split(command).map((x, i, all) => x + (i === all.length - 2 ? command : "")).join("");
/** What decides, as the start of a sentence: "`region = "EMEA"` decides", "2 conditions on its deals decide". */
function deciders(all: readonly string[]): string {
  const alike = [...new Set(all)].map((x) => { const times = all.filter((y) => y === x).length; return { times, text: times > 1 ? x.replace(/^a condition/, `${times} conditions`) : x }; });
  const single = alike.length === 1 && alike[0]!.times === 1 && !alike[0]!.text.startsWith("its other");
  return `${alike.slice(0, 2).map((x) => x.text).join(" and ")}${alike.length > 2 ? ` and ${alike.length - 2} more` : ""} ${single ? "decides" : "decide"}`;
}
/** Several things of one kind said together, as many sentences as it takes. */
const together = (all: readonly string[], room: number, say: (list: string) => string): string[] => {
  const out: string[][] = [];
  for (const x of all) if (out.length && wordsIn([...out.at(-1)!, x].join(" and ")) <= room) out.at(-1)!.push(x); else out.push([x]);
  return out.map((of) => say(of.join(" and ")));
};

/**
 * What a person is told about a cut: first who gets past it, then what its values take, what gw counted for each flag it
 * uses, and what gw can't read. One in an exact shape has only who gets past it, if anybody. `wrong`: conditions something
 * was said to be wrong with already.
 */
function linesFor(g: Group, from: Written, cut: Cut, client: Client, wrong: ReadonlySet<Condition>): { lines: string[]; blank: string } {
  const all = scopes(cut).map((s) => ({ s, hits: tests(s.of).flatMap(({ test }) => { const t = touch(g, test, s.entity, client); return t ? [{ test, t }] : []; }) })).filter((x) => x.hits.length)
    // An `exists` written twice is one condition (cut-query.ts), and is read once.
    .filter((x, i, every) => every.findIndex((y) => y.s.of === x.s.of && y.s.negated === x.s.negated) === i);
  const hits = all.flatMap((x) => x.hits);
  if (!hits.length) return { lines: [], blank: "" };
  const suppresses = from.suppresses ?? false;
  const past: string[] = [];
  let blank = "";
  const told = new Set<string>();
  const views = all.map((x) => {
    const view = viewOf(g, x.s.of, x.s.entity, false, x.s.negated);
    const readable = view.tests.length > 0 && !view.tests.some((y) => y.unread);
    const read = readable ? reader(g, view, suppresses, { whole: cut.where!, of: x.s.of }) : null;
    return { ...x, view, read, tangled: readable && !read };
  });
  const most = suppresses && cut.limit !== undefined ? `\`limit ${cut.limit}\`` : "";
  const who = (values: readonly string[]): string[] => { for (const v of values) told.add(v); return !g.yesNo ? byName(g, values) : [g.meanings[0]![0] === "customer_value" ? "customers" : "do-not-contact people"]; };
  const inPartOnly = new Set<Condition>();
  for (const { s, view, read, tangled } of views) {
    if (tangled) {
      inPartOnly.add(s.of);
      past.push("mixes more conditions than gw can follow, so gw can't say who gets in");
    }
    if (!read) continue;
    // `region = "EMEA" and region != "EMEA"`: the list a play leaves out is empty.
    if (view.negated !== suppresses && !wrong.has(s.of) && ([null, BLANK, ...saidIn(view), ...g.meanings.flatMap(([, m]) => m.values)] as Held[]).every((v) => read.ways.every((way) => read.lets(v, way)))) {
      inPartOnly.add(s.of);
      past.push("keeps nobody out, because its conditions never hold together");
      continue;
    }
    const { values: part, by: deciding } = inPart(g, view, read, suppresses);
    // What it keeps out only in part is said as that, not as what it keeps out.
    const rest = saidIn(view).filter((v) => !part.includes(v));
    if (part.length && !(view.negated === suppresses ? rest.length : rest.some((v) => read.ways.every((way) => !read.lets(v, way))))) inPartOnly.add(s.of);
    const held = part.length ? part : most ? [...new Set(saidIn(view))].filter((v) => read.can(v).t) : [];
    if (held.length) {
      const by = [...(part.length ? deciding.map((x) => (x.startsWith("`") ? `\`${clipped(x.slice(1, -1), 8)}\`` : x)) : []), ...(most ? [most] : [])];
      if (!part.length) inPartOnly.add(s.of);
      const [first, ...others] = who(held);
      past.push(`lets in ${first} in part: ${deciders(by)} who${suppresses ? " is left out, and everyone else still gets in" : ""}`, ...others.map((x) => `lets in ${x} in part too`));
    }
    const more = slips(g, view, read, part);
    past.push(...more.past);
    for (const v of more.told) told.add(v);
    blank ||= more.blank;
  }
  if (most && !past.some((x) => x.includes(most))) past.push(`lets in everyone past ${most}, which is all it leaves out`);
  const exact = isExact(g, from, cut, hits);
  if (exact && !past.length) return { lines: [], blank };
  const marks = MARKS.filter((k) => hits.some((x) => x.t.kind === "flag" && x.t.mark === k));
  const others = (meant: boolean) => [...new Set(hits.flatMap((x) => (x.t.kind === "other" && !!x.t.meant === meant ? [x.t.what] : [])))];
  const [alien, own] = [others(false), others(true)];
  const unread = [...new Set(hits.flatMap((x) => (x.t.kind === "unread" ? [`\`${clipped(written(x.test))}\``] : [])))];
  const by = views.filter((x) => x.hits.some((y) => y.t.kind === "field"));
  const values = exact ? [] : [...new Set(by.filter((x) => !wrong.has(x.s.of) && !inPartOnly.has(x.s.of)).flatMap((x) => takes(g, x.view, x.read, suppresses, told)))];
  const apart = new Set(existsIn(cut.where).filter((x) => x.entity === g.field.entityType)).size;
  /** What gets in, or is left out, isn't only what the values say: the conditions around them let others in too. */
  const mixed = ({ s, view, read }: (typeof by)[number]) => !!read && !wrong.has(s.of) && !inPartOnly.has(s.of) && [null, ...(g.yesNo ? ["true", "false"] : saidIn(view))].some((v) => read.can(v).t === (view.negated !== suppresses) && read.ways.some((way) => read.lets(v, way)));
  // Joined by an `or`, or inside a `not (…)`: what its other conditions say decides too.
  const at = (c: Condition | null) => (c ? conjuncts(c).map((x) => (x.kind === "not" ? x.of : x)) : []);
  const loose = (!exact && by.some(mixed)) || all.some(({ s, hits }) => (s.of !== cut.where && !at(cut.where).some((x) => x.kind === "exists" && x.of === s.of)) || hits.some((x) => x.t.kind === "flag" && !at(s.of).includes(x.test)));
  const parts = [
    ...new Set(past),
    ...values.map((x, i) => (i === values.length - 1 && by.length && apart > 1 ? `${x}, in one of ${apart} separate conditions on ${g.field.entityType}` : x)),
    ...marks.flatMap((k) => flagSays(g, k, told)),
    ...together(own, 24, (x) => `it also uses ${x}`),
    ...together(alien, 18, (x) => `it also uses ${x}, which nobody compared with the approved values`),
    ...together(unread, 12, (x) => `it compares ${x} in a way gw doesn't read${cantTell(g)}`),
  ].filter(Boolean);
  if (!parts.length) return { lines: [], blank };
  const rest = loose ? ". Its other conditions decide too" : "";
  const flags = all.flatMap(({ s }) => tests(s.of).filter((x) => hits.some((y) => y.test === x.test && y.t.kind === "flag")).map((x) => `\`${asAsked(x.test, x.negated)}\``));
  const used = [...(by.length ? [`"${g.name}"`] : []), ...new Set(flags)];
  const start = used.length ? `cuts by ${used.join(" and ")}: ` : "";
  const packs = packed(parts, WORDS - wordsIn(start));
  const shortest = packs.reduce((a, x, i) => (wordsIn(x) < wordsIn(packs[a]!) ? i : a), 0);
  const lines = packs.map((x, i) => `${used.length && !i ? start + x : (used.length ? `also, by ${used[0]}: ` : "") + x.replace(/^it (?:also )?/i, "")}${i === shortest ? rest : ""}`).map((x) => once(x, `: \`${g.command}\``));
  return { lines, blank };
}

/** What the play's cuts make of the client's meanings: each thing said once, with every place it is true of. */
function read(dir: string): { why: Map<string, string>; found: Finding[] } {
  const client = snapshotIn(dir);
  const found: Finding[] = [];
  const why = new Map<string, string>();
  if (!client) return { why, found };
  const cuts = cutsOf(dir);
  const mapped = client.mapped ?? {};
  const sheet = `gw client sheet ${clientOfPlay(dir)}`;
  const groups = groupsOf(client.meanings, `${sheet} --all`, factsFile(dir));
  const all = { groups, mapped: Object.values(mapped).map((m): Field => ({ entityType: m.entityType, id: m.field.id })), dealFields: client.dealFields };
  const blanks: Finding[] = [];
  for (const x of groups.flatMap((g) => cuts.flatMap((cut) => judge(g, cut, all)))) {
    if (x.blank) { blanks.push(x); continue; }
    const same = found.find((y) => y.text === x.text && y.key === x.key);
    if (!same) found.push(x);
    else {
      same.certain ||= x.certain;
      if (!x.more) delete same.more;
      if (!same.places.includes(x.places[0]!)) same.places.push(x.places[0]!);
    }
  }
  // Fields nobody has confirmed the meaning of: one line for the play, with what settles them all.
  const open = Object.entries(mapped).flatMap(([key, m]) => {
    const on = cuts.flatMap((cut) => { const by = comparesOn(cut.text, m); return by.length ? [{ where: cut.where, by }] : []; });
    const by = [...new Set(on.flatMap((x) => x.by))];
    const what = m.yesNo ? `whether yes or no means "${labelIn(key)}"` : `which of its values mean "${labelIn(key)}"`;
    return by.length ? [{ places: on.map((x) => x.where), one: `cuts by "${m.field.name}" (${by[0]}${by.length > 1 ? ` and ${by.length - 1} more` : ""}), and ${client.meanings[key] ? `a person said none of its values mean "${labelIn(key)}"` : `nobody has confirmed ${what}`}`, many: `"${m.field.name}" (${client.meanings[key] ? `a person said none of its values mean "${labelIn(key)}"` : what})` }] : [];
  });
  if (open.length) found.push({ key: null, certain: false, places: [...new Set(open.flatMap((x) => x.places))], text: `${open.length === 1 ? open[0]!.one : `cuts by fields with no confirmed meaning: ${open.map((x) => x.many).join(" and ")}`}, so gw can't say who gets in. Settle ${open.length === 1 ? "it" : "them"} on the client's sheet: \`${sheet}\`` });
  if (blanks.length) {
    const fields = [...new Set(blanks.map((x) => x.blank!))];
    found.push({ key: null, certain: false, places: [...new Set(blanks.flatMap((x) => x.places))], text: `leaves values out by ${fields.join(", and ")}: Clay lets the blank ones through on a text field, and gw hasn't checked a dropdown one` });
  }
  for (const { key, held } of MEANING_KINDS) {
    const line = held && client.meanings[key]?.values.length ? departure(dir, key) : null;
    if (line) why.set(key, line);
  }
  return { why, found };
}

/** The conditions of a cut on one field, as it writes them. */
function comparesOn(text: string, { entityType, field }: Mapped): string[] {
  const cut = readCut(text);
  if (!cut) return new RegExp(`(?<![\\w-])(?:${escaped(field.id)}|${escaped(field.name)})(?![\\w-])`, "i").test(text) ? [`\`${clipped(text, 8)}\``] : [];
  return cut.where ? testsThrough(cut.where, cut.entity).flatMap(({ test, entity, negated }) => (paths(test).some((p) => isField(p, entity, { entityType, id: field.id }) !== false) ? [`\`${asAsked(test, negated, 8)}\``] : [])) : [];
}

/** Where a line of a block no longer goes on with the query above it, but is the next command or line of code. */
const ENDS = /(?<!(?:[(,]|\b(?:and|or|not|where|in))[ \t]*)\n(?!\s*(?:(?:and|or|not|where)\b|[()]))/i;
/** Clay's own search language names no columns: `select id from companies` in a plan is Snowflake's or Salesforce's, where `not in` is right. */
const A_QUERY = /\b(?:count|select)\s+from\s+(?:people|person|contacts?|compan(?:y|ies)|accounts?|opportunit(?:y|ies)|deals?)\b/i;
const EACH_QUERY = new RegExp(A_QUERY.source, "gi");
/** What a line of a block says about the code: `# select the companies`. In a shell line, `--query` is none. */
const COMMENT = /\/\*[^]*?\*\/|(?<!\S)(?:#|\/\/|--(?=\s))[^\n]*/g;
/** `SELECT id, count FROM companies`: a column called count, in a statement that already began. */
const isColumn = (code: string, at: number): boolean => !/["']/.test(code[at - 1] ?? "") && /\bselect\b(?!\s+from\b)/i.test(code.slice(0, at).replace(COMMENT, " ").split(STATEMENT).at(-1)!);
/** The queries in Clay's own language that plan.md has Build run, each up to the line that is no longer part of it. */
const queriesRun = (dir: string): string[] =>
  planSections(dir).filter((x) => RUNS.test(x)).flatMap(codeIn).flatMap((code) => queriesIn(code, EACH_QUERY, A_QUERY, isColumn)).flatMap((text) => {
    const start = [...text.matchAll(EACH_QUERY)].find((m) => !isColumn(text, m.index));
    if (!start) return [];
    const at = start.index + start[0].length;
    return [text.slice(0, at) + text.slice(at).split(ENDS)[0]!];
  });

/** What live Clay refuses in the queries a play runs, each with the spelling it takes, so a plan is corrected before anybody approves it. */
export function checkQuerySpelling(dir: string): string[] {
  const all = [...cutsOf(dir).filter((x) => x.where !== "plan.md"), ...queriesRun(dir).map((text) => ({ where: "plan.md", text }))].flatMap(({ where, text }) => refusedByClay(text).map((why) => `${where}: ${why}`));
  return [...new Set(all)];
}

/** Check every cut of a plan, saved segment or search against the client's approved field meanings. Only what is certain is an error. */
export function checkFieldMeanings(dir: string): string[] {
  const planned = existsSync(join(dir, "plan.md"));
  const how = (key: string) => (planned || !existsSync(join(dir, "segment.json")) && !existsSync(join(dir, "search.json"))
    ? `write this line under "## Risks", which the person approving is shown: - Departs from \`fields.${key}\`: <why this play means something else>`
    : `add "departsFrom": {"fields.${key}": "<why this play means something else>"} to ${existsSync(join(dir, "segment.json")) ? "segment.json" : "search.json"}, which the person approving is shown`);
  const { why, found } = read(dir);
  return found.flatMap((x) => (x.certain && x.key && !why.has(x.key) ? [`${said(x)}. Use it whole (\`fields.${x.key}\` in ${factsFile(dir)}), or ${how(x.key)}`] : []));
}

/** The saved audiences a plan reuses by id: their cut is Clay's own filter, not a query, so a person compares it. */
function reusedLines(dir: string): string[] {
  const plan = join(dir, "plan.md");
  const client = snapshotIn(dir);
  if (!existsSync(plan) || !client) return [];
  const { meanings, mapped = {}, dealFields = [] } = client;
  const file = mapFile(dir, meanings);
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"));
  const held = MEANING_KINDS.flatMap(({ key, held: whole }): Array<Pick<Meaning, "entityType" | "field" | "flag" | "marks">> => (whole && meanings[key]?.values.length ? [meanings[key]!] : mapped[key] ? [mapped[key]!] : []));
  if (!held.length) return [];
  return planExistingAudienceIds(readFileSync(plan, "utf8")).flatMap((id) => {
    const audience = Object.values(facts?.audiences ?? {}).flat().find((a) => a.id === id);
    const what = `plan.md reuses ${audience ? `"${clayText(audience.name)}" (${id})` : id}`;
    if (audience?.filter === undefined || audience.filter === null) return [`${what}, and gw hasn't read its filter, so gw can't tell whether it uses the approved values: see ${file}.`];
    const known = [...held.flatMap((m) => [m.field, ...(m.flag ? [m.flag] : []), ...Object.values(m.marks ?? {})]), ...dealFields];
    const onDeals = held.some((m) => m.entityType === "deals") ? dealKeys(audience.filter).filter((id) => !isPlainDeal(id, dealFields)) : [];
    const names = new Set(strings(audience.filter).flatMap((x) => [x, x.split(".").at(-1)!]));
    const fields = [...new Map([...held.flatMap((m) => [m.field, ...(m.flag ? [m.flag] : []), ...Object.values(m.marks ?? {})]).filter((x) => names.has(x.id)), ...onDeals.map((id) => known.find((x) => x.id === id) ?? { id, name: id })].map((x) => [x.id, x.name])).values()];
    if (!fields.length) return [];
    const filter = clipped(ruleShown(summarizeAudienceFilter(audience.filter)).replaceAll("`", ""));
    return [`${what}, whose filter compares ${fields.map((x) => `"${x}"`).join(" and ")} in a way gw doesn't read (${filter}), so gw can't tell whether it uses the approved values: see ${file}.`];
  });
}

/** The deal fields Clay's own filter compares: a condition whose `dataPath` starts at the deals. */
function dealKeys(x: unknown): string[] {
  if (!x || typeof x !== "object") return [];
  const { dataPath, key } = x as { dataPath?: unknown; key?: unknown };
  const own = Array.isArray(dataPath) && /^(?:opportunit(?:y|ies)|deals?)$/i.test(String(dataPath[0])) ? [String(key ?? dataPath.at(-1))] : [];
  return [...own, ...Object.values(x).flatMap(dealKeys)];
}

const strings = (x: unknown): string[] => (typeof x === "string" ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(strings) : []);

/** What the person at Gate A reads: where the play means something else on purpose, and what the check can't be sure of. */
export function meaningLines(dir: string): string[] {
  const { why, found } = read(dir);
  // An uncertain one is always shown; a certain one passed only because the play says why.
  const lines = (more: boolean) => found.filter((x) => !!x.more === more && (!x.certain || why.has(x.key!))).map((x) => `${said({ ...x, text: x.short ?? x.text })}.`);
  return [
    ...[...why].map(([key, line]) => `This play means ${labelIn(key)} differently from the client's sheet: ${line}`),
    // The first line of everything there is to say, and only then what goes on from one of them.
    ...lines(false),
    ...new Set(reusedLines(dir)),
    ...lines(true),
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
    return [`questions.json: ${x.id} asks what ${kind.label.toLowerCase()} means, which the client's sheet already settles: "${m.field.name}" = ${m.yesNo ? yesOrNo(m.values[0]!) : quoted(m.values)} (\`fields.${kind.key}\` in ${factsFile(dir)}). Answer it from there (source auto, status answered, answeredBy agent), or ask only what this play does differently`];
  });
}
