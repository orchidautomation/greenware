import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ClayCallOptions, type ClayCallResult, clayx, clayxReads } from "../clay/clayx.ts";
import {
  add, type Band, type Company, focusOn, ICP_LIMITS, type Judged, type Measure, mayDrop, measures, noFocus, type Part, PARTS, placed, QUARTERS, shareRange, sum, type Tally, tooFew, wonFarLess, zero,
} from "./icp-evidence.ts";
import type { ClientPart, SheetFact, SheetSection } from "./client-facts.ts";
import { clientDir, type Factory, FactoryError, loadClient, normalizeDomain } from "./factory.ts";
import { isMapped, loadFieldMap } from "./fields.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import {
  countryKey, type Cut, type CutField, type CutFields, excludesValue, hasLimit, isNumeric, type Labels, limitWords, orList, parseSize, parseStated, type Rule, ruleCut, ruleSentence, sizeInside, type SizeRange, sizeWords, type Stated, storedSize, valueKey,
} from "./icp-rule.ts";
import { canonical } from "./integrity.ts";
import { playDir } from "./play.ts";
import { loadRequirements } from "./requirements.ts";
import type { ClientConfig, PlayState } from "./schemas.ts";
import { ClientFileError, clientOfPlay, loadStandards, parseClientJson, ProposedStandards, setStandard, type Standard, standardMapping, standardsIn, withClientLock } from "./standards.ts";
import { section as markdownSection } from "./validate.ts";

/**
 * The client's ideal customer profile, checked against the companies it won and lost (ORCHID-745). The engine counts,
 * with free, read-only Clay calls; no model is involved. The evidence starts the decision and never makes it: a client
 * may be moving upmarket on purpose, so a person approves the profile.
 *
 * `icp.proposed.json` is the last reading and what it proposes; like every `.proposed.` file, no stage reads it. A
 * person's yes writes `icp.json` (the rule, its filter and its count) and the client's `icp.company.default` standard,
 * which every stage already reads and every plan already maps. Both hold counts, never a record.
 */

export { ICP_LIMITS } from "./icp-evidence.ts";

export const ICP_STANDARD = "icp.company.default";
const READING_FILE = "icp.proposed.json";
const APPROVED_FILE = "icp.json";

/** LinkedIn's size bands, which most CRMs and providers use. */
const BANDS: readonly Band[] = [[1, 10], [11, 50], [51, 200], [201, 500], [501, 1000], [1001, 5000], [5001, 10_000], [10_001, Infinity]].map(([lo, hi]) => ({ lo: lo!, hi: hi! }));
const MAX_BANDS = 30;
const GROUPS_SHOWN = 8;

// What is on disk.

const TallySchema = z.object({ won: z.number(), lost: z.number() });
const MeasureSchema = z.object({ inside: TallySchema, outside: TallySchema, unknown: TallySchema });
const SizeSchema = z.object({ min: z.number().nullable(), max: z.number().nullable() });
const RuleSchema = z.object({ size: SizeSchema.nullable(), countries: z.array(z.string()).nullable(), industries: z.array(z.string()).nullable(), also: z.array(z.string()) });
const CheckedCut = z.object({
  filter: z.object({ type: z.literal("GroupOp"), combinationMode: z.literal("And"), items: z.array(z.unknown()) }),
  query: z.string(),
  /** Companies in Clay that match, by Clay's own count of the filter, and when. */
  count: z.number(),
  countedAt: z.string(),
});
type CheckedCut = z.infer<typeof CheckedCut>;
const FieldSchema = z.object({ id: z.string(), name: z.string(), dataType: z.string(), values: z.array(z.string()).optional() });
const byPart = <S extends z.ZodType>(s: S) => z.object({ size: s, countries: s, industries: s });

const JudgedList = z.array(z.object({ key: z.union([z.string(), SizeSchema]), won: z.number(), lost: z.number() }));
const CutOrProblem = z.union([CheckedCut, z.object({ problem: z.string() })]);
const RuleMeasures = byPart(MeasureSchema).extend({ all: MeasureSchema });

const Reading = z.object({
  readAt: z.string(),
  windowDays: z.number().nullable(),
  /** The company fields the rule reads, with the values the text ones hold. */
  fields: z.object({ size: FieldSchema.optional(), countries: FieldSchema.optional(), industries: FieldSchema.optional() }),
  labels: z.record(z.string(), z.string()),
  dealTypes: z.object({
    field: z.string().nullable(),
    newBusiness: z.array(z.string()),
    other: z.array(z.string()),
    unknown: z.array(z.string()),
    /** True once a person named the new-business values. */
    byPerson: z.boolean(),
    counts: z.object({ newBusiness: TallySchema, other: TallySchema, unknown: TallySchema }).nullable(),
  }),
  counted: z.object({
    companies: TallySchema,
    /** Companies with a closed deal in the window, and how many of them were read. */
    found: z.number(),
    read: z.number(),
    duplicates: z.number(),
    unreadable: z.number(),
    /** Won companies whose won deals are all renewals, expansions or of no known type. */
    otherWins: z.number().nullable(),
    deals: z.object({ closed: z.number(), checked: z.number(), unlinked: z.number().nullable() }).nullable(),
  }),
  groups: byPart(z.array(z.object({ label: z.string(), won: z.number(), lost: z.number() }))),
  stated: z.object({ source: z.string(), text: z.string(), rule: RuleSchema, unread: z.object({ size: z.string().optional(), countries: z.string().optional() }) }).nullable(),
  /** The stated profile widened until it holds the wins; the stated one when it does. Null when there is nothing to propose. */
  proposed: RuleSchema.nullable(),
  /** The parts where the wins and the stated profile disagree. */
  disagree: z.array(z.enum(PARTS)),
  /** The stated profile without what keeps losing, plus what clearly wins. Null when nothing stated is clearly poor. */
  focus: RuleSchema.nullable(),
  recommend: z.enum(["focus", "wider", "stated"]),
  /** Companies outside the stated profile are won far less often than those inside. */
  outsidePoor: z.boolean(),
  /** What the evidence says of each stated part, and why nothing could be judged when it couldn't. */
  judged: byPart(z.object({ dropped: JudgedList, added: JudgedList, few: JudgedList, unsteady: JudgedList })),
  tangled: z.boolean(),
  unjudged: z.string().nullable(),
  measures: z.object({ stated: RuleMeasures, proposed: RuleMeasures, focus: RuleMeasures.nullable() }),
  cuts: z.object({ stated: CutOrProblem, proposed: CutOrProblem, focus: CutOrProblem }),
  /** What Clay couldn't say, in plain words. */
  problems: z.array(z.string()),
});
type Reading = z.infer<typeof Reading>;

const Approved = z.object({
  rule: RuleSchema,
  sentence: z.string(),
  labels: z.record(z.string(), z.string()),
  /** The company field each limit reads, so a play's own filter can be compared with it. */
  sizeField: z.string().nullable(),
  cut: CheckedCut,
  /** The reading it was approved on, and how many won and lost companies it held there. Null once corrected: that rule was never measured. */
  readAt: z.string(),
  held: MeasureSchema.nullable(),
  /** The proposals the person turned down, so the same ones aren't asked again. */
  declined: z.array(RuleSchema),
  by: z.string(),
  at: z.string(),
});
export type ApprovedProfile = z.infer<typeof Approved>;

function load<S extends z.ZodType>(f: Factory, clientId: string, file: string, schema: S): z.infer<S> | null {
  const p = join(clientDir(f, clientId), file);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), schema, clientId, file) : null;
}

/** The approval stands while the standard still says what was approved: a person who changes the standard restates the profile. */
const inForce = (a: ApprovedProfile | null, standards: Standard[]): ApprovedProfile | null => (a && standards.find((s) => s.key === ICP_STANDARD)?.rule === a.sentence ? a : null);

/** The profile a person approved for this client, or null when none is in force. */
export function approvedProfile(f: Factory, clientId: string): ApprovedProfile | null {
  return inForce(load(f, clientId, APPROVED_FILE, Approved), loadStandards(f, clientId));
}

// Clay.

type Read = (argsList: string[][]) => Promise<ClayCallResult[]>;
const MAX_WAIT_S = 60;

const callOptions = (f: Factory, client: ClientConfig): ClayCallOptions => ({ factory: f, client, stage: "human", mode: f.config.clay });

function clayError(r: ClayCallResult): { message: string; retryAfter: number } {
  try {
    const e = (JSON.parse(r.stderr.trim().split("\n").at(-1)!) as { error: { message?: string; details?: { retryAfter?: unknown } } }).error;
    return { message: e.message ?? "failed", retryAfter: Number(e.details?.retryAfter ?? 5) || 0 };
  } catch {
    return { message: `exit ${r.exitCode}`, retryAfter: 5 };
  }
}

/** Bulk reads, with one more try after the wait Clay asks for: a large CRM can reach its rate limit part way. */
function reader(o: ClayCallOptions): Read {
  return async (argsList) => {
    const results = await clayxReads(argsList, o);
    const limited = results.flatMap((r, i) => (r.exitCode === 4 ? [i] : []));
    if (!limited.length) return results;
    await Bun.sleep(1000 * Math.min(MAX_WAIT_S, Math.max(...limited.map((i) => clayError(results[i]!).retryAfter))));
    const again = await clayxReads(limited.map((i) => argsList[i]!), o);
    limited.forEach((at, i) => (results[at] = again[i]!));
    return results;
  };
}

const countOf = (r: ClayCallResult): number | null => {
  const c = (r.json as { count?: unknown } | undefined)?.count;
  return r.exitCode === 0 && typeof c === "number" ? c : null;
};

/** Every id a query matches, in as few calls as Clay advises (about ten). `total` is Clay's own count. */
async function idsOf(read: Read, query: string): Promise<{ ids: number[]; total: number } | { problem: string }> {
  const [counted] = await read([["audiences", "records", "search-count", "--query", query.replace(/^select/, "count")]]);
  const total = countOf(counted!);
  if (total === null) return { problem: clayError(counted!).message };
  const limit = String(Math.min(10_000, Math.max(100, Math.ceil(total / 10))));
  const ids = new Set<number>();
  let cursor: string | undefined;
  while (total && ids.size < ICP_LIMITS.maxIds) {
    const [page] = await read([["audiences", "records", "search-ids", "--query", query, "--limit", limit, ...(cursor ? ["--cursor", cursor] : [])]]);
    const body = page!.json as { data?: unknown; cursor?: unknown } | undefined;
    if (page!.exitCode !== 0 || !Array.isArray(body?.data)) return { problem: clayError(page!).message };
    const before = ids.size;
    for (const id of body.data) if (typeof id === "number") ids.add(id);
    // A page with nothing new would repeat for ever.
    if (typeof body.cursor !== "string" || !body.cursor || ids.size === before) break;
    cursor = body.cursor;
  }
  return { ids: [...ids], total };
}

/**
 * At most `max` of them, picked at random but the same ones each time, so a second reading compares with the first. The
 * first ids are the oldest records, and every tenth one can line up with how a CRM was filled.
 */
function sample(ids: readonly number[], max: number): number[] {
  if (ids.length <= max) return [...ids];
  const mix = (id: number) => {
    let x = Math.imul(id ^ (id >>> 16), 0x45d9f3b);
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
    return (x ^ (x >>> 16)) >>> 0;
  };
  return ids.map((id) => ({ id, at: mix(id) })).sort((a, b) => a.at - b.at || a.id - b.id).slice(0, max).map((x) => x.id);
}

interface RawRecord {
  recordId?: unknown;
  fields?: Record<string, unknown>;
  relatedRecords?: { items?: Array<{ entityType?: unknown }>; hasMore?: unknown };
}

async function recordsOf(read: Read, entity: "companies" | "deals", ids: readonly number[]): Promise<{ records: RawRecord[]; unread: number }> {
  const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, i * 100 + 100));
  const results = await read(batches.map((b) => ["audiences", "records", "get", "--entity-type", entity, "--ids", b.join(",")]));
  const records = results.flatMap((r) => (r.exitCode === 0 ? ((r.json as { data?: RawRecord[] } | undefined)?.data ?? []) : []));
  return { records, unread: ids.length - records.length };
}

/** Clay's free count of a rule's filter, checked against the same cut as a query: a filter Clay reads another way is never proposed. */
function checkedCut(o: ClayCallOptions, rule: Rule, fields: CutFields): CheckedCut | { problem: string } {
  const cut: Cut | { problem: string } = ruleCut(rule, fields);
  if ("problem" in cut) return cut;
  const byFilter = clayx(["audiences", "records", "search-count", "--entity-type", "companies", "--filter", JSON.stringify(cut.filter)], o);
  const count = countOf(byFilter);
  if (count === null) return { problem: `Clay couldn't count its filter (${clayError(byFilter).message})` };
  const byQuery = clayx(["audiences", "records", "search-count", "--query", cut.query], o);
  const other = countOf(byQuery);
  if (other === null) return { problem: `Clay couldn't count its query (${clayError(byQuery).message})` };
  if (count !== other) return { problem: `Clay counts ${num(count)} companies for its filter and ${num(other)} for the same rule as a query` };
  if (!count) return { problem: "no company in Clay matches it" };
  return { ...cut, count, countedAt: nowIso() };
}

// The client's fields.

interface FieldInfo {
  id: string;
  name: string;
  dataType: string;
  fill: number;
}

const wordsOf = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** How the common CRMs and Clay name each field, best first, and the `fields.<concept>` names a person can map instead. */
const FIELD_NAMES = {
  size: { concepts: ["company_size", "employee_count", "employees", "headcount"], names: ["employee count", "employees", "number of employees", "numberofemployees", "num employees", "headcount", "company headcount", "company size", "employee range", "size"] },
  countries: { concepts: ["country", "company_country", "billing_country"], names: ["country", "company country", "billing country", "hq country", "headquarters country", "country code"] },
  industries: { concepts: ["industry"], names: ["industry", "company industry", "primary industry", "linkedin industry", "vertical"] },
  dealType: { concepts: ["deal_type", "opportunity_type"], names: ["opportunity type", "deal type", "type", "dealtype", "record type", "record type id", "opportunity record type"] },
  won: { concepts: [], names: ["is won", "won"] },
  closed: { concepts: [], names: ["is closed", "closed"] },
  closeDate: { concepts: [], names: ["close date", "closedate", "closed date"] },
} as const;

function fieldsNamed(f: Factory, clientId: string, all: FieldInfo[], entity: "companies" | "deals", what: keyof typeof FIELD_NAMES): FieldInfo[] {
  const { concepts, names } = FIELD_NAMES[what];
  const map = loadFieldMap(f, clientId);
  for (const c of concepts) {
    const e = map[c];
    const field = isMapped(e) && e.entityType === entity ? all.find((x) => x.id === e.id) : undefined;
    if (field) return [field];
  }
  const rank = (x: FieldInfo) => Math.min(...[x.name, x.id].map((s) => (names as readonly string[]).indexOf(wordsOf(s))).map((i) => (i < 0 ? Infinity : i)));
  // The fullest field answers for the most companies; the name decides between equals.
  return all.filter((x) => !x.name.startsWith("[GREENWARE]") && rank(x) < Infinity).sort((a, b) => b.fill - a.fill || rank(a) - rank(b));
}

function fieldList(r: ClayCallResult): FieldInfo[] | null {
  const data = (r.json as { data?: Array<{ id?: unknown; name?: unknown; dataType?: unknown; fillRate?: { percentage?: unknown } | null }> } | undefined)?.data;
  if (r.exitCode !== 0 || !Array.isArray(data)) return null;
  return data.map((x) => ({ id: String(x.id), name: String(x.name ?? x.id), dataType: String(x.dataType ?? "text"), fill: Number(x.fillRate?.percentage ?? 0) || 0 })).filter((x) => /^\w+$/.test(x.id));
}

interface FieldValues {
  values: Array<{ value: string; count: number }>;
  blank: number;
  truncated: boolean;
}
const VALUES_LISTED = 5_000;

function valueList(r: ClayCallResult): FieldValues | null {
  const body = r.json as { data?: Array<{ value?: unknown; count?: unknown }>; truncated?: unknown } | undefined;
  if (r.exitCode !== 0 || !Array.isArray(body?.data)) return null;
  const rows = body.data.map((x) => ({ value: x.value === null || x.value === undefined ? "" : String(x.value), count: Number(x.count) || 0 }));
  return { values: rows.filter((x) => x.value.trim()), blank: rows.filter((x) => !x.value.trim()).reduce((s, x) => s + x.count, 0), truncated: body.truncated === true };
}

const OTHER_TYPE = /renew|expan|up ?sell|cross ?sell|add ?on|existing|upgrade|downgrade|extension|amend|churn|contraction/;
const NEW_TYPE = /\bnew\b|newbusiness|newlogo|acquisition/;
const typeOf = (value: string): "newBusiness" | "other" | "unknown" => (OTHER_TYPE.test(wordsOf(value)) ? "other" : NEW_TYPE.test(wordsOf(value)) ? "newBusiness" : "unknown");

// The arithmetic (the rest is in icp-evidence.ts).

/**
 * The stated range with as few size bands added as it takes to hold the wins; with none stated, the fewest bands that
 * do. It only ever widens what a person stated; icp-evidence.ts judges what to drop.
 */
function fitSize(stated: SizeRange | null, won: readonly Band[], bands: readonly Band[]): SizeRange | null {
  const lows: Array<number | null> = stated ? [stated.min, ...bands.map((b) => b.lo).filter((lo) => lo < (stated.min ?? 0)).sort((a, b) => b - a)] : bands.map((b) => b.lo);
  const highs: Array<number | null> = stated ? [stated.max, ...bands.map((b) => b.hi).filter((hi) => hi > (stated.max ?? Infinity)).sort((a, b) => a - b)] : bands.map((b) => b.hi);
  let best: { range: SizeRange; steps: number; held: number; enough: boolean } | null = null;
  for (const [i, lo] of lows.entries()) {
    for (const [j, hi] of highs.entries()) {
      if (!stated && j < i) continue;
      const range = { min: lo !== null && lo <= 1 ? null : lo, max: hi === Infinity ? null : hi };
      const held = won.filter((s) => sizeInside(s, range) === true).length;
      const x = { range, steps: stated ? i + j : j - i, held, enough: held >= ICP_LIMITS.holds * won.length };
      const better = !best || (x.enough !== best.enough ? x.enough : x.enough ? x.steps < best.steps || (x.steps === best.steps && x.held > best.held) : x.held > best.held);
      if (better) best = x;
    }
  }
  return best && (best.range.min !== null || best.range.max !== null) ? best.range : null;
}

/** The stated values plus the most-won others, until they hold the wins. With none stated, only if a few values hold them. */
function fitValues(stated: string[] | null, won: readonly string[], excluded: (key: string) => boolean): string[] | null {
  const counts = new Map<string, number>();
  for (const v of won) counts.set(v, (counts.get(v) ?? 0) + 1);
  const out = [...(stated ?? [])];
  let held = out.reduce((s, v) => s + (counts.get(v) ?? 0), 0);
  for (const [v, k] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    if (held >= ICP_LIMITS.holds * won.length || k < ICP_LIMITS.minShare * won.length) break;
    if (out.includes(v) || excluded(v)) continue;
    out.push(v);
    held += k;
  }
  return stated || held >= ICP_LIMITS.holds * won.length ? out : null;
}

// Collecting.

/** Where the client states its profile today, the most binding source first. */
async function statedText(f: Factory, clientId: string, read: Read): Promise<{ source: string; text: string } | null> {
  const standard = loadStandards(f, clientId).find((s) => s.key === ICP_STANDARD);
  if (standard) return { source: `the ${ICP_STANDARD} standard (v${standard.version})`, text: standard.rule };
  const waiting = load(f, clientId, "standards.proposed.json", ProposedStandards)?.standards.find((s) => s.key === ICP_STANDARD);
  if (waiting) return { source: `research's proposed ${ICP_STANDARD} standard`, text: waiting.rule };
  const context = join(clientDir(f, clientId), "CLAUDE.md");
  const icp = existsSync(context) ? markdownSection(readFileSync(context, "utf8"), "## ICP") : "";
  if (hasLimit(parseStated(icp).rule)) return { source: "CLAUDE.md", text: icp };
  const [hub] = await read([["knowledge-hub", "business-context", "get"]]);
  const sections = (hub!.json as { sections?: Array<{ id?: unknown; body?: unknown }> } | undefined)?.sections;
  const body = Array.isArray(sections) ? sections.find((s) => s.id === "ideal-customer-profile")?.body : undefined;
  return typeof body === "string" && body.trim() ? { source: "Clay's business context", text: body.trim() } : null;
}

/** Fills in how each company's deals ended in each quarter of the period. Returns why it couldn't, in plain words. */
async function closedWhen(companies: Array<Company & { ids: number[] }>, idsWith: (is: string[], dates: string[]) => ReturnType<typeof idsOf>, wonIs: string[], lostIs: string[], date: string): Promise<string | null> {
  const edge = (q: number) => `today() - interval ${Math.round((ICP_LIMITS.windowDays * q) / QUARTERS)} day`;
  for (const c of companies) c.quarters = Array.from({ length: QUARTERS }, () => null);
  for (let q = 0; q < QUARTERS; q++) {
    const dates = [`${date} >= ${edge(q + 1)}`, ...(q ? [`${date} < ${edge(q)}`] : [])];
    const [won, lost] = [await idsWith(wonIs, dates), await idsWith(lostIs, dates)];
    if ("problem" in won || "problem" in lost) return `Clay couldn't say when the deals closed (${"problem" in won ? won.problem : (lost as { problem: string }).problem})`;
    const [wonThen, lostThen] = [new Set(won.ids), new Set(lost.ids)];
    for (const c of companies) c.quarters[q] = c.ids.some((x) => wonThen.has(x)) ? true : c.ids.some((x) => lostThen.has(x)) ? false : null;
  }
  return null;
}

const DEALS_SINCE = (field: string) => `${field} >= today() - interval ${ICP_LIMITS.windowDays} day`;

async function collect(f: Factory, client: ClientConfig): Promise<string[]> {
  const o = callOptions(f, client);
  const read = reader(o);
  const id = client.id;
  const problems: string[] = [];
  let [companyList, dealList] = await read([
    ["audiences", "fields", "list", "--entity-type", "companies", "--include-fill-rates"],
    ["audiences", "fields", "list", "--entity-type", "deals"],
  ]);
  let companyFields = fieldList(companyList!);
  if (!companyFields) {
    // Fill rates only settle which of two like-named fields to use, and simulated Clay has none.
    [companyList] = await read([["audiences", "fields", "list", "--entity-type", "companies"]]);
    companyFields = fieldList(companyList!);
  }
  const dealFields = fieldList(dealList!);
  // A read that failed is no reading: the last good one stays, and the caller says why.
  if (!companyFields || !dealFields) return [`Clay's ${companyFields ? "deals" : "companies"} couldn't be read (${clayError((companyFields ? dealList : companyList)!).message}), so ${client.name}'s wins weren't counted`];
  let prior: Reading | null = null;
  try {
    prior = load(f, id, READING_FILE, Reading);
  } catch (e) {
    if (!(e instanceof ClientFileError)) throw e;
    problems.push(`The last reading (${READING_FILE}) was damaged and is replaced. If you had named the new-business deal types, name them again`);
  }

  // The fields, and every value the text ones hold.
  const company = (what: Part) => fieldsNamed(f, id, companyFields, "companies", what)[0];
  const deal = (what: "won" | "closed" | "closeDate") => fieldsNamed(f, id, dealFields, "deals", what)[0];
  const picked = { size: company("size"), countries: company("countries"), industries: company("industries") };
  const typeFields = fieldsNamed(f, id, dealFields, "deals", "dealType").slice(0, 4);
  const listed = PARTS.filter((p) => picked[p] && !(p === "size" && isNumeric(picked[p]!)));
  const lists = (await read([
    ...listed.map((p) => ["audiences", "fields", "list-values", picked[p]!.id, "--entity-type", "companies", "--limit", String(VALUES_LISTED)]),
    ...typeFields.map((x) => ["audiences", "fields", "list-values", x.id, "--entity-type", "deals", "--limit", String(VALUES_LISTED)]),
  ])).map(valueList);
  const fields: CutFields = {};
  const labels: Labels = {};
  for (const p of PARTS) {
    const field = picked[p];
    const what = { size: "employee count", countries: "country", industries: "industry" }[p];
    if (!field) {
      problems.push(`Clay's companies have no ${what} field, so ${what} can't be checked. If one has another name: gw client decide ${id} fields.${FIELD_NAMES[p].concepts[0]} "<field name>"`);
      continue;
    }
    const at = listed.indexOf(p);
    const values = at < 0 ? undefined : lists[at];
    if (values === null) {
      problems.push(`Clay couldn't list the values of ${field.name}, so ${what} can't be checked`);
      continue;
    }
    if (values?.truncated) problems.push(`${field.name} holds more than ${num(VALUES_LISTED)} different values; only the most common are in the filter`);
    fields[p] = { id: field.id, name: field.name, dataType: field.dataType, ...(values ? { values: values.values.map((v) => v.value) } : {}) };
    // Values come most common first, so a person reads the spelling the client uses most.
    if (p !== "size") for (const v of values?.values ?? []) labels[p === "countries" ? countryKey(v.value) : valueKey(v.value)] ??= v.value.trim();
  }

  // Which deals are new business.
  const types = typeFields.flatMap((field, i) => {
    const v = lists[listed.length + i];
    if (!v) return [];
    const mine = prior?.dealTypes.byPerson && prior.dealTypes.field === field.id ? prior.dealTypes.newBusiness : null;
    // A type that appeared since the person named theirs is one nobody has judged.
    const kind = (value: string) => (mine ? (mine.includes(value) ? "newBusiness" : prior!.dealTypes.other.includes(value) ? "other" : "unknown") : typeOf(value));
    const of = (k: string) => v.values.filter((x) => kind(x.value) === k);
    return [{ field: field.id, known: [...of("newBusiness"), ...of("other")].reduce((s, x) => s + x.count, 0), newBusiness: of("newBusiness").map((x) => x.value), other: of("other").map((x) => x.value), unknown: of("unknown").map((x) => x.value), byPerson: Boolean(mine) }];
  });
  const type = types.sort((a, b) => Number(b.byPerson) - Number(a.byPerson) || b.known - a.known)[0];
  const split = Boolean(type?.newBusiness.length);

  // Which companies closed a deal, and how it ended.
  const won = deal("won");
  const closed = deal("closed");
  const date = deal("closeDate");
  if (!date) problems.push("Clay's deals have no close date, so these are all the client's deals, however old");
  if (!closed) problems.push("Clay's deals have no Is Closed field, so lost deals can't be told from open ones and there is no win rate");
  const since = date ? [DEALS_SINCE(date.id)] : [];
  const wonIs = won ? [`${won.id} = true`] : [];
  const lostIs = won && closed ? [`${closed.id} = true`, `${won.id} = false`] : null;
  const typeIn = (values: string[]) => `${type?.field} in (${values.map((v) => JSON.stringify(v)).join(", ")})`;
  const withDeal = (...conditions: string[]) => `select from companies where opportunities.exists(${[...conditions, ...since].join(" and ")})`;
  const newOnly = split ? [typeIn(type!.newBusiness)] : [];
  const empty = { ids: [] as number[], total: 0 };
  const outcome = async (is: string[] | null, what: string) => {
    if (!won || !is) return empty;
    const got = await idsOf(read, withDeal(...is, ...newOnly));
    if (!("problem" in got)) return got;
    problems.push(`Clay couldn't say which companies ${what} (${got.problem})`);
    return null;
  };
  if (!won) problems.push("Clay's deals have no Is Won field, so wins can't be counted");
  const wonIds = await outcome(wonIs, "were won");
  const lostIds = wonIds && (await outcome(lostIs, "were lost"));
  // Without both sides, every rate would be wrong. The last good reading stays.
  if (!wonIds || !lostIds) return problems;
  if (won && !wonIds.total) problems.push(`No won ${split ? "new-business " : ""}deal ${date ? "in the last 12 months " : ""}is linked to a company in Clay`);
  const winners = new Set(wonIds.ids);
  const all = [...new Set([...wonIds.ids, ...lostIds.ids])];
  if (wonIds.total > wonIds.ids.length || lostIds.total > lostIds.ids.length) problems.push(`Clay lists more companies than gw reads at once: only the first ${num(ICP_LIMITS.maxIds)} won and lost ones are in these counts`);
  const sampled = sample(all, ICP_LIMITS.maxCompanies);
  const { records, unread } = await recordsOf(read, "companies", sampled);

  // One company per domain. A blank field is filled from its duplicate; a win on either is the company's.
  const domainField = companyFields.find((x) => x.id === "domain") ?? companyFields.find((x) => ["domain", "company domain", "website"].includes(wordsOf(x.name)));
  const companies = new Map<string, Company & { ids: number[] }>();
  let duplicates = 0;
  for (const r of records) {
    const value = (p: Part) => (fields[p] ? r.fields?.[fields[p]!.id] : undefined);
    const text = (p: "countries" | "industries", key: (v: string) => string) => (typeof value(p) === "string" && (value(p) as string).trim() ? key(value(p) as string) : null);
    const c: Company & { ids: number[] } = { ids: [Number(r.recordId)], quarters: [], won: winners.has(Number(r.recordId)), size: storedSize(value("size")), countries: text("countries", countryKey), industries: text("industries", valueKey) };
    const raw = domainField ? r.fields?.[domainField.id] : undefined;
    // With no domain, nothing says it is a duplicate.
    const key = (typeof raw === "string" && normalizeDomain(raw)) || `#${String(r.recordId)}`;
    const twin = companies.get(key);
    if (twin) duplicates++;
    companies.set(key, twin ? { ids: [...twin.ids, ...c.ids], quarters: [], won: twin.won || c.won, size: twin.size ?? c.size, countries: twin.countries ?? c.countries, industries: twin.industries ?? c.industries } : c);
  }
  const list = [...companies.values()];
  const winsOf = list.filter((c) => c.won);

  // The deals of other types, and those with no company: said, never counted as evidence.
  const counts = async (queries: Array<string | null>) => {
    const asked = queries.filter((q): q is string => q !== null);
    const got = (await read(asked.map((q) => ["audiences", "records", "search-count", "--query", q.replace(/^select/, "count")]))).map(countOf);
    let i = 0;
    return queries.map((q) => (q === null ? null : (got[i++] ?? null)));
  };
  const typed = (is: string[] | null, condition: string | null) => (won && is && split && condition ? withDeal(...is, condition) : null);
  const otherIn = type?.other.length ? typeIn(type.other) : null;
  const untyped = type ? `(${[`${type.field} is_null`, ...(type.unknown.length ? [typeIn(type.unknown)] : [])].join(" or ")})` : null;
  const [anyWon, otherWon, otherLost, untypedWon, untypedLost] = await counts([split ? withDeal(...wonIs) : null, typed(wonIs, otherIn), typed(lostIs, otherIn), typed(wonIs, untyped), typed(lostIs, untyped)]);
  let deals: Reading["counted"]["deals"] = null;
  const closedDeals = closed ? await idsOf(read, `select from opportunities where ${[`${closed.id} = true`, ...since].join(" and ")}`) : null;
  if (closedDeals && "problem" in closedDeals) problems.push(`Clay couldn't list the closed deals (${closedDeals.problem}), so deals with no company are missing from these counts without a number`);
  else if (closedDeals?.total) {
    const checked = (await recordsOf(read, "deals", sample(closedDeals.ids, ICP_LIMITS.maxDeals))).records;
    // Clay: "Older servers may omit relatedRecords; absence does not mean there are no relationships."
    const told = checked.filter((r) => Array.isArray(r.relatedRecords?.items));
    const alone = told.filter((r) => !r.relatedRecords!.hasMore && !r.relatedRecords!.items!.some((x) => /compan|account/i.test(String(x.entityType))));
    deals = { closed: closedDeals.total, checked: told.length, unlinked: told.length ? alone.length : null };
    if (!told.length) problems.push("Clay didn't say which closed deals have no company, so any such deals are missing from these counts without a number");
  }

  // What is stated, and what the wins say about it.
  const last = approvedProfile(f, id);
  const text = last ? { source: "the profile you approved", text: last.sentence } : await statedText(f, id, read);
  const parsed: Stated | null = !text ? null : last ? { rule: last.rule, unread: {}, excludes: last.rule.also.join("; ") } : parseStated(text.text, (fields.industries?.values ?? []).map(valueKey));
  const none: Rule = { size: null, countries: null, industries: null, also: [] };
  const stated: Rule = parsed ? { ...parsed.rule, also: [...parsed.rule.also] } : none;
  for (const c of last ? Object.entries(last.labels) : []) labels[c[0]] ??= c[1];
  // A limit with no field to filter on stays in the rule as words.
  if (stated.size && !fields.size) (stated.also.unshift(sizeWords(stated.size)), (stated.size = null));
  if (stated.countries && !fields.countries) (stated.also.unshift(`in ${orList(stated.countries)}`), (stated.countries = null));
  const statedMeasures = measures(list, stated);
  const disagree = PARTS.filter((p) => stated[p] && tooFew(statedMeasures[p]));
  const enough = winsOf.length >= ICP_LIMITS.minCompanies;
  const known = <T>(pick: (c: Company) => T | null) => winsOf.flatMap((c) => pick(c) ?? []);
  const own = fields.size && !isNumeric(fields.size) ? [...new Map((fields.size.values ?? []).flatMap((v) => storedSize(v) ?? []).map((b) => [`${b.lo}-${b.hi}`, b])).values()].sort((a, b) => a.lo - b.lo || a.hi - b.hi) : [];
  // A text field that holds bands has its own; one that holds plain numbers would have a band for each.
  const bands = own.length && own.length <= MAX_BANDS ? own : BANDS;
  const barred = (key: string) => excludesValue(parsed?.excludes ?? "", labels[key] ?? key);
  // No size, country or industry stated anywhere: propose from the wins alone, and only from enough of them.
  const nothing = !hasLimit(stated) && !Object.keys(parsed?.unread ?? {}).length;
  const fits = (p: Part) => disagree.includes(p) || (nothing && enough && known((c) => c[p]).length >= ICP_LIMITS.minCompanies);
  const proposed: Rule = {
    size: fits("size") ? fitSize(stated.size, known((c) => c.size), bands) : stated.size,
    countries: fits("countries") ? fitValues(stated.countries, known((c) => c.countries), barred) : stated.countries,
    industries: fits("industries") ? fitValues(stated.industries, known((c) => c.industries), barred) : stated.industries,
    also: stated.also,
  };
  const differs = canonical(proposed) !== canonical(stated);
  const poor = split && disagree.some((p) => wonFarLess(statedMeasures[p].outside, statedMeasures[p].inside));

  // What to drop. When each deal closed is read only if something stated is low enough to need it.
  const lostCount = list.length - winsOf.length;
  let unjudged = !hasLimit(stated) ? null : list.length < ICP_LIMITS.minCompanies ? `with ${count(list.length, "company", "companies")} that closed a deal, there are too few to judge` : !lostCount ? "no lost deals are recorded" : !split ? "renewals and expansions may be mixed in" : !date ? "the deals have no close date" : null;
  let focus = noFocus();
  if (!unjudged && hasLimit(stated)) {
    if (mayDrop(list, stated, bands)) unjudged = await closedWhen(list, (is, dates) => idsOf(read, `select from companies where opportunities.exists(${[...is, ...newOnly, ...dates].join(" and ")})`), wonIs, lostIs!, date!.id);
    if (!unjudged) focus = focusOn(list, stated, proposed, bands, barred);
  }
  const cut = (r: Rule) => (hasLimit(r) ? checkedCut(o, r, fields) : { problem: "it sets no size, country or industry limit" });
  const statedCut = cut(stated);
  const focusCut = focus.rule ? cut(focus.rule) : { problem: "nothing is proposed for dropping" };
  if (focus.rule && "problem" in focusCut) problems.push(`A narrower profile the wins support couldn't be proposed, because ${focusCut.problem}`);
  const focused = "problem" in focusCut ? null : focus.rule;

  const other = (t: Array<{ label: string } & Tally>) => {
    const rest = t.slice(GROUPS_SHOWN).reduce((s, x) => ({ won: s.won + x.won, lost: s.lost + x.lost }), zero());
    return [...t.slice(0, GROUPS_SHOWN), ...(sum(rest) ? [{ label: "all others", ...rest }] : [])];
  };
  const grouped = (p: "countries" | "industries") => {
    const by = new Map<string, Tally>();
    for (const c of list) if (c[p] !== null) add(by.get(c[p]!) ?? by.set(c[p]!, zero()).get(c[p]!)!, c);
    return other([...by].map(([key, t]) => ({ label: labels[key] ?? key, ...t })).sort((a, b) => b.won - a.won || b.lost - a.lost || a.label.localeCompare(b.label)));
  };
  const inBand = new Map(bands.map((b) => [b, zero()]));
  for (const c of list) {
    const z = c.size;
    const band = z && (bands.find((b) => b.lo === z.lo && b.hi === z.hi) ?? bands.find((b) => b.lo <= z.lo && z.hi < b.hi + 1));
    if (band) add(inBand.get(band)!, c);
  }
  const sizes = [...inBand].map(([b, t]) => ({ label: b.hi === Infinity ? `${num(b.lo)}+` : b.lo === b.hi ? num(b.lo) : `${num(b.lo)}–${num(b.hi)}`, ...t }));
  const tally = (a: number | null | undefined, b: number | null | undefined): Tally => ({ won: a ?? 0, lost: b ?? 0 });
  const reading: Reading = {
    readAt: nowIso(),
    windowDays: date ? ICP_LIMITS.windowDays : null,
    fields,
    labels,
    dealTypes: { field: type?.field ?? null, newBusiness: type?.newBusiness ?? [], other: type?.other ?? [], unknown: type?.unknown ?? [], byPerson: type?.byPerson ?? false, counts: split ? { newBusiness: tally(wonIds.total, lostIds.total), other: tally(otherWon, otherLost), unknown: tally(untypedWon, untypedLost) } : null },
    counted: { companies: { won: winsOf.length, lost: list.length - winsOf.length }, found: all.length, read: sampled.length, duplicates, unreadable: unread, otherWins: anyWon === null || anyWon === undefined ? null : Math.max(0, anyWon - wonIds.total), deals },
    groups: { size: fields.size ? sizes : [], countries: grouped("countries"), industries: grouped("industries") },
    stated: text && parsed ? { source: text.source, text: text.text, rule: stated, unread: parsed.unread } : null,
    proposed: hasLimit(proposed) || parsed ? proposed : null,
    disagree: differs ? disagree : [],
    focus: focused,
    recommend: focused && focus.clear ? "focus" : differs && !poor ? "wider" : "stated",
    outsidePoor: poor,
    judged: focus.parts,
    tangled: Boolean(focused) && focus.tangled,
    unjudged,
    measures: { stated: statedMeasures, proposed: measures(list, proposed), focus: focused && measures(list, focused) },
    cuts: { stated: statedCut, proposed: differs ? cut(proposed) : statedCut, focus: focusCut },
    problems,
  };
  withClientLock(f, id, () => writeJson(join(clientDir(f, id), READING_FILE), reading));
  return problems;
}

// What a person sees.

const num = (x: number) => x.toLocaleString("en-US");
const pct = (hits: number, of: number) => `${of ? Math.round((100 * hits) / of) : 0}%`;
const day = (iso: string) => iso.slice(0, 10);
const count = (k: number, one: string, many = `${one}s`) => `${num(k)} ${k === 1 ? one : many}`;
const SMALL = `a small sample (under ${ICP_LIMITS.minCompanies}): it describes them and proves nothing`;

/** "41 of 90 won companies (46%). Of companies inside, 31% were won (41 of 132); outside, 29% (49 of 169)." */
function heldWords(m: Measure, r: Reading): string {
  const of = m.inside.won + m.outside.won;
  if (!of) return "No won company could be placed.";
  const held = `${num(m.inside.won)} of ${count(of, "won company", "won companies")} (${pct(m.inside.won, of)}) are inside${m.unknown.won ? `, and ${num(m.unknown.won)} more can't be placed` : ""}${of < ICP_LIMITS.minCompanies ? `; ${SMALL}` : ""}.`;
  if (!r.counted.companies.lost || !sum(m.inside)) return held;
  const rate = (t: Tally) => `${pct(t.won, sum(t))} (${num(t.won)} of ${num(sum(t))})`;
  const few = Math.min(sum(m.inside), sum(m.outside)) < ICP_LIMITS.minCompanies ? "; too few to compare" : "";
  return `${held} Win rate: ${rate(m.inside)} inside${sum(m.outside) ? `, ${rate(m.outside)} outside${few}` : ", and none outside"}.`;
}

const WHAT: Record<Part, { title: string; blank: string }> = {
  size: { title: "Size", blank: "employee count" },
  countries: { title: "Country", blank: "country" },
  industries: { title: "Industry", blank: "industry" },
};
const partWords = (rule: Rule, p: Part, labels: Labels) => (rule[p] ? limitWords({ size: null, countries: null, industries: null, also: [], [p]: rule[p] }, labels) : "no limit");

/** What was left out of the counts, and why. Every number is companies unless it says deals. */
function leftOut(r: Reading): string[] {
  const c = r.counted;
  const total = sum(c.companies);
  const blanks = PARTS.flatMap((p) => {
    const placedCount = r.groups[p].reduce((s, g) => s + sum(g), 0);
    return r.fields[p] && total > placedCount ? [`${count(total - placedCount, "company", "companies")} with no usable ${WHAT[p].blank} (left out of ${WHAT[p].title.toLowerCase()} only)`] : [];
  });
  return [
    ...blanks,
    ...(c.duplicates ? [`${count(c.duplicates, "duplicate record")} of a company already counted`] : []),
    ...(c.unreadable ? [`${count(c.unreadable, "company", "companies")} Clay didn't return`] : []),
    ...(c.otherWins ? [`${count(c.otherWins, "company", "companies")} won only through renewals, expansions or deals of no known type`] : []),
    ...(c.deals?.unlinked ? [`${count(c.deals.unlinked, "closed deal")} linked to no company${c.deals.checked < c.deals.closed ? `, in a random sample of ${num(c.deals.checked)} of ${num(c.deals.closed)}` : ` (of ${num(c.deals.closed)})`}`] : []),
  ];
}

const andList = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const sampleWords = (r: Reading) => (r.counted.read < r.counted.found ? ` From a random sample of ${num(r.counted.read)} of ${num(r.counted.found)} companies.` : "");
type Choice = "focus" | "wider" | "stated";
/** A rule without its words or its order: two that hold the same companies are the same choice. */
const ruleKey = (r: Rule) => canonical({ size: r.size, countries: r.countries && [...r.countries].sort(), industries: r.industries && [...r.industries].sort() });

/** What a person can choose, at most three, each with the share of past wins it holds and how often it wins inside. */
function optionsOf(r: Reading): Array<{ choice: Choice; rule: Rule; text: string }> {
  const option = (choice: Choice, says: string, rule: Rule, m: Measure) => {
    const of = m.inside.won + m.outside.won;
    const wins = r.counted.companies.lost && sum(m.inside) ? ` and wins ${pct(m.inside.won, sum(m.inside))} of the companies inside (${num(m.inside.won)} of ${num(sum(m.inside))})` : "";
    return { choice, rule, text: `${says}: ${limitWords(rule, r.labels)}. Holds ${pct(m.inside.won, of)} of past wins (${num(m.inside.won)} of ${num(of)})${wins}.` };
  };
  return [
    ...(r.focus && r.measures.focus ? [option("focus", "Focus on where it wins", r.focus, r.measures.focus.all)] : []),
    ...(r.disagree.length && !("problem" in r.cuts.proposed) ? [option("wider", "Widen the stated profile", r.proposed!, r.measures.proposed.all)] : []),
    ...(r.stated ? [option("stated", "Keep the stated profile", r.stated.rule, r.measures.stated.all)] : []),
  ];
}
/** Which choice an option's text is, for a command to name it. */
export const choiceOf = (option: string): Choice => (option.startsWith("Focus") ? "focus" : option.startsWith("Widen") ? "wider" : "stated");

interface View {
  reading: Reading;
  approved: ApprovedProfile | null;
  /** The rule a yes would record; null when there is none to say yes to. */
  rule: Rule | null;
  which: "stated" | "proposed" | "focus" | "approved";
  /** Whether the person still has something to decide. */
  open: boolean;
  asks: boolean;
}

/** An approved profile holds clearly less of the wins than when it was approved. A person who chose a narrow one isn't asked to widen it every time. */
function hasFallen(a: ApprovedProfile, r: Reading): boolean {
  if (!a.held) return true;
  const now = r.measures.stated.all;
  return shareRange(now.inside.won, now.inside.won + now.outside.won).high < a.held.inside.won / Math.max(1, a.held.inside.won + a.held.outside.won);
}

function viewOf(f: Factory, clientId: string): View | null {
  const reading = load(f, clientId, READING_FILE, Reading);
  if (!reading) return null;
  const approved = approvedProfile(f, clientId);
  const runs = (which: "stated" | "proposed" | "focus") => !("problem" in reading.cuts[which]);
  const options = optionsOf(reading);
  const asks = options.length > 1 && runs("stated");
  // Approved on this reading, or read since with nothing new to ask.
  const settled = approved && (approved.readAt === reading.readAt || !asks || options.every((o) => o.choice === "stated" || approved.declined.some((d) => ruleKey(d) === ruleKey(o.rule)) || (o.choice === "wider" && !hasFallen(approved, reading))));
  if (settled) return { reading, approved, rule: approved.rule, which: "approved", open: false, asks: false };
  const best = options.some((o) => o.choice === reading.recommend) ? reading.recommend : "stated";
  const which = asks ? (best === "wider" ? "proposed" : best) : runs("proposed") || !runs("stated") ? "proposed" : "stated";
  const rule = which === "proposed" ? reading.proposed : which === "focus" ? reading.focus : reading.stated!.rule;
  return { reading, approved, rule: runs(which) ? rule : null, which, open: true, asks };
}

const judgedWords = (p: Part, x: Judged, labels: Labels) => (p === "size" ? sizeWords(x.key as SizeRange) : (labels[x.key as string] ?? (x.key as string)));

/** Three short sentences; the numbers are in the options. */
function questionOf(client: ClientConfig, r: Reading): NonNullable<SheetFact["ask"]> {
  const options = optionsOf(r);
  const recommended = options.find((o) => o.choice === r.recommend) ?? options.at(-1)!;
  const m = r.measures.stated.all;
  const dropped = [...PARTS].reverse().flatMap((p) => r.judged[p].dropped.map((x) => judgedWords(p, x, r.labels)));
  const mixed = r.dealTypes.newBusiness.length ? "" : " Renewals and expansions may be in these counts.";
  const finding = r.focus
    ? `${client.name} wins far less often in part of its stated profile: ${andList(dropped)}. ${recommended.choice === "focus" ? `Most of its wins come from ${limitWords(r.focus, r.labels)}.` : "Dropping it isn't recommended, because what is left is too thin to rely on."}`
    : `${client.name}'s stated profile misses ${2 * m.inside.won < m.inside.won + m.outside.won ? "most" : "many"} of the companies it won. ${recommended.choice === "stated" ? "But it wins companies outside it less than half as often, so keeping it is recommended." : "A wider one would hold them."}`;
  return {
    question: `${finding}${mixed} Is the gap on purpose, such as moving upmarket, or should plays follow the wins?`,
    options: options.map((o) => o.text),
    recommended: recommended.text,
  };
}

/** What the evidence says of one stated part, beyond its totals. */
function judgedNotes(r: Reading, p: Part, labels: Labels): string {
  const list = (xs: Judged[]) => xs.map((x) => `${judgedWords(p, x, labels)} (${num(x.won)} won, ${num(x.lost)} lost)`).join(", ");
  const j = r.judged[p];
  const small = j.added.filter((x) => sum(x) < ICP_LIMITS.minCompanies);
  return [
    ...(r.focus && j.dropped.length ? [`Won far less often than the rest, all year: ${list(j.dropped)}.`] : []),
    ...(r.focus && j.added.length ? [`Won far more often: ${list(j.added)}.${small.length ? ` ${andList(small.map((x) => judgedWords(p, x, labels)))} ${small.length === 1 ? "is a small group" : "are small groups"}, but clearly ahead even allowing for chance.` : ""}`] : []),
    ...(j.unsteady.length ? [`Low, but one quarter explains it or its deals are too recent, so kept: ${list(j.unsteady)}.`] : []),
    ...(j.few.length ? [`Too few to judge, so kept: ${list(j.few)}.`] : []),
  ].map((x) => ` ${x}`).join("");
}

function section(f: Factory, clientId: string): SheetSection | null {
  const v = viewOf(f, clientId);
  if (!v) return null;
  const { reading: r, approved, rule } = v;
  const client = loadClient(f, clientId);
  const labels = { ...approved?.labels, ...r.labels };
  const state = v.open ? "proposed" as const : "confirmed" as const;
  const facts: SheetFact[] = [];
  const fact = (key: string, says: string, evidence: string, s: SheetFact["state"], ask?: SheetFact["ask"]) => facts.push({ key, says, evidence, state: s, asOf: r.readAt, ...(ask ? { ask } : {}) });

  const window = r.windowDays ? "in the last 12 months" : "over all time";
  const basis = `${num(r.counted.companies.won)} won and ${num(r.counted.companies.lost)} lost companies ${window}.${sampleWords(r)}`;
  const from = r.stated ? `Stated in ${r.stated.source}.` : "No profile is stated.";
  if (rule) {
    // A reading taken since the approval measured the approved rule again.
    const again = v.which === "approved" && r.readAt !== approved!.readAt && canonical(r.stated?.rule) === canonical(rule);
    const newer = again && !("problem" in r.cuts.stated) ? r.cuts.stated : null;
    const cut = newer ?? (v.which === "approved" ? approved!.cut : (r.cuts[v.which] as CheckedCut));
    const held = v.which !== "approved" ? r.measures[v.which]!.all : again ? r.measures.stated.all : approved!.held;
    const unjudged = v.open && r.unjudged ? ` Nothing stated was judged for dropping: ${r.unjudged}.` : "";
    const tangled = v.open && r.tangled ? ` The ${andList(PARTS.filter((p) => r.judged[p].dropped.length).map((p) => ({ size: "sizes", countries: "countries", industries: "industries" })[p]))} it wins least in are mostly the same companies, so the deals can't say which of them is the cause.` : "";
    const failed = r.disagree.length && "problem" in r.cuts.proposed ? ` The wins disagree with it, but a wider profile couldn't be proposed: ${r.cuts.proposed.problem}.` : "";
    const matches = `${count(cut.count, "company", "companies")} in Clay ${cut.count === 1 ? "matches" : "match"} it (counted ${day(cut.countedAt)}).${v.open ? failed : ""}`;
    const who = v.which === "approved" ? `Approved by ${approved!.by} on ${day(approved!.at)}.` : from;
    fact("rule", ruleSentence(rule, labels), `${who} ${held ? heldWords(held, r) : "It was corrected by hand, so its share of the wins is counted at the next reading."} ${matches} Counted: ${basis}${unjudged}${tangled}`, state, v.asks ? questionOf(client, r) : undefined);
  } else {
    const cut = r.cuts[v.which === "approved" ? "proposed" : v.which];
    const why = !r.stated && !(r.proposed && hasLimit(r.proposed))
      ? `Nothing is stated, and the ${count(r.counted.companies.won, "won company", "won companies")} here ${sum(r.counted.companies) && r.counted.companies.won >= ICP_LIMITS.minCompanies ? "share no size, country or industry" : "are too few to propose one from"}.`
      : `${from} ${"problem" in cut ? `It can't be a filter a play runs: ${cut.problem}.` : ""}`;
    fact("rule", "There is no profile to approve yet.", `${why} Counted: ${basis}`, "gap");
  }

  for (const p of PARTS) {
    const { title, blank } = WHAT[p];
    const shown = rule ?? r.stated?.rule ?? null;
    if (!r.fields[p]) {
      fact(p, `${title} can't be checked: Clay's companies have no readable ${blank} field.`, r.problems.find((x) => x.includes(` ${blank} `)) ?? "", "gap");
      continue;
    }
    const unread = p === "industries" ? undefined : r.stated?.unread[p];
    if (unread && !shown?.[p]) {
      fact(p, `${title}: the stated profile can't be read as a limit, because ${unread}.`, `${from} ${topWords(r, p)}`, "gap");
      continue;
    }
    const was = r.stated?.rule[p];
    const changed = shown && r.stated && canonical(shown[p]) !== canonical(was) && v.open;
    const evidence = was ? `The stated ${partWords(r.stated!.rule, p, labels)}: ${heldWords(r.measures.stated[p], r)} ` : "Nothing is stated. ";
    fact(p, `${title}: ${shown ? partWords(shown, p, labels) : "no limit"}${changed ? ` (stated: ${partWords(r.stated!.rule, p, labels)})` : ""}`, `${evidence}${topWords(r, p)}${v.open ? judgedNotes(r, p, labels) : ""}`.trim(), rule ? state : "gap");
  }
  const also = (rule ?? r.stated?.rule)?.also ?? [];
  if (also.length) fact("also", `Also, as stated: ${also.join("; ")}.`, "No field gw reads says this, so it is kept in the rule as written and not counted.", rule ? state : "gap");

  const t = r.dealTypes;
  const listed = [...t.newBusiness, ...t.other, ...t.unknown];
  const both = (x: Tally) => `${num(x.won)} won, ${num(x.lost)} lost`;
  if (t.newBusiness.length) {
    const counts = t.counts!;
    fact("deal_type", `New business (${orList(t.newBusiness.map((x) => `"${x}"`))}) is counted apart from renewals and expansions.`, `Companies with a deal of each kind: new business ${both(counts.newBusiness)}; renewals and expansions ${both(counts.other)}; no known type ${both(counts.unknown)}. A company can be in more than one.`, state);
  } else {
    fact("deal_type", "New business can't be told apart from renewals and expansions, so both are in these counts.", listed.length ? `The deal types in Clay don't say which is which: ${listed.slice(0, 6).map((x) => `"${x}"`).join(", ")}${listed.length > 6 ? ` and ${num(listed.length - 6)} more` : ""}.` : "Clay's deals have no type field with values.", "gap");
  }
  const out = leftOut(r);
  if (out.length) fact("left_out", `Left out of the counts: ${out.join("; ")}.`, `Of ${count(r.counted.found, "company", "companies")} with a closed deal ${window}. A blank is never evidence.`, "gap");
  return { id: "icp", title: "Ideal customer profile", facts, hash: sha256([canonical({ rule, newBusiness: t.newBusiness })]) };
}

/** The groups most wins came from: "Most won: 51–200 (40), 201–500 (21)". */
function topWords(r: Reading, p: Part): string {
  const top = [...r.groups[p]].filter((g) => g.won && g.label !== "all others").sort((a, b) => b.won - a.won).slice(0, 3);
  return top.length ? `Most won: ${top.map((g) => `${g.label} (${num(g.won)})`).join(", ")}.` : "";
}

export interface EvidenceTable {
  title: string;
  rows: Array<{ label: string; won: number; lost: number; rate: string }>;
}

/** The counts behind the facts, for a person: won and lost companies by size, country and industry. */
export function evidenceTables(f: Factory, clientId: string): EvidenceTable[] {
  const r = load(f, clientId, READING_FILE, Reading);
  if (!r) return [];
  return PARTS.flatMap((p) => {
    const rows = r.groups[p].filter((g) => sum(g)).map((g) => ({ ...g, rate: sum(g) < ICP_LIMITS.minCompanies ? `${pct(g.won, sum(g))} (few)` : pct(g.won, sum(g)) }));
    return rows.length ? [{ title: WHAT[p].title, rows }] : [];
  });
}

/** What the last reading couldn't read, in plain words. */
export const readingProblems = (f: Factory, clientId: string): string[] => load(f, clientId, READING_FILE, Reading)?.problems ?? [];

// Approving.

const CORRECTABLE = ["rule", ...PARTS, "also", "deal_type"];
const ANY = /^(?:any|all|none|no limit)$/i;

function correctedValues(reading: Reading, p: "countries" | "industries", text: string): string[] | null {
  if (ANY.test(text.trim())) return null;
  const field = reading.fields[p];
  const known = new Set((field?.values ?? []).map(p === "countries" ? countryKey : valueKey));
  const wanted = text.split(/,|\bor\b|\band\b(?=[^,]*$)/i).map((x) => x.trim()).filter(Boolean);
  // "Hospital and Health Care" is one industry: take the text whole when it is.
  const keys = (known.has(valueKey(text)) ? [text] : wanted).map(p === "countries" ? countryKey : valueKey);
  const missing = keys.filter((k) => !known.has(k));
  if (missing.length) throw new FactoryError(`Not saved: no company in Clay has the ${WHAT[p].blank} ${orList(missing.map((x) => `"${x}"`))}. The most common: ${[...known].slice(0, 8).map((k) => reading.labels[k] ?? k).join(", ")}.`);
  if (!keys.length) throw new FactoryError(`Not saved: ${p} needs one or more names, or "any".`);
  return [...new Set(keys)];
}

function accept(f: Factory, clientId: string, corrections: Record<string, string>, by: string): void {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Approving a customer profile needs a person at the terminal, outside a play stage.");
  const client = loadClient(f, clientId);
  withClientLock(f, clientId, () => {
    const v = viewOf(f, clientId);
    if (!v) throw new FactoryError(`Nothing has been read for ${clientId} yet. Run gw client icp ${clientId} first.`);
    const r = v.reading;
    const unknown = Object.keys(corrections).filter((k) => !CORRECTABLE.includes(k));
    if (unknown.length) throw new FactoryError(`Not saved: ${orList(unknown.map((k) => `"${k}"`))} can't be corrected here. You can correct ${orList(CORRECTABLE)}.`);
    const { deal_type: dealType, rule: ruleText, ...parts } = corrections;
    if (dealType !== undefined) {
      if (ruleText !== undefined || Object.keys(parts).length) throw new FactoryError("Not saved: a new deal type changes every count, so correct deal_type alone, look at the new counts, then approve.");
      return saveDealTypes(f, clientId, r, dealType);
    }
    if ("problem" in r.cuts.proposed && r.cuts.proposed.problem === REREAD) throw new FactoryError(`Not saved: ${REREAD}. Run gw client icp ${clientId} --refresh.`);
    const options = optionsOf(r);
    let rule = v.rule ?? r.proposed ?? { size: null, countries: null, industries: null, also: [] };
    const said = ruleText?.trim();
    if (said !== undefined) {
      const chosen = options.find((o) => said === o.text || said === o.choice);
      if (chosen) rule = chosen.rule;
      else {
        const typed = parseStated(said, (r.fields.industries?.values ?? []).map(valueKey));
        if (Object.keys(typed.unread).length || !hasLimit(typed.rule)) throw new FactoryError(`Not saved: "${said}" doesn't read as a profile${typed.unread.size ? `: ${typed.unread.size}` : typed.unread.countries ? `: ${typed.unread.countries}` : ""}. Say ${orList(options.map((o) => `"${o.choice}"`))}, or give one like "50-1,000 employees in the United States or Canada".`);
        rule = typed.rule;
      }
    }
    if (parts.size !== undefined) {
      const size = ANY.test(parts.size.trim()) ? null : parseSize(parts.size);
      if (!size && !ANY.test(parts.size.trim())) throw new FactoryError(`Not saved: "${parts.size}" isn't one size range. Give one like "50-1,000", "200+" or "any".`);
      rule = { ...rule, size };
    }
    for (const p of ["countries", "industries"] as const) if (parts[p] !== undefined) rule = { ...rule, [p]: correctedValues(r, p, parts[p]!) };
    if (parts.also !== undefined) rule = { ...rule, also: ANY.test(parts.also.trim()) ? [] : parts.also.split(";").map((x) => x.trim()).filter(Boolean) };

    const same = (x: Rule | null | undefined) => Boolean(x) && ruleKey(x!) === ruleKey(rule);
    const shown = [{ rule: r.proposed, cut: r.cuts.proposed, held: r.measures.proposed.all }, { rule: r.focus, cut: r.cuts.focus, held: r.measures.focus?.all ?? null }, { rule: r.stated?.rule, cut: r.cuts.stated, held: r.measures.stated.all }].find((x) => same(x.rule) && !("problem" in x.cut));
    // Counted already for the rules a person was shown; a corrected one is counted now, and refused when Clay can't.
    const cut = shown?.cut ?? checkedCut(callOptions(f, client), rule, r.fields);
    if ("problem" in cut) throw new FactoryError(`Not saved: a play couldn't run this profile, because ${cut.problem}.`);
    const sentence = ruleSentence(rule, r.labels);
    const implementation = `Filter on companies: \`${JSON.stringify(cut.filter)}\`; the same as a query: \`${cut.query}\`. ${count(cut.count, "company", "companies")} on ${day(cut.countedAt)}.`;
    const standard = loadStandards(f, clientId).find((s) => s.key === ICP_STANDARD);
    // A new version makes every play in flight answer to it, so only a changed rule writes one.
    if (standard?.rule !== sentence || !standard.implementation.includes(JSON.stringify(cut.filter))) setStandard(f, clientId, { key: ICP_STANDARD, rule: sentence, implementation, by });
    const approved: ApprovedProfile = {
      rule, sentence, labels: Object.fromEntries([...(rule.countries ?? []), ...(rule.industries ?? [])].map((k) => [k, r.labels[k] ?? k])),
      sizeField: r.fields.size?.id ?? null,
      cut,
      readAt: r.readAt,
      held: shown?.held ?? null,
      declined: [...(v.approved?.declined ?? []), ...options.filter((o) => o.choice !== "stated").map((o) => o.rule)].filter((x, i, all) => !same(x) && all.findIndex((y) => ruleKey(y) === ruleKey(x)) === i),
      by, at: nowIso(),
    };
    writeJson(join(clientDir(f, clientId), APPROVED_FILE), Approved.parse(approved));
  });
}

const REREAD = "the deals have to be read again with the deal types you named";
/** Records which deal types are new business. The next reading counts by them; until then there is nothing to approve. */
function saveDealTypes(f: Factory, clientId: string, r: Reading, text: string): void {
  const all = [...r.dealTypes.newBusiness, ...r.dealTypes.other, ...r.dealTypes.unknown];
  const wanted = text.split(",").map((x) => x.trim()).filter(Boolean);
  const missing = wanted.filter((x) => !all.includes(x));
  if (!wanted.length || missing.length) throw new FactoryError(`Not saved: ${missing.length ? `Clay's deals have no type ${orList(missing.map((x) => `"${x}"`))}` : "name one or more deal types"}. The types: ${all.slice(0, 12).map((x) => `"${x}"`).join(", ") || "none"}.`);
  const problem = { problem: REREAD };
  const next: Reading = { ...r, dealTypes: { ...r.dealTypes, newBusiness: wanted, other: all.filter((x) => !wanted.includes(x)), unknown: [], byPerson: true, counts: { newBusiness: zero(), other: zero(), unknown: zero() } }, disagree: [], focus: null, cuts: { stated: problem, proposed: problem, focus: problem } };
  writeJson(join(clientDir(f, clientId), READING_FILE), next);
}

export const icpPart: ClientPart = { id: "icp", collect, section, accept };

// Gate A.

/** The size limits a filter sets on one field, whichever way it is nested. */
function filterSize(node: unknown, field: string): SizeRange | null {
  const x = node as { items?: unknown[]; combinationMode?: unknown; key?: unknown; operator?: unknown; value?: unknown } | null;
  if (!x || typeof x !== "object") return null;
  if (Array.isArray(x.items)) {
    if (x.combinationMode === "Or") return null;
    const inner = x.items.flatMap((i) => filterSize(i, field) ?? []);
    if (!inner.length) return null;
    const edge = (key: "min" | "max") => inner.map((i) => i[key]).find((e) => e !== null) ?? null;
    return { min: edge("min"), max: edge("max") };
  }
  if (x.key !== field || typeof x.value !== "number") return null;
  if (/^GreaterThan/.test(String(x.operator))) return { min: x.value, max: null };
  return /^LessThan/.test(String(x.operator)) ? { min: null, max: x.value } : null;
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null; // missing, or reported by its own check
  }
}

/** What the play aims at, from the files its stages wrote: its own answer to the profile requirement, else its filter. */
function playAim(dir: string, a: ApprovedProfile): Pick<Rule, "size" | "countries"> {
  const answer = loadRequirements(dir)?.requirements.find((x) => x.key === ICP_STANDARD)?.answer ?? "";
  const { rule } = parseStated(answer);
  if (rule.size || rule.countries || !a.sizeField) return rule;
  const prereqs = readJsonFile(join(dir, "prereqs.json"))?.audiences;
  const filters = [readJsonFile(join(dir, "segment.json"))?.filter, ...(Array.isArray(prereqs) ? prereqs.filter((x: { role?: unknown }) => x?.role === "source").map((x: { filter?: unknown }) => x.filter) : [])];
  return { size: filters.flatMap((x) => filterSize(x, a.sizeField!) ?? [])[0] ?? null, countries: null };
}

/**
 * One line for Gate A when a play leaves the approved profile: its own reason when its plan maps the standard as n/a, or
 * what it aims at when that reaches outside. Null when it stays inside, says nothing, or no profile is approved. It reads
 * the snapshot the play was planned from.
 */
export function profileDeparture(f: Factory, play: PlayState): string | null {
  const dir = playDir(f, play);
  const path = join(dir, ".greenware", "context", "client", APPROVED_FILE);
  if (!existsSync(path)) return null;
  const a = inForce(parseClientJson(readFileSync(path, "utf8"), Approved, clientOfPlay(dir), APPROVED_FILE), standardsIn(dir));
  if (!a) return null;
  const head = `This play departs from ${play.client}'s approved customer profile (${limitWords(a.rule, a.labels)})`;
  const planFile = join(dir, play.deliverable === "workflow" ? "plan.md" : "spec.md");
  const mapping = existsSync(planFile) ? standardMapping(readFileSync(planFile, "utf8"), ICP_STANDARD) : undefined;
  if (mapping?.notApplicable) return `${head}: ${mapping.reason.trim() || "its plan gives no reason"}`;
  const aim = playAim(dir, a);
  const wider = aim.size && a.rule.size && ((a.rule.size.min ?? 0) > (aim.size.min ?? 0) || (a.rule.size.max ?? Infinity) < (aim.size.max ?? Infinity));
  const elsewhere = a.rule.countries ? (aim.countries ?? []).filter((c) => !a.rule.countries!.includes(c)) : [];
  if (!wider && !elsewhere.length) return null;
  return `${head}: it aims at ${[wider ? sizeWords(aim.size!) : "", elsewhere.length ? orList(elsewhere) : ""].filter(Boolean).join(", and at ")}`;
}
