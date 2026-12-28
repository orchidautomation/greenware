import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ClayCallOptions, type ClayCallResult, clayx, clayxReads } from "../clay/clayx.ts";
import {
  add, type Band, clear, type Company, extend, ICP_LIMITS, judge, type Judged, type Measure, measures, type Part, PARTS, placed, QUARTERS, shareRange, sum, suspects, type Tally, tallyOf, without, zero,
} from "./icp-evidence.ts";
import { type ClientPart, MADE_FROM, madeFrom, pickedIn, type ReadBack, readFrom, readHere, type SheetFact, type SheetSection } from "./client-facts.ts";
import { clientDir, type Factory, FactoryError, loadClient, normalizeDomain } from "./factory.ts";
import { collectFieldMeanings, isRecordType, meaningsRead, newBusiness, RECORD_TYPES } from "./field-meanings.ts";
import { isMapped, loadFieldMap } from "./fields.ts";
import { gateBStandardsProblem } from "./gates.ts";
import { nowIso, readFile, sha256, writeJson } from "./fsutil.ts";
import { bare, barsIn, blocksAlone, blocksOf, covers, denies, type Doubt, doubtfulSign, exclusionsIn, headingMode, isMarket, kept, labelOf, leaveOut, Masked, namesSomething, parseStated, rulesOut, saysNo as mayRuleOut, type Bars, type Settled, type Stated, unreadWords } from "./icp-read.ts";
import { AgentReading, linesAlone, ReadLine, readTogether } from "./icp-reading.ts";
import {
  andList, countryKey, countryName, isCountry, isShared, type Cut, type CutField, type CutFields, crmLabel, hasLimit, isNumeric, type Labels, limitWords, orList, overlaps, parseSize, type Rule, ruleCut, ruleSentence, type SizeRange, sizeWords, storedSize, targetWords, valueKey, whichPlace,
} from "./icp-rule.ts";
import { canonical } from "./integrity.ts";
import { withoutEmails } from "./contact-details.ts";
import { listPlays, playDir, refString } from "./play.ts";
import { shellArg } from "./printable.ts";
import { holdsMarker } from "./private-data.ts";
import { changeCommand } from "./questions.ts";
import { loadRequirements } from "./requirements.ts";
import type { ClientConfig, PlayState } from "./schemas.ts";
import { stageDef } from "./pipeline.ts";
import { refuseSecrets, secretKinds } from "./secrets.ts";
import { findsMore, standingLine, standingOf, withRest } from "./icp-aim.ts";
import { ClientFileError, howToApply, ICP_FILTER, ICP_HOW, loadStandards, NOT_KNOWN, parseClientJson, parseClientLine, ProposedStandards, retireProposal, setStandard, shownRule, type Standard, standardMapping, standardsIn, withClientLock } from "./standards.ts";
import { section as markdownSection } from "./validate.ts";

/**
 * The client's ideal customer profile, checked against the companies it won and lost (ORCHID-745). The engine counts,
 * with free, read-only Clay calls; no model is involved. The evidence starts the decision and never makes it: a client
 * may be moving upmarket on purpose, so a person approves the profile. Three rules hold throughout: what is saved is what
 * the person read (`hash`); an exclusion is never lost or contradicted; and what the deals can't settle stays as stated.
 *
 * `icp.proposed.json` is the last reading and what it proposes; like every `.proposed.` file, no stage reads it. A
 * person's yes writes `icp.json` (the rule, its filter and its count) and the client's `icp.company.default` standard,
 * which every stage already reads and every plan already maps. Both hold counts, never a record.
 */

export { ICP_LIMITS } from "./icp-evidence.ts";

export const ICP_STANDARD = "icp.company.default";
const READING_FILE = "icp.proposed.json";
export const APPROVED_FILE = "icp.json";
const AGENT_FILE = "icp-reading.proposed.json";

/** LinkedIn's size bands, which most CRMs and providers use. */
const BANDS: readonly Band[] = [[1, 10], [11, 50], [51, 200], [201, 500], [501, 1000], [1001, 5000], [5001, 10_000], [10_001, Infinity]].map(([lo, hi]) => ({ lo: lo!, hi: hi! }));
const MAX_BANDS = 30;
const GROUPS_SHOWN = 8;
/** Stated markets asked about their open deals: one count each. */
const MAX_QUIET = 20;

// What is on disk.

const TallySchema = z.object({ won: z.number(), lost: z.number() });
/** Null: Clay refused the count. */
const CountSchema = z.object({ won: z.number().nullable(), lost: z.number().nullable() });
const MeasureSchema = z.object({ inside: TallySchema, outside: TallySchema, unknown: TallySchema });
const SizeSchema = z.object({ min: z.number().nullable(), max: z.number().nullable() });
const RuleSchema = z.object({ size: SizeSchema.nullable(), countries: z.array(z.string()).nullable(), industries: z.array(z.string()).nullable(), also: z.array(z.string()) });
const SettledSchema = z.object({ words: z.string(), countries: z.array(z.string()), industries: z.array(z.string()), sizes: z.array(SizeSchema), vague: z.boolean(), only: z.object({ size: z.literal(true).optional(), countries: z.array(z.string()).optional(), industries: z.array(z.string()).optional() }).default({}) });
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

const JudgedList = z.array(z.object({ part: z.enum(PARTS), key: z.union([z.string(), SizeSchema]), won: z.number(), lost: z.number(), may: z.number().optional() }));
const CutOrProblem = z.union([CheckedCut, z.object({ problem: z.string() })]);
const RuleMeasures = byPart(MeasureSchema).extend({ all: MeasureSchema });

const Reading = z.object({
  readAt: z.string(),
  /** The Clay workspace it was read from. */
  workspace: z.string().optional(),
  windowDays: z.number().nullable(),
  /** The company fields the rule reads, with the values the text ones hold. */
  fields: z.object({ size: FieldSchema.optional(), countries: FieldSchema.optional(), industries: FieldSchema.optional() }),
  labels: z.record(z.string(), z.string()),
  /**
   * Which deal types are new business is the sheet's to say (`fields.new_business`, src/core/field-meanings.ts): here is
   * only what was counted by it. `by` tells whether it has changed since; null when nothing told new business apart.
   */
  dealTypes: z.object({
    by: z.string().nullable(),
    counts: z.object({ newBusiness: CountSchema, other: CountSchema, unknown: CountSchema }).nullable(),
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
  stated: z.object({
    source: z.string(),
    text: z.string(),
    /** What the client's standard says about applying it, beside any filter gw wrote. */
    how: z.string(),
    rule: RuleSchema,
    unread: z.object({ size: z.string().optional(), countries: z.string().optional(), industries: z.string().optional() }),
    /** The client's lines that aren't settled: a person says what they mean before anything is saved. */
    doubt: z.array(z.object({ heading: z.string().nullable(), lines: z.array(z.string()), words: z.array(z.string()) })).default([]),
    /** The lines the onboarding agent read, each with what it made of it. Empty when gw read everything alone. */
    lines: z.array(ReadLine).default([]),
    settled: z.array(SettledSchema).default([]),
    /** Which of the agent's readings that was. */
    agentAt: z.string().nullable().default(null),
  }).nullable(),
  /**
   * The one change the deals suggest. `focus`: without what keeps losing, and with what wins instead. `wider`: with what
   * holds the wins the stated profile misses; the whole proposal when nothing is stated. Null when nothing is.
   */
  change: z.object({
    kind: z.enum(["focus", "wider"]),
    rule: RuleSchema,
    dropped: JudgedList,
    added: JudgedList,
    /** Everything dropped, as one, and everyone else. */
    group: TallySchema,
    rest: TallySchema,
    /** Won companies the stated profile holds and this one doesn't, and their share of the value won when Clay has amounts. */
    givesUp: z.number(),
    value: z.number().nullable(),
    measures: RuleMeasures,
    cut: CheckedCut,
  }).nullable(),
  /** Words that may be limits and that nobody has settled, quoted. While there is one, nothing is recommended or suggested. */
  unclear: z.array(z.string()),
  /** Why the change isn't recommended. Null when it is, or when there is none. */
  doubt: z.string().nullable(),
  /** What a person should know before deciding, one line each. */
  notes: z.array(z.string()),
  measures: RuleMeasures,
  cut: CutOrProblem,
  /** What gw showed lately, by its hash, so a refused yes can say what the person had read. */
  seen: z.array(z.object({ hash: z.string(), says: z.array(z.string()), at: z.string() })),
  /** Corrections a person was shown and hasn't saved: `hash` saves exactly this one, on the reading (`base`) it corrects. */
  drafts: z.array(z.object({ hash: z.string(), base: z.string(), given: z.record(z.string(), z.string()), rule: RuleSchema, how: z.string(), cut: CheckedCut, settled: z.array(SettledSchema).default([]) })),
  /** What Clay couldn't say, in plain words. */
  problems: z.array(z.string()),
  /** Those of them that another reading won't change. */
  lasting: z.array(z.string()).default([]),
});
type Reading = z.infer<typeof Reading>;

const Approved = z.object({
  rule: RuleSchema,
  sentence: z.string(),
  /** What the standard already said about applying it, kept after the filter. */
  how: z.string(),
  labels: z.record(z.string(), z.string()),
  /** What the person agreed the rule's own words mean, where gw can't tell from them alone, so it isn't asked again. */
  settled: z.array(SettledSchema).default([]),
  /** The company field each part is read from, so a play's own filter can be compared with it. */
  fields: z.object({ size: z.string(), countries: z.string(), industries: z.string() }).partial().default({}),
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

/** The approved profile as a stage's context has it: what was counted for it is of the Clay workspace it was counted in. */
const ForStage = Approved.extend({ cut: CheckedCut.pick({ filter: true, query: true }) });
type ForStage = z.infer<typeof ForStage>;
export function writeProfileContext(dir: string): void {
  const file = join(dir, APPROVED_FILE);
  const copy = existsSync(file) ? ForStage.safeParse(readJsonFile(file)) : null;
  if (copy?.success) writeJson(file, { ...copy.data, held: null });
}

function load<S extends z.ZodType>(f: Factory, clientId: string, file: string, schema: S): z.infer<S> | null {
  const p = join(clientDir(f, clientId), file);
  return existsSync(p) ? parseClientJson(readFile(p), schema, clientId, file) : null;
}

/** The last reading, unless it was of another workspace than the client is pinned to now. */
const lastReading = (f: Factory, clientId: string): Reading | null => {
  const r = load(f, clientId, READING_FILE, Reading);
  return r && readHere(loadClient(f, clientId), r.workspace) ? r : null;
};

/** How the standard names the filter: what every stage reads beside the rule. */
const filterWords = (cut: Pick<CheckedCut, "filter" | "query">, how: string): string => `${ICP_FILTER}${JSON.stringify(cut.filter)}\`; the same as a query: \`${cut.query}\`.${how ? ` ${ICP_HOW}${how}` : ""}`;

/** The approval stands while the standard still holds the rule and the filter that were approved. Changing either restates the profile. */
const inForce = <A extends ForStage>(a: A | null, standards: Standard[]): A | null => {
  const s = standards.find((x) => x.key === ICP_STANDARD);
  return a && s?.rule === a.sentence && s.implementation === filterWords(a.cut, a.how) ? a : null;
};

/** The profile a person approved for this client, or null when none is in force. */
export function approvedProfile(f: Factory, clientId: string): ApprovedProfile | null {
  return inForce(load(f, clientId, APPROVED_FILE, Approved), loadStandards(f, clientId));
}

/** Why an approved profile is no longer followed, in one line. Null when it is, or none was ever approved. */
export function approvalEnded(f: Factory, clientId: string): string | null {
  const a = load(f, clientId, APPROVED_FILE, Approved);
  if (!a || approvedProfile(f, clientId)) return null;
  const s = loadStandards(f, clientId).find((x) => x.key === ICP_STANDARD);
  return `The profile ${a.by} approved on ${day(a.at)} is no longer in force: ${s ? `${s.by} changed the ${ICP_STANDARD} standard's ${s.rule === a.sentence ? "filter or how it is applied" : "rule"} (v${s.version}, ${day(s.at)})` : `the ${ICP_STANDARD} standard is gone`}. Approve one again for plays to follow it.`;
}

/** The standard that says who the client sells to isn't known yet, while it is in force. */
export const notKnown = (f: Factory, clientId: string): Standard | null => loadStandards(f, clientId).find((x) => x.key === ICP_STANDARD && x.rule.startsWith(NOT_KNOWN)) ?? null;
const Kept = z.object({ key: z.string(), rule: z.string(), implementation: z.string().default(""), version: z.number() });
/** A rule as a statement of the profile. A file written before rules held no email address may have one. */
const from = (source: string, s: { rule: string; implementation: string }): StatedText => ({ source, text: withoutEmails(s.rule), how: withoutEmails(howToApply(s.implementation)) });
/** What the client's own standard says of its profile, or said before somebody approved "not known yet": that is still what was stated. */
function standardSaid(f: Factory, clientId: string): StatedText | null {
  let s: z.infer<typeof Kept> | undefined = loadStandards(f, clientId).find((x) => x.key === ICP_STANDARD);
  if (s?.rule.startsWith(NOT_KNOWN)) {
    const file = "standards-history.jsonl";
    const lines = readFile(join(clientDir(f, clientId), file)).split("\n");
    s = lines.flatMap((x, i) => (x.trim() ? [parseClientLine(x, i, Kept, clientId, file)] : [])).filter((x) => x.key === ICP_STANDARD && !x.rule.startsWith(NOT_KNOWN)).at(-1);
  }
  return s ? from(`the ${ICP_STANDARD} standard (v${s.version})`, s) : null;
}

// Clay.

type Read = (argsList: string[][]) => Promise<ClayCallResult[]>;
const MAX_WAIT_S = 60;

export const callOptions = (f: Factory, client: ClientConfig): ClayCallOptions => ({ factory: f, client, stage: "human", mode: f.config.clay });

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

/**
 * Every id a query matches, in the largest pages Clay gives, up to `maxIds`. `total` is Clay's own count. A page that
 * can't be read makes the whole list unread: the ids before it are never taken for all of them.
 */
async function idsOf(read: Read, query: string): Promise<{ ids: number[]; total: number } | { problem: string }> {
  const [counted] = await read([["audiences", "records", "search-count", "--query", query.replace(/^select/, "count")]]);
  const total = countOf(counted!);
  if (total === null) return { problem: clayError(counted!).message };
  const ids = new Set<number>();
  let cursor: string | undefined;
  while (total && ids.size < ICP_LIMITS.maxIds) {
    const [page] = await read([["audiences", "records", "search-ids", "--query", query, "--limit", String(ICP_LIMITS.pageIds), ...(cursor ? ["--cursor", cursor] : [])]]);
    const body = page!.json as { data?: unknown; cursor?: unknown } | undefined;
    if (page!.exitCode !== 0) return { problem: clayError(page!).message };
    if (!Array.isArray(body?.data)) return { problem: "a page of its list held no ids" };
    const before = ids.size;
    for (const id of body.data) if (typeof id === "number") ids.add(id);
    if (typeof body.cursor !== "string" || !body.cursor) break;
    // More is promised, and nothing new came: asking on would repeat for ever.
    if (ids.size === before && ids.size >= total) break;
    if (ids.size === before) return { problem: "a page of its list repeated the one before" };
    cursor = body.cursor;
  }
  return { ids: [...ids], total };
}
/** Clay's count and its list disagree, in words. Null when they agree, or when gw stopped reading at its own limit. */
const miscounted = (got: { ids: number[]; total: number }, what: string): string | null =>
  got.ids.length === got.total || got.ids.length >= ICP_LIMITS.maxIds ? null : `Clay counts ${num(got.total)} ${what} and lists ${num(got.ids.length)}, so these counts may be off by the difference`;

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
  won: { concepts: [], names: ["is won", "won"] },
  closed: { concepts: [], names: ["is closed", "closed"] },
  closeDate: { concepts: [], names: ["close date", "closedate", "closed date"] },
  amount: { concepts: [], names: ["amount", "deal amount", "deal value", "deal size", "value"] },
} as const;

export function fieldsNamed(f: Factory, clientId: string, all: FieldInfo[], entity: "companies" | "deals", what: keyof typeof FIELD_NAMES): FieldInfo[] {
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

export function fieldList(r: ClayCallResult): FieldInfo[] | null {
  const data = (r.json as { data?: Array<{ id?: unknown; name?: unknown; dataType?: unknown; fillRate?: { percentage?: unknown } | null }> } | undefined)?.data;
  if (r.exitCode !== 0 || !Array.isArray(data)) return null;
  return data.map((x) => ({ id: String(x.id), name: String(x.name ?? x.id), dataType: String(x.dataType ?? "text"), fill: Number(x.fillRate?.percentage ?? 0) || 0 })).filter((x) => /^\w+$/.test(x.id));
}

interface FieldValues {
  values: Array<{ value: string; count: number }>;
  blank: number;
  truncated: boolean;
}
export const VALUES_LISTED = 5_000;

export function valueList(r: ClayCallResult): FieldValues | null {
  const body = r.json as { data?: Array<{ value?: unknown; count?: unknown }>; truncated?: unknown } | undefined;
  if (r.exitCode !== 0 || !Array.isArray(body?.data)) return null;
  const rows = body.data.map((x) => ({ value: x.value === null || x.value === undefined ? "" : String(x.value), count: Number(x.count) || 0 }));
  return { values: rows.filter((x) => x.value.trim()), blank: rows.filter((x) => !x.value.trim()).reduce((s, x) => s + x.count, 0), truncated: body.truncated === true };
}

type DealTypes = ReturnType<typeof newBusiness>;
/** Names what deals are counted by: another field or other values make every count out of date. */
const typesKey = (t: DealTypes): string | null => (t?.values.length ? sha256([canonical([t.field.id, [...t.values].sort()])]).slice(0, HASH) : null);

// Collecting.

export interface StatedText {
  source: string;
  text: string;
  how: string;
}

/** The onboarding agent's reading of the client's words, as research left it. */
const AgentFile = AgentReading.extend({
  at: z.string(),
  source: z.string(),
  /** The words it read. It says nothing about any others. */
  text: z.string(),
  /** The ICP sections research left in CLAUDE.md and its proposal: a person's edit since then is newer than what was read. */
  beside: z.array(z.string()),
});
type AgentFile = z.infer<typeof AgentFile>;
const agentReading = (f: Factory, clientId: string): AgentFile | null => load(f, clientId, AGENT_FILE, AgentFile);
const ICP_HEADING = "## ICP";
const icpIn = (path: string): string => (existsSync(path) ? markdownSection(readFile(path), ICP_HEADING) : "");
const icpHash = (path: string): string => sha256([icpIn(path)]);
export const IN_CONTEXT = "CLAUDE.md";
const APPROVED_SOURCE = "the profile you approved";
/** Keeps the agent's reading of a client's stated profile, for `gw client icp` to check and show. */
export function keepAgentReading(f: Factory, clientId: string, stated: { source: string; text: string }, reading: z.infer<typeof AgentReading>): void {
  const dir = clientDir(f, clientId);
  const beside = ["CLAUDE.md", "CLAUDE.proposed.md"].map((x) => icpHash(join(dir, x)));
  withClientLock(f, clientId, () => writeJson(join(dir, AGENT_FILE), AgentFile.parse({ ...reading, at: nowIso(), source: stated.source, text: stated.text, beside })));
}
/** Where the client's own words are, when the agent read those: they come before research's rewording of them. */
function clientsOwn(f: Factory, clientId: string): string | null {
  const a = agentReading(f, clientId);
  return a && (a.source === IN_CLAY || a.source === IN_CONTEXT) && a.beside.includes(icpHash(join(clientDir(f, clientId), "CLAUDE.md"))) ? a.source : null;
}
export const RESEARCH_SAID = `research's proposed ${ICP_STANDARD} standard`;

/** A profile a person wrote into CLAUDE.md. The template's blank labels say nothing; anything written beside them may rule a market out. */
export function statedInContext(f: Factory, clientId: string): StatedText | null {
  const icp = icpIn(join(clientDir(f, clientId), "CLAUDE.md"));
  const { rule, doubt } = parseStated(icp);
  return hasLimit(rule) || rule.also.length || doubt.length ? { source: IN_CONTEXT, text: withoutEmails(icp), how: "" } : null;
}
/** Where the client's own files state its profile today, the most binding first. Null too when its own words are in Clay. */
function statedHere(f: Factory, clientId: string, own = clientsOwn(f, clientId)): StatedText | null {
  const standard = standardSaid(f, clientId);
  if (standard) return standard;
  if (own === IN_CLAY) return null;
  const waiting = load(f, clientId, "standards.proposed.json", ProposedStandards)?.standards.find((s) => s.key === ICP_STANDARD);
  if (waiting && own !== IN_CONTEXT) return from(RESEARCH_SAID, waiting);
  return statedInContext(f, clientId);
}
/** The standard in force, as research hands it to its agent. */
export const statedInStandard = (f: Factory, clientId: string): StatedText | null => standardSaid(f, clientId);

/** The client's own words in Clay, as the last reading has them. Null when the profile it read was stated anywhere else. */
export function readInClay(f: Factory, clientId: string): string | null {
  const stated = load(f, clientId, READING_FILE, Reading)?.stated;
  return stated?.source === IN_CLAY ? withoutEmails(stated.text) : null;
}

/** Why a stated profile isn't read: a password or key in it would be copied into the reading, the standard and every play. */
export function secretIn(x: StatedText | null | undefined): string | null {
  const said = x ? `${x.text}\n${x.how}` : "";
  // One gw already hid in what Clay answered is no part of a profile either.
  const kinds = holdsMarker(said) ? ["a password or key"] : secretKinds(said);
  return kinds.length ? `${x!.source} looks like it holds ${andList(kinds)}, so the profile stated there wasn't read. Take it out, or say it in other words if it is no secret` : null;
}

export const IN_CLAY = "Clay's business context";
const CONTEXT_CALL = ["knowledge-hub", "business-context", "get"];
/** The profile in Clay's business context: null when it has none, undefined when it couldn't be read. */
export function statedInClay(r: Pick<ClayCallResult, "json" | "exitCode">): StatedText | null | undefined {
  const sections = (r.json as { sections?: Array<{ id?: unknown; body?: unknown }> } | undefined)?.sections;
  if (r.exitCode !== 0 || !Array.isArray(sections)) return undefined;
  const body = sections.find((s) => s.id === "ideal-customer-profile")?.body;
  return typeof body === "string" && body.trim() ? { source: IN_CLAY, text: withoutEmails(body.trim()), how: "" } : null;
}

/** Fills in how each company's deals ended in each quarter of the period. Returns why it couldn't, in plain words. */
async function closedWhen(companies: Array<Company & { ids: number[] }>, idsWith: (is: string[], dates: string[]) => ReturnType<typeof idsOf>, wonIs: string[], lostIs: string[], date: string): Promise<string | null> {
  const edge = (q: number) => `today() - interval ${Math.round((ICP_LIMITS.windowDays * q) / QUARTERS)} day`;
  for (const c of companies) c.quarters = Array.from({ length: QUARTERS }, () => null);
  for (let q = 0; q < QUARTERS; q++) {
    const dates = [`${date} >= ${edge(q + 1)}`, ...(q ? [`${date} < ${edge(q)}`] : [])];
    const [won, lost] = await Promise.all([idsWith(wonIs, dates), idsWith(lostIs, dates)]);
    if ("problem" in won || "problem" in lost) return `Clay couldn't say when the deals closed (${"problem" in won ? won.problem : (lost as { problem: string }).problem})`;
    const [wonThen, lostThen] = [new Set(won.ids), new Set(lost.ids)];
    for (const c of companies) c.quarters[q] = c.ids.some((x) => wonThen.has(x)) ? true : c.ids.some((x) => lostThen.has(x)) ? false : null;
  }
  return null;
}

/**
 * Fills in each won company's largest won deal, by asking which companies have one of at least an amount, for amounts
 * that double. Clay's records don't say which company a deal is with on every server, and 50,000 deals are too many to
 * read. `seen` are amounts from a sample. Returns why deal size can't be compared, in plain words.
 */
async function pricedWins(companies: Array<Company & { ids: number[] }>, idsWith: (condition: string) => ReturnType<typeof idsOf>, field: string, seen: number[]): Promise<string | null> {
  const wins = companies.filter((c) => c.won);
  const amounts = seen.filter((x) => x > 0).sort((a, b) => a - b);
  const [low, high] = [amounts[0], amounts.at(-1)];
  const none = "too few won deals have an amount in Clay";
  if (low === undefined || high === undefined) return none;
  const step = Math.max(2, (high / low) ** (1 / (ICP_LIMITS.moneySteps - 4)));
  for (let k = -1; k < ICP_LIMITS.moneySteps - 1; k++) {
    const least = k < 0 ? 0 : low * step ** k;
    const got = await idsWith(`${field} ${k < 0 ? ">" : ">="} ${Number(least.toPrecision(6))}`);
    if ("problem" in got) return `Clay couldn't say how large the won deals are (${got.problem})`;
    if (!got.ids.length) break;
    const there = new Set(got.ids);
    // The middle of the step, except for the least one: below it lies nothing the sample saw.
    for (const c of wins) if (c.ids.some((x) => there.has(x))) c.value = k < 0 ? low / 2 : least * Math.sqrt(step);
  }
  return wins.filter((c) => c.value !== undefined).length < ICP_LIMITS.holds * wins.length ? none : null;
}

const DEALS_SINCE = (field: string) => `${field} >= today() - interval ${ICP_LIMITS.windowDays} day`;

async function collect(f: Factory, client: ClientConfig): Promise<string[]> {
  const o = callOptions(f, client);
  const read = reader(o);
  const id = client.id;
  const leaked = approvedProfile(f, id) ? null : secretIn(statedHere(f, id));
  if (leaked) return [leaked];
  /** What Clay refused or didn't answer: another reading may have it. */
  const problems: string[] = [];
  /** What the workspace doesn't hold, or holds more of than is read: true until somebody changes it, so it is said on the page and not read again for. */
  const lasting: string[] = [];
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
    prior = lastReading(f, id);
  } catch (e) {
    if (!(e instanceof ClientFileError)) throw e;
    lasting.push(`The last reading (${READING_FILE}) was damaged and is replaced.`);
  }

  // The fields, and every value the text ones hold.
  const company = (what: Part) => fieldsNamed(f, id, companyFields, "companies", what)[0];
  const deal = (what: "won" | "closed" | "closeDate" | "amount") => fieldsNamed(f, id, dealFields, "deals", what)[0];
  const picked = { size: company("size"), countries: company("countries"), industries: company("industries") };
  const listed = PARTS.filter((p) => picked[p] && !(p === "size" && isNumeric(picked[p]!)));
  const lists = (await read(listed.map((p) => ["audiences", "fields", "list-values", picked[p]!.id, "--entity-type", "companies", "--limit", String(VALUES_LISTED)]))).map(valueList);
  const fields: CutFields = {};
  const labels: Labels = {};
  for (const p of PARTS) {
    const field = picked[p];
    const { blank: what } = WHAT[p];
    if (!field) {
      lasting.push(`Clay's companies have no ${what} field, so ${what} can't be checked. If one has another name: gw client decide ${id} fields.${FIELD_NAMES[p].concepts[0]} "<field name>"`);
      continue;
    }
    const at = listed.indexOf(p);
    const values = at < 0 ? undefined : lists[at];
    if (values === null) {
      problems.push(`Clay couldn't list the values of ${field.name}, so ${what} can't be checked`);
      continue;
    }
    if (values?.truncated) lasting.push(`${field.name} holds more than ${num(VALUES_LISTED)} different values; only the most common are in the filter`);
    // A size is read as numbers; any other value goes into a rule agents read, so it has to be a plain label.
    const safe = (values?.values ?? []).filter((v) => (p === "size" ? storedSize(v.value) : crmLabel(v.value)));
    const unsafe = p === "size" ? 0 : (values?.values.length ?? 0) - safe.length;
    if (unsafe) lasting.push(`${count(unsafe, "value")} of ${field.name} ${unsafe === 1 ? "was" : "were"} left out as no plain name: too long, or with quotes, control characters or an address in it`);
    fields[p] = { id: field.id, name: field.name, dataType: field.dataType, ...(values ? { values: safe.map((v) => v.value) } : {}) };
    // Values come most common first, so a person reads the spelling the client uses most.
    if (p !== "size") for (const v of safe) labels[p === "countries" ? countryKey(v.value) : valueKey(v.value)] ??= p === "countries" ? countryName(crmLabel(v.value)!) : crmLabel(v.value)!;
  }

  // Which deals are new business: the sheet's answer, read first when nobody has.
  if (!meaningsRead(f, id)) await collectFieldMeanings(f, client);
  const type = newBusiness(f, id);
  const split = Boolean(type?.values.length);
  const others = type?.seen.map((x) => x.value).filter((x) => !type.values.includes(x)) ?? [];

  // Which companies closed a deal, and how it ended.
  const won = deal("won");
  const closed = deal("closed");
  const date = deal("closeDate");
  const amount = deal("amount");
  if (!date) lasting.push("Clay's deals have no close date, so these are all the client's deals, however old");
  if (!closed) lasting.push("Clay's deals have no Is Closed field, so lost deals can't be told from open ones and there is no win rate");
  const since = date ? [DEALS_SINCE(date.id)] : [];
  const wonIs = won ? [`${won.id} = true`] : [];
  const lostIs = won && closed ? [`${closed.id} = true`, `${won.id} = false`] : null;
  const typeIn = (values: string[]) => `${type?.field.id} in (${values.map((v) => JSON.stringify(v)).join(", ")})`;
  const has = (...conditions: string[]) => `opportunities.exists(${conditions.join(" and ")})`;
  const withDeal = (...conditions: string[]) => `select from companies where ${has(...conditions, ...since)}`;
  const newOnly = split ? [typeIn(type!.values)] : [];
  const empty = { ids: [] as number[], total: 0 };
  const outcome = async (is: string[] | null, what: string) => {
    if (!won || !is) return empty;
    const got = await idsOf(read, withDeal(...is, ...newOnly));
    if (!("problem" in got)) return got;
    problems.push(`Clay couldn't say which companies ${what} (${got.problem})`);
    return null;
  };
  if (!won) lasting.push("Clay's deals have no Is Won field, so wins can't be counted");
  const wonIds = await outcome(wonIs, "were won");
  const lostIds = wonIds && (await outcome(lostIs, "were lost"));
  // Without both sides, every rate would be wrong. The last good reading stays.
  if (!wonIds || !lostIds) return problems;
  if (won && !wonIds.total) lasting.push(`No won ${split ? "new-business " : ""}deal ${date ? "in the last 12 months " : ""}is linked to a company in Clay`);
  const winners = new Set(wonIds.ids);
  const all = [...new Set([...wonIds.ids, ...lostIds.ids])];
  for (const x of [miscounted(wonIds, "won companies"), miscounted(lostIds, "lost companies")]) if (x) lasting.push(x);
  if ([wonIds, lostIds].some((x) => x.ids.length >= ICP_LIMITS.maxIds && x.total > x.ids.length)) lasting.push(`Clay lists more companies than gw reads at once: only the first ${num(ICP_LIMITS.maxIds)} won and lost ones are in these counts`);
  const sampled = sample(all, ICP_LIMITS.maxCompanies);
  const { records, unread } = await recordsOf(read, "companies", sampled);

  // One company per domain. A blank field is filled from its duplicate; a win on either is the company's.
  const domainField = companyFields.find((x) => x.id === "domain") ?? companyFields.find((x) => ["domain", "company domain", "website"].includes(wordsOf(x.name)));
  const single = (from: readonly RawRecord[]) => {
    const companies = new Map<string, Company & { ids: number[] }>();
    for (const r of from) {
      const value = (p: Part) => (fields[p] ? r.fields?.[fields[p]!.id] : undefined);
      const text = (p: "countries" | "industries", key: (v: string) => string) => {
        const v = value(p);
        return typeof v === "string" && crmLabel(v) ? key(v) : null;
      };
      const c: Company & { ids: number[] } = { ids: [Number(r.recordId)], quarters: [], won: winners.has(Number(r.recordId)), size: storedSize(value("size")), countries: text("countries", countryKey), industries: text("industries", valueKey) };
      const raw = domainField ? r.fields?.[domainField.id] : undefined;
      // With no domain, nothing says it is a duplicate.
      const key = (typeof raw === "string" && normalizeDomain(raw)) || `#${String(r.recordId)}`;
      const twin = companies.get(key);
      companies.set(key, twin ? { ids: [...twin.ids, ...c.ids], quarters: [], won: twin.won || c.won, size: twin.size ?? c.size, countries: twin.countries ?? c.countries, industries: twin.industries ?? c.industries } : c);
    }
    return companies;
  };
  const byDomain = single(records);
  const list = [...byDomain.values()];
  const wins = list.filter((c) => c.won).length;
  const losses = list.length - wins;

  // The deals of other types, and those with no company: said, never counted as evidence.
  const counts = async (queries: Array<string | null>) => {
    const asked = queries.filter((q): q is string => q !== null);
    const got = (await read(asked.map((q) => ["audiences", "records", "search-count", "--query", q.replace(/^select/, "count")]))).map(countOf);
    let i = 0;
    return queries.map((q) => (q === null ? 0 : (got[i++] ?? null)));
  };
  const typed = (is: string[] | null, condition: string | null) => (won && is && split && condition ? withDeal(...is, condition) : null);
  const otherIn = others.length ? typeIn(others) : null;
  const untyped = type ? `${type.field.id} is_null` : null;
  const [anyWon, otherWon, otherLost, untypedWon, untypedLost] = await counts([split ? withDeal(...wonIs) : null, typed(wonIs, otherIn), typed(lostIs, otherIn), typed(wonIs, untyped), typed(lostIs, untyped)]);
  if (split && [otherWon, otherLost, untypedWon, untypedLost].includes(null)) problems.push("Clay refused to count some deals that aren't new business, so their number is unknown");
  let deals: Reading["counted"]["deals"] = null;
  let amounts: number[] = [];
  const closedDeals = closed ? await idsOf(read, `select from opportunities where ${[`${closed.id} = true`, ...newOnly, ...since].join(" and ")}`) : null;
  if (closedDeals && "problem" in closedDeals) problems.push(`Clay couldn't list the closed deals (${closedDeals.problem}), so deals with no company are missing from these counts without a number`);
  else if (closedDeals?.total) {
    const off = miscounted(closedDeals, "closed deals");
    if (off) lasting.push(off);
    const checked = (await recordsOf(read, "deals", sample(closedDeals.ids, ICP_LIMITS.maxDeals))).records;
    amounts = amount && won ? checked.filter((r) => String(r.fields?.[won.id]) === "true").map((r) => Number(r.fields?.[amount.id])) : [];
    // Clay: "Older servers may omit relatedRecords; absence does not mean there are no relationships."
    const told = checked.filter((r) => Array.isArray(r.relatedRecords?.items));
    const alone = told.filter((r) => !r.relatedRecords!.hasMore && !r.relatedRecords!.items!.some((x) => /compan|account/i.test(String(x.entityType))));
    deals = { closed: closedDeals.total, checked: told.length, unlinked: told.length ? alone.length : null };
    if (!told.length) lasting.push("Clay didn't say which closed deals have no company, so any such deals are missing from these counts without a number");
  }

  // What is stated.
  const last = approvedProfile(f, id);
  let here = last ? { source: APPROVED_SOURCE, text: last.sentence, how: last.how } : statedHere(f, id);
  const inClay = here ? null : statedInClay((await read([CONTEXT_CALL]))[0]!);
  // The words the agent read are gone from Clay: what else is stated counts again.
  if (!here && inClay === null) here = statedHere(f, id, null);
  const leftHere = last ? null : secretIn(here);
  if (leftHere) return [leftHere];
  const inClayToo = secretIn(inClay);
  if (inClayToo) return [inClayToo];
  const text = here ?? inClay ?? null;
  const known = (fields.industries?.values ?? []).map(valueKey);
  const agent = last ? null : agentReading(f, id);
  const both = agent && text && agent.text === text.text ? readTogether(text.text, agent.clauses, known, labels) : null;
  const parsed: Stated | null = !text ? null : last ? { rule: last.rule, unread: {}, doubt: [] } : (both ?? parseStated(text.text, known));
  const settled: Settled[] = last?.settled ?? both?.settled ?? [];
  // What was approved is compared with nothing: a person did that.
  const lines = both?.lines ?? (text && !last ? linesAlone(blocksAlone(text.text, known).blocks, known) : []);
  const agents = lines.filter((l) => l.by === "agent");
  const doubted = parsed?.doubt ?? [];
  const stated: Rule = parsed ? { ...parsed.rule, also: [...parsed.rule.also] } : { size: null, countries: null, industries: null, also: [] };
  for (const c of last ? Object.entries(last.labels) : []) labels[c[0]] ??= c[1];
  // A limit with no field to filter on stays in the rule as words.
  if (stated.size && !fields.size) (stated.also.unshift(sizeWords(stated.size)), (stated.size = null));
  if (stated.countries && !fields.countries) (stated.also.unshift(`in ${orList(stated.countries)}`), (stated.countries = null));
  const own = fields.size && !isNumeric(fields.size) ? [...new Map((fields.size.values ?? []).flatMap((v) => storedSize(v) ?? []).map((b) => [`${b.lo}-${b.hi}`, b])).values()].sort((a, b) => a.lo - b.lo || a.hi - b.hi) : [];
  // A text field that holds bands has its own; one that holds plain numbers would have a band for each.
  const bands = own.length && own.length <= MAX_BANDS ? own : BANDS;
  const bars = barsIn([...stated.also, ...exclusionsIn(text?.how ?? "")], known, settled);
  const words: Wording = { how: text?.how ?? "", known, labels, stated: stated.size, settled };
  // A part that is stated in words gw can't read has no limit, so any rule made from the rest is wider than what was said.
  const lost = PARTS.filter((p) => parsed?.unread[p]);
  // What is under "Never" is a no whatever it names, and what a person agreed to isn't asked again: neither is a question.
  const asks = (x: string) => !settled.some((s) => s.words === x) && !parsed?.rule.also.includes(x);
  const unclear = [...new Set([...doubted.flatMap((d) => d.lines), ...bars.unsettled.filter(asks)])];
  const closedTo: Bars = { ...bars, unsettled: [...new Set([...bars.unsettled, ...unclear, ...agents.map((l) => l.line)])] };

  // Why these counts can't carry a recommendation, whatever they say.
  const doubts = [
    inClay === undefined ? `${IN_CLAY} couldn't be read, so a profile may be stated there` : "",
    unread > ICP_LIMITS.maxUnread * sampled.length ? `${num(unread)} of ${count(sampled.length, "company", "companies")} couldn't be read from Clay` : "",
    !split ? "renewals and expansions can't be told apart from new business" : "",
    !date ? "Clay's deals have no close date, so old deals count as much as new ones" : "",
    list.length >= ICP_LIMITS.minCompanies && losses < ICP_LIMITS.minOutcomes ? `${losses ? `only ${count(losses, "lost company", "lost companies")} ${losses === 1 ? "is" : "are"}` : "no lost deals are"} recorded, so nothing says how often it wins anywhere` : "",
  ].filter(Boolean);
  const notes: string[] = [];
  const name = (x: Pick<Judged, "part" | "key">) => judgedWords(x, labels);
  const names = (xs: ReadonlyArray<Pick<Judged, "part" | "key">>, join: (xs: string[]) => string = andList) => join(xs.map(name));

  // What to drop. The reads that needs are made only if something stated is low enough to need them.
  const idsWith = (...conditions: string[]) => idsOf(read, `select from companies where ${has(...conditions)}`);
  let judged: ReturnType<typeof judge> = { dropped: [], kept: [] };
  let unpriced: string | null = null;
  if (hasLimit(stated) && split && date && lostIs && list.length >= ICP_LIMITS.minCompanies) {
    let cant: string | null = null;
    const extra: Company[] = [];
    if (suspects(list, stated, bands).length) {
      cant = await closedWhen(list, (is, dates) => idsWith(...is, ...newOnly, ...dates), wonIs, lostIs, date.id);
      unpriced = amount && isNumeric(amount) ? await pricedWins(list, (condition) => idsWith(...wonIs, ...newOnly, condition, ...since), amount.id, amounts) : "Clay's deals have no amount";
      if (untypedWon !== 0 && untyped && !cant) {
        const got = await idsWith(...wonIs, untyped, ...since);
        const more = "problem" in got ? [] : got.ids.filter((x) => !winners.has(x));
        const others = more.length <= ICP_LIMITS.maxCompanies ? await recordsOf(read, "companies", more) : null;
        if ("problem" in got || !others || others.unread) cant = "Clay couldn't say which companies were won by deals with no known type";
        else for (const [domain, c] of single(others.records)) {
          const same = byDomain.get(domain);
          if (!same) extra.push(c);
          else if (!same.won) same.maybeWon = true;
        }
      }
    }
    if (cant) notes.push(`Nothing was judged for dropping: ${cant}.`);
    else judged = judge(list, stated, bands, { priced: !unpriced, untyped: extra });
  }

  const measured = (rule: Rule) => measures(list, rule);
  const statedMeasures = measured(stated);
  // Counts can't mend a profile that isn't the client's: first a person says whether it is.
  const unsettled = lost.length > 0 || doubted.length > 0 || (!last && misses(statedMeasures.all, stated));

  // What to add, and the one change that comes of both.
  const nothing = !hasLimit(stated) && !Object.keys(parsed?.unread ?? {}).length && !doubted.length;
  const enough = wins >= ICP_LIMITS.minCompanies;
  const widen = (rule: Rule) => (nothing && !(enough && !doubts.length) ? { rule, added: [], refused: [] } : extend(list, rule, bands, closedTo, { fresh: nothing, dropped: judged.dropped }));
  const left = without(stated, judged.dropped);
  const focused = judged.dropped.length ? widen(left) : null;
  // A part with nothing left in it is no profile: without something to put there, what was stated stays.
  const emptied = focused && PARTS.some((p) => p !== "size" && focused.rule[p]?.length === 0);
  const isClear = focused && !emptied && clear(list, focused.rule, stated, !unpriced);
  const wider = isClear || unsettled ? null : widen(stated);
  const useWider = wider && canonical(wider.rule) !== canonical(stated) && (!focused || emptied || !doubts.length);
  const pick = unsettled ? null : isClear || (focused && !emptied && !useWider) ? { kind: "focus" as const, ...focused!, dropped: judged.dropped } : useWider ? { kind: "wider" as const, ...wider!, dropped: [] as Judged[] } : null;
  if (judged.dropped.length && pick?.kind !== "focus") notes.push(`${names(judged.dropped)} ${judged.dropped.length === 1 ? "is" : "are"} won far less often (${judged.dropped.map((d) => `${num(d.won)} of ${num(sum(d))}`).join(", ")}), ${unsettled ? `and gw says nothing about dropping ${judged.dropped.length === 1 ? "it" : "them"} until the whole profile is settled` : `but too little would be left without ${judged.dropped.length === 1 ? "it" : "them"}, so ${judged.dropped.length === 1 ? "it stays" : "they stay"}`}.`);

  // Counts say what to change about a profile, once a person agrees that this is the profile.
  if (pick && agents.length) doubts.push(`it rests on ${agents.length === 1 ? "a line" : "lines"} only the onboarding agent could read`);

  // A rule its own words rule out is one a yes would be refused for, so it is never offered.
  const cutOf = (r: Rule) => {
    const clash = contradiction(r, words);
    return !hasLimit(r) ? { problem: "gw reads no size, country or industry limit in it" } : clash ? { problem: `it names ${clash.names} and also rules it out ("${clash.words}")` } : checkedCut(o, r, fields);
  };
  const statedCut = cutOf(stated);
  const pickCut = pick && cutOf(pick.rule);
  if (pick && pickCut && "problem" in pickCut) notes.push(`The deals suggest a change (${limitWords(pick.rule, labels)}), but a play couldn't run it: ${pickCut.problem}.`);
  let change: Reading["change"] = null;
  if (pick && pickCut && !("problem" in pickCut)) {
    const dropped = (c: Company) => pick.dropped.some((d) => (d.part === "size" ? c.size !== null && placed(c, { ...stated, size: d.key as SizeRange }, "size") === true : c[d.part] === d.key));
    const knows = (c: Company) => pick.dropped.every((d) => c[d.part] !== null);
    const lostWins = list.filter((c) => c.won && PARTS.every((p) => placed(c, stated, p) === true) && PARTS.some((p) => placed(c, pick.rule, p) === false));
    const value = (cs: Company[]) => cs.reduce((s, c) => s + (c.won ? (c.value ?? 0) : 0), 0);
    const whole = pick.dropped.length ? list : [];
    change = {
      kind: pick.kind, rule: pick.rule, dropped: pick.dropped.map(plain), added: pick.added.map(plain),
      group: tallyOf(whole.filter(dropped)), rest: tallyOf(whole.filter((c) => knows(c) && !dropped(c))),
      givesUp: lostWins.length, value: pick.dropped.length && !unpriced ? value(lostWins) / Math.max(1, value(list)) : null,
      measures: measured(pick.rule), cut: pickCut,
    };
    // A blank on the very part that changes could change the answer.
    const parts = [...new Set([...pick.dropped, ...pick.added].map((x) => x.part))];
    const blank = parts.map((p) => ({ p, n: list.filter((c) => c.won && c[p] === null).length })).sort((a, b) => b.n - a.n)[0];
    if (blank && blank.n > ICP_LIMITS.maxBlank * wins) doubts.push(`${num(blank.n)} of ${count(wins, "won company", "won companies")} have no ${WHAT[blank.p].blank} in Clay`);
    if (pick.kind === "focus" && !isClear) doubts.push(`what is left is too thin: it holds ${num(change.measures.all.inside.won)} of ${count(wins, "won company", "won companies")}`);

    if (pick.dropped.length) {
      const differ = [...new Set(pick.dropped.flatMap((d) => (d.by ? [WHAT[d.by].blank] : [])))];
      if (differ.length) notes.push(`The companies it would drop also differ in ${andList(differ)} from the ones it wins, so ${differ.length === 1 ? "that" : "those"} could be the reason instead.`);
      if (change.group.lost >= ICP_LIMITS.holds * losses && change.rest.won >= ICP_LIMITS.holds * sum(change.rest)) doubts.push(`${num(change.group.lost)} of the ${num(losses)} lost companies are in what it would drop, so other teams may not log the deals they lose`);
      const wheres = pick.dropped.map((d) => ruleCut({ size: null, countries: null, industries: null, also: [], [d.part]: d.part === "size" ? d.key : [d.key] }, fields)).flatMap((c) => ("problem" in c ? [] : [`(${c.query.replace(/^count from companies where /, "")})`]));
      const [open] = await counts([wheres.length && closed ? `count from companies where (${wheres.join(" or ")}) and ${has(`${closed.id} = false`, ...newOnly)}` : null]);
      if (open) notes.push(`${count(open, "company", "companies")} there ${open === 1 ? "has" : "have"} an open deal: plays would stop finding more like them.`);
      if (unpriced) notes.push(`Deal size isn't counted: ${unpriced}. If those deals are much larger, keep them.`);
    }
  }

  // Everything that looks poor or promising and isn't acted on, with the reason.
  const record = (x: Judged) => `${num(x.won)} of ${num(sum(x))} won`;
  for (const k of unsettled ? [] : judged.kept) {
    const by = k.by && { size: "sizes", countries: "countries", industries: "industries" }[k.by];
    const why: Partial<Record<NonNullable<Judged["why"]>, string>> = {
      shadowed: `but nearly all in the ${by ?? "same ones"} it loses in anyway, so the deals can't say the ${WHAT[k.part].title.toLowerCase()} is the reason`,
      explained: `but the ${by} of its companies explain that`,
      unsteady: "but one quarter explains that, or its deals are too recent",
      money: `but its deals are far larger: ${pct(list.filter((c) => c.won && heldBy(c, k)).reduce((s, c) => s + (c.value ?? 0), 0), list.reduce((s, c) => s + (c.won ? (c.value ?? 0) : 0), 0))} of the value won`,
      untyped: "but won deals with no known type could change that",
      few: "and that is too few to judge",
    };
    notes.push(`${name(k)} stays: ${record(k)}, ${why[k.why!]}.`);
  }
  const refused = (isClear ? focused : wider)?.refused ?? [];
  for (const x of refused) {
    if (x.why === "barred") notes.push(`${name(x)} isn't added: ${count(x.won, "win")} there, but the profile rules it out.`);
    if (x.why === "poor") notes.push(`${name(x)} isn't added: only ${record(x)}.`);
    if (x.why === "few") notes.push(`${name(x)} isn't added: only ${count(sum(x), "company", "companies")} closed a deal there.`);
  }
  // Quoted and asked, never guessed.
  const unsaid = bars.unsettled.filter((x) => asks(x));
  if (unsaid.length && (!unsettled || unsaid.some(denies))) notes.push(`gw couldn't tell what ${andList(unsaid.map((x) => `"${x}"`))} ${unsaid.length === 1 ? "rules" : "rule"} in or out, so it recommends nothing. Which sizes, countries or industries ${unsaid.length === 1 ? "does it" : "do they"} mean?`);
  // Said as a fact, in one line with the command that adds them all: only a person knows whether those words rule one out.
  const elsewhere = refused.filter((x) => x.why === "unsettled" && widerBy(stated, [x], labels) && !unclear.some((c) => typeof x.key === "string" && c.toLowerCase().includes(labels[x.key]?.toLowerCase() ?? x.key)));
  if (elsewhere.length) {
    const sets = PARTS.flatMap((p) => ((own) => (own.length ? [`--set ${shellArg(`${p}=${widerBy(stated, own, labels)!}`)}`] : []))(elsewhere.filter((x) => x.part === p)));
    notes.push(`It also wins ${andList(elsewhere.map((x) => `${x.part === "size" ? "at" : "in"} ${name(x)} (${num(x.won)} of ${num(sum(x))})`))}. ${elsewhere.length === 1 ? "If that isn't ruled out" : "Leave out what is ruled out, or not a target"}: gw client icp ${id} ${sets.join(" ")}`);
  }
  for (const p of PARTS) {
    const blank = stated[p] ? list.filter((c) => c.won && c[p] === null).length : 0;
    if (!change && wins >= ICP_LIMITS.minCompanies && blank > ICP_LIMITS.maxBlank * wins) notes.push(`${num(blank)} of ${num(wins)} won companies have no ${WHAT[p].blank} gw can use, so nothing is said about them.`);
  }
  // A market it only just entered has no result yet, and a reader would take the silence for one.
  if (closed) {
    const quiet = (["industries", "countries"] as const).flatMap((part) => (stated[part] ?? []).filter((key) => !list.some((c) => c[part] === key)).map((key) => ({ part, key }))).slice(0, MAX_QUIET);
    const wheres = quiet.map((x) => ruleCut({ size: null, countries: null, industries: null, also: [], [x.part]: [x.key] }, fields));
    const open = await counts(wheres.map((c) => ("problem" in c ? null : `${c.query} and ${has(`${closed.id} = false`, ...newOnly)}`)));
    quiet.forEach((x, i) => open[i] && notes.push(`${name(x)} has only open deals so far (${count(open[i], "company", "companies")}), so nothing says yet how often it wins there.`));
  }
  if (list.length < ICP_LIMITS.minCompanies) notes.push(`Only ${count(list.length, "company", "companies")} closed a deal: too few to judge anything by.`);
  // One that quotes a clause named above says nothing new.
  if (sampled.length < all.length) notes.push(`Counted on a random sample of ${num(sampled.length)} of ${num(all.length)} companies.`);
  const doubt = doubts.length ? andList(doubts) : null;
  if (doubt) notes.unshift(`${change ? "The change isn't recommended" : "Nothing is recommended"}: ${doubt}.`);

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
  const reading: Reading = {
    readAt: nowIso(),
    ...readFrom(client),
    windowDays: date ? ICP_LIMITS.windowDays : null,
    fields,
    labels,
    dealTypes: {
      by: typesKey(type),
      counts: split ? { newBusiness: { won: wonIds.total, lost: lostIds.total }, other: { won: otherWon!, lost: otherLost! }, unknown: { won: untypedWon!, lost: untypedLost! } } : null,
    },
    counted: { companies: { won: wins, lost: losses }, found: all.length, read: sampled.length, duplicates: records.length - list.length, unreadable: unread, otherWins: split && anyWon !== null ? Math.max(0, anyWon! - wonIds.total) : null, deals },
    groups: { size: fields.size ? sizes : [], countries: grouped("countries"), industries: grouped("industries") },
    stated: text && parsed ? { ...text, rule: stated, unread: parsed.unread, doubt: doubted, lines, settled, agentAt: both ? agent!.at : null } : null,
    change, unclear, doubt, notes,
    measures: statedMeasures,
    cut: statedCut,
    seen: prior?.seen ?? [],
    drafts: [],
    problems: [...lasting, ...problems],
    lasting,
  };
  withClientLock(f, id, () => {
    // Someone may have accepted or read while Clay answered: what they were shown stays known.
    try {
      const now = lastReading(f, id)?.seen ?? [];
      reading.seen = [...now, ...reading.seen.filter((x) => !now.some((y) => y.hash === x.hash))];
    } catch (e) {
      if (!(e instanceof ClientFileError)) throw e;
    }
    writeJson(join(clientDir(f, id), READING_FILE), reading);
    remember(f, id);
  });
  return problems;
}

const plain = ({ part, key, won, lost, may }: Judged) => ({ part, key, won, lost, ...(may === undefined ? {} : { may }) });
const heldBy = (c: Company, x: Judged) => (x.part === "size" ? c.size !== null && placed(c, { size: x.key as SizeRange, countries: null, industries: null, also: [] }, "size") === true : c[x.part] === x.key);

// What a person sees.

const num = (x: number) => x.toLocaleString("en-US");
const pct = (hits: number, of: number) => `${of ? Math.round((100 * hits) / of) : 0}%`;
const day = (iso: string) => iso.slice(0, 10);
const count = (k: number, one: string, many = `${one}s`) => `${num(k)} ${k === 1 ? one : many}`;
const SMALL = `a small sample (under ${ICP_LIMITS.minCompanies}): it describes them and proves nothing`;

const rateWords = (t: Tally) => `${num(t.won)} of ${num(sum(t))} (${pct(t.won, sum(t))})`;
/** "35 of its 95 past wins (37%) fit; 40 more have a blank field." Every share of the wins is of the same total. */
function heldWords(m: Measure): string {
  const of = m.inside.won + m.outside.won + m.unknown.won;
  return of ? `${num(m.inside.won)} of its ${num(of)} past wins (${pct(m.inside.won, of)}) fit${m.unknown.won ? `; ${num(m.unknown.won)} more ${m.unknown.won === 1 ? "has" : "have"} a blank or unusable field` : ""}.` : "It has no past win here.";
}
/** How often it wins inside and outside, when lost deals are recorded. */
function winRates(m: Measure): string {
  if (!m.inside.lost && !m.outside.lost) return "";
  const few = Math.min(sum(m.inside), sum(m.outside)) < ICP_LIMITS.minCompanies ? "; too few to compare" : "";
  return `Won ${rateWords(m.inside)} inside${sum(m.outside) ? ` and ${rateWords(m.outside)} outside${few}` : ", and none closed outside"}.`;
}

/** Whether a stated profile holds few or none of the wins, counted on the ones gw can place. Too few of them say nothing. */
const misses = (m: Measure, rule: Rule): boolean => hasLimit(rule) && m.inside.won + m.outside.won >= ICP_LIMITS.minCompanies && m.inside.won < ICP_LIMITS.fits * (m.inside.won + m.outside.won);

const WHAT: Record<Part, { title: string; blank: string; named: string }> = {
  size: { title: "Size", blank: "employee count", named: "a size" },
  countries: { title: "Country", blank: "country", named: "a country" },
  industries: { title: "Industry", blank: "industry", named: "an industry" },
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
    ...(c.deals?.unlinked ? [`${count(c.deals.unlinked, `closed ${r.dealTypes.counts ? "new-business " : ""}deal`)} linked to no company${c.deals.checked < c.deals.closed ? `, in a random sample of ${num(c.deals.checked)} of ${num(c.deals.closed)}` : ` (of ${num(c.deals.closed)})`}`] : []),
  ];
}

type Choice = "focus" | "wider" | "stated" | "unknown";
/** A rule without its words or its order: two that hold the same companies are the same choice. */
const ruleKey = (r: Rule) => canonical({ size: r.size, countries: r.countries && [...r.countries].sort(), industries: r.industries && [...r.industries].sort() });
const judgedWords = (x: Pick<Judged, "part" | "key">, labels: Labels) => (x.part === "size" ? sizeWords(x.key as SizeRange) : (labels[x.key as string] ?? (x.key as string)));

export interface Option {
  choice: Choice;
  label: string;
  /** What plays would target: the limits, and how many companies in Clay match them. */
  targets: string;
  cost: string;
  rule: Rule;
  /** What a plain yes saves. */
  recommended: boolean;
  /** Recommended, but the counts still allow that a market it drops wins often enough, or that one it adds doesn't. */
  suggested: boolean;
}

/** The one decision a reading leaves, for a person to read in under a minute. Everything behind it is in the section's facts. */
export interface IcpDecision {
  title: string;
  /** Two lines, and a third while renewals can't be told from new business. */
  evidence: string[];
  /** The recommended one first; at most two. Empty when there is nothing to choose between. */
  options: Option[];
  /** What plays target without a choice between options, every missing limit said. Null when each option says its own. */
  targets: string | null;
  /** Every settled line of the client's, whole, with what was made of it and by whom. `check` ones are also in `checks`. Empty once approved. */
  lines: ReadLine[];
  /** The one question about the client's own lines: which are targets, and which never? Null when they are settled. */
  /** `both`: the two ways to read limits of different kinds, when the lines name some. */
  question: { lines: Doubt[]; asks: string; both: string | null; fill: string; command: string } | null;
  /** Said when limits are read together: "retail in Canada" beside "construction in the US" also targets retail in the US. */
  across: string | null;
  /** What plays never target, as far as gw can match it. */
  never: string;
  /** The client's own words that aren't in the filter, in full: every option keeps them. */
  words: string[];
  /** Those of them that rule companies out which a play may still find. */
  unchecked: string[];
  /** What the standard already says about applying the profile. A yes keeps it after the filter. */
  how: string;
  /** What to look at before a yes, one line each. */
  checks: string[];
  state: SheetFact["state"];
  /** The deal types in Clay, when none could be read as new business: a person names them. */
  nameTypes: string[] | null;
  hash: string;
  /** The stated profile changed since the reading, so there is nothing to approve until it is read again. */
  restated: boolean;
  /** The yes that saves the recommended rule, naming what was read. Null when there is nothing to approve. */
  accept: string | null;
  /** What was stated is a question for a person, so a plain yes (`accept`) saves "not known yet", and no play targets by it. `by`: who said that already. */
  notKnown: { by: string | null; answer: string } | null;
  /** The one question then, with where the wins are to choose from, and how an answer is written. Null when the client's lines are asked about instead. */
  which: { asks: string; part: Part; choices: string[]; example: string } | null;
  /** What the client says of itself, whole: it limits nothing. */
  background: string[];
  /** What the deal types in Clay are, when they are ids and no names. */
  typesAre: string | null;
}

interface View {
  reading: Reading;
  approved: ApprovedProfile | null;
  /** The rule a plain yes records; null when there is none to say yes to. */
  rule: Rule | null;
  /** What a person can choose between; empty when nothing is asked. */
  options: Option[];
  /** Whether the person still has something to decide. */
  open: boolean;
  /** What the standard says about applying the rule. A yes keeps it. */
  how: string;
  /** The profile stated now, when it isn't the one that was read. */
  restated: StatedText | null;
  /** Research read the client's words again since these deals were read. */
  reread: boolean;
  /** What the rule's own words were agreed to mean. */
  settled: Settled[];
  /** Why an approved profile is no longer followed. */
  ended: string | null;
  /** Set while what was stated is a question: what it rules out all the same, and the "not known yet" a person approved. */
  unknown: { nevers: string[]; saved: Standard | null } | null;
  /** The one question to ask then. Null when the client's lines have to be settled one by one. */
  which: Which | null;
  /** Which deals are new business, as the sheet has it now. */
  types: DealTypes;
  /** They were counted by other deal types than the sheet has now, so nothing here can be approved until they are read again. */
  stale: boolean;
}

/** An approved profile holds clearly less of the wins than when it was approved. A person who chose a narrow one isn't asked to widen it every time. */
function hasFallen(a: ApprovedProfile, r: Reading): boolean {
  if (!a.held) return true;
  const now = r.measures.all;
  return shareRange(now.inside.won, now.inside.won + now.outside.won).high < a.held.inside.won / Math.max(1, a.held.inside.won + a.held.outside.won);
}

/** A part of the rule with more markets of that part in it, as --set takes it. Null when the part has no limit to widen. */
function widerBy(stated: Rule, xs: ReadonlyArray<Pick<Judged, "part" | "key">>, labels: Labels): string | null {
  const { part } = xs[0]!;
  if (part !== "size") return stated[part] && [...stated[part]!, ...xs.map((x) => x.key as string)].map((k) => labels[k] ?? k).join(", ");
  if (!stated.size) return null;
  const all = [stated.size, ...xs.map((x) => x.key as SizeRange)];
  const min = Math.min(...all.map((x) => x.min ?? 1));
  return all.some((x) => x.max === null) ? `${num(min)}+` : `${num(min)}-${num(Math.max(...all.map((x) => x.max!)))}`;
}

/** The one question while the profile isn't known: which industries (or countries, or sizes) the client sells to. */
interface Which {
  part: Part;
  asks: string;
  /** Where the wins are, most first: what is said of each, and what naming it sets. gw picks none of them. */
  choices: Array<{ says: string; value: string }>;
}
const CHOICES = 5;
/** Lines that describe the client and limit nothing: they rule nothing out, and name no size or country. */
const isDescription = (lines: readonly string[], r: Reading): boolean =>
  lines.every((x) => !denies(x) && !doubtfulSign(x) && !barsIn([x], industriesOf(r)).sizes.length && new Masked(x, industriesOf(r)).items.every((i) => i.kind === "industries"));
function whichOf(r: Reading): Which | null {
  const doubt = r.stated!.doubt;
  const missed = hasLimit(r.stated!.rule) && misses(r.measures.all, r.stated!.rule);
  // What a client's lines may rule out, or a limit read beside them, is asked line by line.
  if (isPartial(r) && (!doubt.length || (hasLimit(r.stated!.rule) && !missed) || !isDescription(doubt.flatMap((d) => [d.heading ?? "", ...d.lines]), r))) return null;
  // What the client rules out is no choice, whatever was won there.
  const no = barsIn([...r.stated!.rule.also, ...exclusionsIn(r.stated!.how)], industriesOf(r), r.stated!.settled);
  const barred = (p: Part, label: string) => (p === "size" ? ((s) => Boolean(s && covers(no.sizes, s)))(parseSize(label)) : no[p].includes(p === "countries" ? countryKey(label) : valueKey(label)));
  const top = (p: Part) => (r.fields[p] ? r.groups[p].filter((g) => g.won && g.label !== "all others" && !barred(p, g.label)).sort((a, b) => b.won - a.won).slice(0, CHOICES) : []);
  const share = (p: Part) => r.measures[p].inside.won / Math.max(1, r.measures[p].inside.won + r.measures[p].outside.won);
  const parts: Part[] = ["industries", "countries", "size"];
  // The limit that leaves most wins out is the one to ask about.
  const [part] = parts.filter((p) => top(p).length && (!missed || r.stated!.rule[p])).sort((a, b) => (missed ? share(a) - share(b) : 0));
  if (!part) return null;
  const known = knownWins(r, part);
  const of = known === null ? `${num(r.counted.companies.won)} past wins` : `${num(known)} past wins with ${WHAT[part].named}`;
  return { part, asks: `Which ${{ industries: "industries", countries: "countries", size: "company sizes" }[part]} does the client sell to?`, choices: top(part).map((g) => ({ ...g, label: part === "countries" ? countryName(g.label) : g.label })).map((g) => ({ says: `${g.label} (${num(g.won)} of ${of})`, value: g.label })) };
}
/** What was typed, with an answer to the question as the correction it stands for. */
function answersOf(v: View, given: Record<string, string>): Record<string, string> {
  const part = v.which?.part;
  const typed = part && given[part]?.trim();
  if (!part || typed === undefined) return given;
  const { [part]: _, ...rest } = given;
  const option = v.options.find((o) => typed === optionText(o));
  if (option) return { ...rest, rule: option.choice };
  const own = v.options.map(optionText);
  const picked = pickedIn(typed, [...own, ...v.which!.choices.map((c) => c.says)]);
  if (!picked) return given;
  const alone = v.options.find((_, i) => picked.includes(own[i]!));
  if (alone) throw new FactoryError(`Not saved: "${short(alone.label)}" is an answer by itself. Pick it alone, or pick only ${part === "size" ? "sizes" : part}.`);
  return { ...rest, [part]: picked.map((x) => v.which!.choices.find((c) => c.says === x)!.value).join(", ") };
}

/** What a plain yes saves while the profile is a question. */
const unknownOption = (nevers: string[]): Option => ({
  choice: "unknown", label: "Not known yet", targets: "nothing by a customer profile, until somebody says who the client sells to", cost: "Every play asks whom to target instead.",
  rule: { size: null, countries: null, industries: null, also: nevers }, recommended: true, suggested: false,
});
/** What to choose between: the one change, and what is stated when a play can run it. */
function optionsOf(r: Reading, unknown: View["unknown"]): Option[] {
  const { change, stated } = r;
  // With lines nobody has settled there is one question, and no list to choose from.
  if (unknown) return isPartial(r) ? (whichOf(r) ? [unknownOption(unknown.nevers)] : []) : [unknownOption(unknown.nevers), ...(runs(r.cut) ? [{ choice: "stated" as const, label: "Target what was stated", targets: `${targetWords(stated!.rule, r.labels)} (${count(r.cut.count, "company", "companies")} in Clay)`, cost: heldWords(r.measures.all), rule: stated!.rule, recommended: false, suggested: false }] : [])];
  if (!change) return [];
  const targets = (rule: Rule, cut: CheckedCut) => `${targetWords(rule, r.labels)} (${count(cut.count, "company", "companies")} in Clay)`;
  const holds = (m: Measure) => {
    const of = m.inside.won + m.outside.won + m.unknown.won;
    return `Holds ${num(m.inside.won)} of ${num(of)} past wins${m.unknown.won ? ` (${num(m.unknown.won)} more ${m.unknown.won === 1 ? "has" : "have"} a blank or unusable field)` : ""}${r.counted.companies.lost && sum(m.inside) ? `, and won ${rateWords(m.inside)} of such companies` : ""}.`;
  };
  const names = (xs: ReadonlyArray<Pick<Judged, "part" | "key">>) => andList(xs.map((x) => judgedWords(x, r.labels)));
  const focus = change.kind === "focus";
  const missed = change.measures.all.inside.won - r.measures.all.inside.won;
  const moved = [...change.dropped, ...change.added];
  const may = [...change.dropped.map((x) => ({ ...x, how: "up to" })), ...change.added.map((x) => ({ ...x, how: "as little as" }))].filter((x) => x.may !== undefined)
    .map((x) => `${moved.length === 1 ? "It" : judgedWords(x, r.labels)} may win ${x.how} ${Math.round(100 * x.may!)}% of the time. `).join("");
  const settled = !r.unclear.length && !byAgent(r);
  const recommended = r.doubt === null && settled;
  const changed: Option = {
    choice: change.kind, rule: change.rule, recommended, suggested: recommended && may !== "", targets: targets(change.rule, change.cut),
    label: focus ? `Stop targeting ${names(change.dropped)}${change.added.length ? ", and target what it wins instead" : ""}` : stated && hasLimit(stated.rule) ? `Also target ${names(change.added)}` : "Target where it wins",
    cost: `${may}${focus ? (change.givesUp ? `Gives up ${count(change.givesUp, "past win")}${change.value === null ? "" : `, ${pct(change.value, 1)} of the value won`}. ` : "Gives up no past win. ") : ""}${holds(change.measures.all)}`,
  };
  if (!stated || !hasLimit(stated.rule) || !runs(r.cut)) return [changed];
  const keep: Option = {
    choice: "stated", rule: stated.rule, recommended: !recommended && settled, suggested: false, targets: targets(stated.rule, r.cut), label: "Keep what was stated",
    cost: `${focus ? `Plays keep going where ${num(change.group.lost)} of ${num(sum(change.group))} were lost. ` : `Plays skip companies like ${missed === 1 ? "one" : num(missed)} it won. `}${holds(r.measures.all)}`,
  };
  return recommended ? [changed, keep] : [keep, changed];
}

/** Whether some of it is what the onboarding agent read, and nobody has agreed to yet. */
const byAgent = (r: Reading): boolean => Boolean(r.stated?.lines.some((l) => l.by === "agent"));
/** What to check before a yes, the line with most words gw doesn't read first. */
const toCheck = (r: Reading): string[] => [...new Set((r.stated?.lines ?? []).filter((l) => l.check).sort((a, b) => unreadWords(b.line) - unreadWords(a.line)).map((l) => l.check!))];
/** Some of what was stated isn't settled, so the rule gw did read is wider than the client's words. */
const isPartial = (r: Reading): boolean => Object.keys(r.stated?.unread ?? {}).length > 0 || Boolean(r.stated?.doubt.length);
const unreadIn = (r: Reading): Part[] => PARTS.filter((p) => r.stated?.unread[p]);
/** What to fill in for each part. gw refuses a blank pasted as it is. */
const FILL = { size: "<a range>", countries: "<names>", industries: "<names>", never: "<what is ruled out>" };
const fillIn = (clientId: string, parts: readonly (keyof typeof FILL)[]): string => `gw client icp ${clientId} ${parts.map((p) => `--set ${p}="${FILL[p]}"`).join(" ")}`;
/** The command that answers for the client's own lines: every part that isn't settled, and what is ruled out. */
const answerCommand = (clientId: string, r: Reading): string => fillIn(clientId, [...unreadIn(r), ...(r.stated?.doubt.length ? ["never" as const] : [])]);

const runs = (cut: CheckedCut | { problem: string }): cut is CheckedCut => !("problem" in cut);

/** What a line in doubt rules out: all of it under a label that says no, because nobody can tell where that ends. */
const outAll = (w: string): string[] => (mayRuleOut(labelOf(w) ?? "") ? [w] : exclusionsIn(w));
function viewOf(f: Factory, clientId: string): View | null {
  const read = lastReading(f, clientId);
  if (!read) return null;
  const types = newBusiness(f, clientId);
  const stale = read.dealTypes.by !== typesKey(types);
  const reading: Reading = stale ? { ...read, change: null, doubt: null, notes: [], drafts: [], cut: { problem: REREAD } } : read;
  const approved = approvedProfile(f, clientId);
  const { change, stated } = reading;
  const settled = approved && (approved.readAt === reading.readAt || !change || approved.declined.some((d) => ruleKey(d) === ruleKey(change.rule)) || (change.kind === "wider" && !hasFallen(approved, reading)));
  const known = industriesOf(reading);
  const said = [...(approved?.settled ?? []), ...(stated?.settled ?? [])];
  const open = !approved && stated && (isPartial(reading) || misses(reading.measures.all, stated.rule));
  const unknown: View["unknown"] = open ? { saved: notKnown(f, clientId), nevers: [...new Set([...stated.rule.also.filter((w) => saysNo(w, said) || barsIn([w], known, said).unsettled.length), ...stated.doubt.flatMap((d) => d.words).flatMap(outAll)])] } : null;
  const options = settled ? [] : optionsOf(reading, unknown);
  const rule = settled ? approved.rule : unknown ? null : options.length ? (options.find((o) => o.recommended)?.rule ?? null) : stated && runs(reading.cut) && !isPartial(reading) ? stated.rule : null;
  const here = statedHere(f, clientId);
  // Clay's business context is asked again only by a yes: showing a reading makes no call.
  const restated = !approved && here && (here.text !== stated?.text || here.how !== stated.how) ? here : null;
  const agent = approved ? null : agentReading(f, clientId);
  const reread = agent !== null && agent.at > reading.readAt && stated?.agentAt !== agent.at && (agent.text === stated?.text || (!here && clientsOwn(f, clientId) === IN_CLAY));
  return { reading, approved, rule, options, open: !settled, how: approved?.how ?? stated?.how ?? "", restated, reread, ended: approvalEnded(f, clientId), types, stale, settled: said, unknown, which: unknown && whichOf(reading) };
}

/** Characters of a hash a person can compare and paste. At 12, two readings of one client never share one by chance. */
const HASH = 12;
const filterOf = (c: CheckedCut | { problem: string } | undefined) => (c && runs(c) ? [c.filter, c.query] : null);
const hashOf = (x: unknown): string => sha256([canonical(x)]).slice(0, HASH);

/** Everything a person is shown, as one hash: what would be saved, each count, warning and filter behind it, and how it is applied. Days are left out, so reading the same deals again tomorrow changes nothing. */
function viewHash(f: Factory, clientId: string, v: View): string {
  const undated = (x: unknown) => JSON.parse(JSON.stringify(x).replace(/\d{4}-\d\d-\d\d/g, "")) as unknown;
  const { reading: r, approved } = v;
  return hashOf({
    shown: undated([shownOf(f, loadClient(f, clientId), v), factsOf(f, clientId, v).map(({ asOf: _, ...x }) => x), r.problems]),
    rule: v.rule, unknown: v.unknown && [v.unknown.nevers, Boolean(v.unknown.saved)], how: v.how, sentences: v.options.map((o) => ruleSentence(o.rule, r.labels)), groups: r.groups,
    filters: [r.change?.cut, r.cut, approved?.cut].map((c) => c && [filterOf(c), "count" in c ? c.count : null]),
    stated: approved ? approved.sentence : [v.restated?.text ?? r.stated?.text ?? null, v.restated?.how ?? null],
  });
}

/** What a view says, line by line, so a later yes can be told which of them changed. */
function linesOf(f: Factory, clientId: string, v: View): string[] {
  const d = shownOf(f, loadClient(f, clientId), v);
  const { labels } = v.reading;
  return [
    ...(v.which ? [whyOpen(v)] : v.unknown ? [`Not known yet: ${v.options.length ? "few or none of the past wins fit what was stated" : "some of what was stated isn't settled"}.`] : v.options.length ? v.options.map((o) => `${o.recommended ? "Recommended" : "Or"}: ${ruleSentence(o.rule, labels)} ${o.cost}`) : [v.rule ? ruleSentence(v.rule, labels) : "Nothing to approve."]),
    ...d.evidence, ...(d.how ? [`How to apply it: ${d.how}`] : []), ...d.checks,
  ];
}

const SEEN = 20;
type Seen = Reading["seen"][number];
const seenWith = (seen: Seen[], x: Omit<Seen, "at">): Seen[] => [{ ...x, at: nowIso() }, ...seen.filter((y) => y.hash !== x.hash)].slice(0, SEEN);
/** Keeps what gw shows now by its hash, so a yes that comes later can be told what changed. Called under the client's lock. */
function remember(f: Factory, clientId: string): void {
  const v = viewOf(f, clientId);
  if (!v) return;
  const hash = viewHash(f, clientId, v);
  if (v.reading.seen[0]?.hash !== hash) writeJson(join(clientDir(f, clientId), READING_FILE), { ...v.reading, seen: seenWith(v.reading.seen, { hash, says: linesOf(f, clientId, v) }) });
}

/** What a person decides on: two lines, and whether the wins in them are all new business. */
function evidenceOf(v: View): string[] {
  const { reading: r } = v;
  const mixed = v.open && !v.stale && !r.dealTypes.counts && r.counted.companies.won > 0;
  return [...countedIn(v), ...(mixed ? ["Renewals and expansions are in these wins too, because nothing says yet which deals are new business."] : [])];
}
function countedIn(v: View): string[] {
  const { reading: r, approved } = v;
  const { change } = r;
  const window = r.windowDays ? "in the last 12 months" : "over all time";
  const names = (xs: ReadonlyArray<Pick<Judged, "part" | "key">>) => andList(xs.map((x) => judgedWords(x, r.labels)));
  const counted = `Counted: ${num(r.counted.companies.won)} won and ${num(r.counted.companies.lost)} lost companies ${window}.${v.unknown ? ` ${winsIn(r)}` : ""}`.trim();
  if (v.which) return [`Stated in ${r.stated!.source}${hasLimit(r.stated!.rule) ? `.${r.measures.all.unknown.won ? ` ${heldWords(r.measures.all)}` : ""}` : ", as a description."}`, counted];
  if (v.options.length && change?.kind === "focus") {
    return [
      `${names(change.dropped)}: won ${rateWords(change.group)} ${window}. Your other companies: won ${rateWords(change.rest)}.`,
      change.added.length ? `It wins elsewhere: ${change.added.slice(0, 3).map((x) => `${judgedWords(x, r.labels)} ${rateWords(x)}`).join(", ")}.` : `${change.dropped.length === 1 ? "It" : "They"} lost all year, not just in one quarter${change.value === null ? "" : `, and ${change.dropped.length === 1 ? "is" : "are"} ${pct(change.value, 1)} of the value won`}.`,
    ];
  }
  if (v.options.length && change) {
    const stated = r.stated && hasLimit(r.stated.rule);
    return [
      stated ? `Of what was stated, only ${heldWords(r.measures.all)}` : `${r.stated ? `Nothing stated in ${r.stated.source} is a size, country or industry limit.` : "Nothing is stated."} ${heldWords(change.measures.all)}`,
      stated ? (r.counted.companies.lost ? `${change.added.map((x) => `${judgedWords(x, r.labels)}: won ${rateWords(x)}`).join(". ")}.${sum(r.measures.all.inside) ? ` What was stated: ${rateWords(r.measures.all.inside)}.` : ""}` : `${change.added.map((x) => `${judgedWords(x, r.labels)}: ${count(x.won, "win")}`).join(". ")}.`) : winRates(change.measures.all),
    ].filter(Boolean);
  }
  if (!v.open) {
    // A reading taken since the approval measured the approved rule again.
    const again = r.readAt !== approved!.readAt && r.stated?.text === approved!.sentence;
    const cut = again && runs(r.cut) ? r.cut : approved!.cut;
    const held = again ? r.measures.all : approved!.held;
    return [`Approved by ${approved!.by} on ${day(approved!.at)}. ${count(cut.count, "company", "companies")} in Clay ${cut.count === 1 ? "matches" : "match"} it (counted ${day(cut.countedAt)}).`, held ? `${heldWords(held)} ${winRates(held)}`.trim() : "It was corrected by hand, so its share of the wins is counted at the next reading."];
  }
  if (!v.rule) {
    if (r.stated?.doubt.length) return [`Stated in ${r.stated.source}, in words gw can't be sure of, so it targets none of them yet. Answer the question below and it shows what that would save.`, counted];
    if (isPartial(r) || (r.unclear.length && !hasLimit(r.stated!.rule))) return [`Stated in ${r.stated!.source}, but gw can't read all of it, so there is nothing to approve yet. Say what the words under "Check first" mean, and it shows what that would save.`, counted];
    const problem = r.stated && !runs(r.cut) ? `Stated in ${r.stated.source}, but no play can run it yet: ${r.cut.problem}.` : `Nothing is stated, and the ${count(r.counted.companies.won, "won company", "won companies")} here ${r.counted.companies.won >= ICP_LIMITS.minCompanies ? "share no size, country or industry" : "are too few to propose one from"}.`;
    return [problem, counted];
  }
  return [`Stated in ${r.stated!.source}. ${heldWords(r.measures.all)}`, `${winRates(r.measures.all)} ${runs(r.cut) ? `${count(r.cut.count, "company", "companies")} in Clay ${r.cut.count === 1 ? "matches" : "match"} it.` : ""}`.trim()];
}

/** What is wrong with what was stated, in plain words, and what that means for plays until a person answers. */
function whyOpen(v: View): string {
  const { stated, measures: { all }, labels } = v.reading;
  const until = "so no play targets by it until a person says who the client sells to";
  if (!hasLimit(stated!.rule)) return `What was stated describes the client and limits nothing, ${until}.`;
  const won = all.inside.won;
  // A win with a blank size or country fits nothing and misses nothing.
  const of = `${num(won + all.outside.won)} past wins${all.unknown.won ? " gw can place" : ""}`;
  return `${won ? `Only ${num(won)} of its ${of} ${won === 1 ? "fits" : "fit"}` : `None of its ${of} fits`} what was stated (${limitWords(stated!.rule, labels)}), ${until}.`;
}

function titleOf(client: ClientConfig, v: View): string {
  const { change, labels } = v.reading;
  if (v.unknown?.saved) return `${client.name}: who it sells to is not known yet, so no play targets by a customer profile.`;
  if (v.which) return `${client.name}: ${whyOpen(v).replace(/^\w/, (x) => x.toLowerCase())}`;
  if (!v.open) return `${client.name}'s customer profile is approved. Every play follows it.`;
  if (v.options.length && change) {
    const names = andList((change.kind === "focus" ? change.dropped : change.added).map((x) => judgedWords(x, labels)));
    return `${client.name}: should plays ${change.kind === "focus" ? `stop targeting ${names}` : v.reading.stated && hasLimit(v.reading.stated.rule) ? `also target ${names}` : "target where it wins"}?`;
  }
  return v.rule ? `${client.name}: should every play follow the profile it stated?` : isPartial(v.reading) || v.reading.unclear.length ? `${client.name}: what does its stated profile limit?` : `${client.name} has no customer profile to approve yet.`;
}

const acceptCommand = (clientId: string, hash: string, choice?: Choice) => `gw client icp ${clientId} --accept --expect ${hash}${choice ? ` --set rule=${choice}` : ""}`;

/** The decision the last reading leaves, or null when there is no reading. */
export function icpDecision(f: Factory, clientId: string): IcpDecision | null {
  const v = viewOf(f, clientId);
  if (!v) return null;
  const hash = viewHash(f, clientId, v);
  return { ...shownOf(f, loadClient(f, clientId), v), hash, accept: v.open && (v.rule || (v.unknown && !v.unknown.saved)) && !v.restated && !v.reread && !v.stale ? acceptCommand(clientId, hash) : null };
}

/** Lines that name limits of different kinds don't say by themselves how those go together, so the question shows both ways. */
function bothReadings(lines: readonly string[], industries: readonly string[]): string | null {
  const kinds = new Set(lines.flatMap((l) => new Masked(l, industries).items.filter(isMarket).map((i) => (i.kind === "region" ? "countries" : i.kind))));
  return kinds.size < 2 ? null : "They may mean only companies that match all of these, or companies that match any one of these. gw can target the first: give its limits. It can't make one filter of the second: approve without an answer, and each play asks whom to target.";
}
/** Whether kept words rule something out, by themselves or as a person agreed. */
const saysNo = (w: string, settled: readonly Settled[]): boolean => rulesOut(w) || settled.some((s) => s.words === w && (s.vague || s.countries.length + s.industries.length + s.sizes.length > 0));
/** A rule is one filter, so its industries aren't tied to the countries they were named with. */
const acrossIn = (rules: readonly Rule[]): string | null => (rules.some((r) => (r.countries?.length ?? 0) > 1 && (r.industries?.length ?? 0) > 1) ? "Every industry is searched in every country." : null);
/** The words that rule out companies the rule's own limits don't already keep out. */
function uncheckedIn(words: readonly string[], rules: readonly Rule[], known: readonly string[], settled: readonly Settled[]): string[] {
  return words.filter((w) => {
    if (!saysNo(w, settled)) return false;
    const { countries, industries, sizes, only, unsettled } = barsIn([w], known, settled);
    if (unsettled.length || !(countries.length + industries.length + sizes.length + Object.keys(only).length)) return true;
    return !rules.every((r) => countries.every((c) => r.countries && !r.countries.includes(c)) && industries.every((i) => r.industries && !r.industries.includes(i)) && sizes.every((s) => r.size && !overlaps(s, r.size)) && PARTS.every((p) => !only[p] || r[p]));
  });
}
/** Of lines kept whole, the parts that say no. */
export const noes = (lines: readonly string[]): string[] => lines.flatMap((x) => { const no = exclusionsIn(x); return no.length ? no : [x]; });
/** What the words rule out, by name. What gw can't match is said to be only words, so nobody takes a filter for granted. */
function neverWords(words: readonly string[], how: string, r: Reading, settled: readonly Settled[], open = false): string {
  const said = [...words, ...exclusionsIn(how)];
  const { countries, industries, sizes, only } = barsIn(said, industriesOf(r), settled);
  const names = (xs: readonly string[]) => [...new Set(xs)].map((x) => r.labels[x] ?? x);
  const found = [
    ...names(industries), ...names(countries), ...new Set(sizes.map(sizeWords)),
    ...(only.countries ? [only.countries.length ? `any country but ${orList(names(only.countries))}` : "any other country"] : []),
    ...(only.industries ? [`any industry but ${orList(names(only.industries))}`] : []), ...(only.size ? ["any other size"] : []),
  ];
  const loose = said.some((x) => {
    const b = barsIn([x], industriesOf(r), settled);
    return saysNo(x, settled) && (b.unsettled.length || !(b.countries.length + b.industries.length + b.sizes.length + Object.keys(b.only).length));
  });
  return found.length ? `${found.join("; ")}${loose ? "; and what is only in words, below" : ""}` : loose ? "only what is in words, below" : open && byAgent(r) ? "the agent found nothing ruled out" : "nothing is ruled out";
}
const industriesOf = (r: Reading): string[] => (r.fields.industries?.values ?? []).map(valueKey);

function shownOf(f: Factory, client: ClientConfig, v: View): Omit<IcpDecision, "hash" | "accept"> {
  const { reading: r } = v;
  const { ended } = v;
  const types = v.types?.values.length ? [] : (v.types?.seen ?? []).flatMap((x) => crmLabel(x.value) ?? []);
  const restated = v.reread && !v.restated ? `The onboarding agent read the client's words again since this reading. Read again before you approve: gw client icp ${client.id} --refresh.` : v.restated ? `The stated profile changed since this reading: ${v.restated.source} now says something else. Read again before you approve: gw client icp ${client.id} --refresh.` : null;
  const cant = v.options.length && r.stated && hasLimit(r.stated.rule) && !runs(r.cut) ? `What was stated can't be kept as it is: ${r.cut.problem}.` : null;
  const all = (v.rule ?? r.stated?.rule)?.also ?? [];
  // What the client says of itself is told once, as background.
  const background = v.which ? [...new Set([...r.stated!.doubt.flatMap((d) => d.lines), ...all.filter((w) => !denies(w) && !saysNo(w, v.settled))])] : [];
  const words = v.which ? all.filter((w) => !background.includes(w)) : all;
  const rules = v.options.length ? v.options.map((o) => o.rule) : v.rule ? [v.rule] : [];
  return {
    title: titleOf(client, v),
    evidence: evidenceOf(v),
    options: v.options,
    targets: v.options.length || v.unknown?.saved ? null : targetWords(v.rule ?? r.stated?.rule ?? { size: null, countries: null, industries: null, also: [] }, { ...v.approved?.labels, ...r.labels }),
    // Beside the question, only what stands behind the option to keep it.
    lines: v.open ? (r.stated?.lines ?? []).filter((l) => !v.which || (v.options.length > 1 && !background.includes(kept(bare(l.line))) && !background.includes(l.line))) : [],
    question: v.open && r.stated?.doubt.length && !v.which ? { lines: r.stated.doubt, asks: ["Which of these are targets, and which never?", ...statesIn(r.stated.doubt.flatMap((d) => d.lines))].join(" "), both: bothReadings(r.stated.doubt.flatMap((d) => d.lines), industriesOf(r)), fill: '"any" where there is no limit, "none" where nothing is ruled out', command: answerCommand(client.id, r) } : null,
    across: acrossIn(rules.length ? rules : r.stated ? [r.stated.rule] : []),
    never: v.open && r.stated?.doubt.length && !v.which ? `${words.some((w) => saysNo(w, v.settled)) ? `${neverWords(words, v.how, r, v.settled)}; ` : ""}not settled for the lines below` : neverWords(words, v.how, r, v.settled, v.open),
    words,
    unchecked: uncheckedIn(words, rules, industriesOf(r), v.settled),
    how: howShown(v),
    checks: [...(restated ? [restated] : v.stale ? [`Which deals are new business changed since this reading. Read again before you approve: gw client icp ${client.id} --refresh.`] : []), ...(ended ? [ended] : []), ...(cant ? [cant] : []), ...(v.open ? r.notes.filter((x) => !v.which || x !== `Nothing is recommended: ${r.doubt}.`) : []), ...(v.open && !v.which ? toCheck(r) : []), ...(v.which && v.options.length > 1 ? toCheck(r).map(ifKept) : [])],
    state: !v.open || v.unknown?.saved ? "confirmed" : v.rule || v.unknown ? "proposed" : "gap",
    nameTypes: v.open && !v.restated && !v.reread && types.length ? types : null,
    restated: v.restated !== null || v.reread || v.stale,
    notKnown: v.unknown && { by: v.unknown.saved ? `${v.unknown.saved.by} on ${day(v.unknown.saved.at)}` : null, answer: fillIn(client.id, v.which ? [v.which.part] : PARTS) },
    which: v.which && { asks: v.which.asks, part: v.which.part, choices: v.which.choices.map((c) => c.says), example: v.which.choices.slice(0, v.which.part === "size" ? 1 : 2).map((c) => c.value).join(", ") },
    background,
    typesAre: types.some(isRecordType) ? RECORD_TYPES : null,
  };
}

/** What to check about the option that keeps what was stated: nothing is a target before it is picked. */
const ifKept = (x: string) => x.replace(/ (?:is|are) (a target|targets) only because/, " would be $1 only because");
/** The command that picks an option instead of the recommended one. */
export const chooseCommand = (clientId: string, hash: string, o: Option): string => acceptCommand(clientId, hash, o.recommended ? undefined : o.choice);
export const optionText = (o: Option) => `${o.label}. Plays target: ${o.targets}. ${o.cost}`;

function section(f: Factory, clientId: string): SheetSection | null {
  const v = viewOf(f, clientId);
  // The profile's own line has every limit in it: what is known about each is the breakdown behind it.
  const behind = new Set<string>([...PARTS, "deal_type"]);
  const facts = v ? factsOf(f, clientId, v).map((x) => ((v.rule || v.which) && behind.has(x.key) && x.state !== "gap" && !x.ask ? { ...x, detail: true } : x)) : [];
  return v && madeFrom({ id: "icp", title: "Ideal customer profile", facts, hash: viewHash(f, clientId, v) }, v);
}

function factsOf(f: Factory, clientId: string, v: View): SheetFact[] {
  const { reading: r, approved, rule } = v;
  const d = shownOf(f, loadClient(f, clientId), v);
  const labels = { ...approved?.labels, ...r.labels };
  const { state } = d;
  const facts: SheetFact[] = [];
  const fact = (key: string, says: string, evidence: string, s: SheetFact["state"], ask?: SheetFact["ask"]) => facts.push({ key, says, evidence, state: s, asOf: r.readAt, ...(ask ? { ask } : {}) });
  const window = r.windowDays ? "in the last 12 months" : "over all time";

  const recommended = v.options.find((o) => o.recommended);
  const ask: SheetFact["ask"] = recommended && !v.which ? { question: d.title, options: v.options.map(optionText), recommended: optionText(recommended), words: hashOf(v.options.map((o) => [ruleSentence(o.rule, labels), filterOf(o.choice === "stated" ? r.cut : r.change?.cut)])) } : undefined;
  const reach = `${v.options.length || v.unknown?.saved ? "" : `${rule ? "Plays target" : "Read so far"}: ${d.targets}. `}Never: ${d.never}.${d.across ? ` ${d.across}` : ""}`;
  fact("rule", v.which && !v.unknown!.saved ? whyOpen(v) : v.unknown && (v.unknown.saved || !v.options.length) ? "Who it sells to: not known yet. No play targets by a customer profile." : rule ? ruleSentence(rule, labels) : v.options.length ? d.title : "There is no profile to approve yet.", [...d.evidence, reach].join(" "), state, ask);
  if (d.background.length) facts.push({ key: "background", says: `Background, in the client's own words: ${d.background.map((x) => `"${x}"`).join(" ")}`, evidence: "It limits nothing, so no play filters by it.", state, asOf: r.readAt, settled: true });
  if (d.question) fact("question", `${d.question.asks} ${d.question.lines.map((x) => `${x.heading ? `Under "${x.heading}": ` : ""}${x.lines.join(" / ")}`).join(" / ")}`, `gw can't be sure of these lines, so none of them is a target yet. ${d.question.both ? `${d.question.both} ` : ""}Give ${andList([...unreadIn(r), "never"])}: ${d.question.fill}.`, "gap");
  // The client's page takes a correction for a line it has, so what is ruled out has one while a person may still have to say it.
  if (d.question || (!v.which && d.lines.some((x) => x.by === "agent"))) fact("never", `Never: ${d.never}.`, d.question ? "" : "As the onboarding agent read it.", d.question ? "gap" : state);
  // One to check is among the checks below, whole.
  d.lines.filter((x) => x.by === "agent" && !x.check).forEach((x, i) => fact(`line_${i + 1}`, `${x.heading ? `Under "${x.heading}": ` : ""}${x.line} → ${x.says.join("; ")}`, "Read by the onboarding agent: gw can't confirm it from the words alone.", state));
  // The question comes first: what the option to keep it rests on is behind --all.
  if (v.which) facts.forEach((x, i) => { if (x.key.startsWith("line_")) facts[i] = { ...x, detail: true }; });
  const behind = new Set(v.which ? toCheck(r).map(ifKept) : []);
  // The sheet is corrected at a prompt too, where no command can be run: it goes beside the line, never in what it says.
  d.checks.forEach((x, i) => {
    const [says, again] = x.split(" Read again before you approve: ");
    facts.push({
      key: `check_${i + 1}`, says: again ? `${says} The counts here are from before that.` : says!, evidence: again ? `To count again: ${again.replace(/\.$/, "")}` : "", asOf: r.readAt,
      ...(behind.has(x) ? { state, detail: true } : { state: "gap" }),
    });
  });

  /** While nobody has said who the client sells to, what was stated is a claim, and no limit. */
  const unknownPart = (p: Part) => `${WHAT[p].title}: not known yet${r.stated?.rule[p] ? ` (stated: ${partWords(r.stated.rule, p, labels)})` : ""}.`;
  for (const p of PARTS) {
    const { title, blank } = WHAT[p];
    const shown = rule ?? r.stated?.rule ?? null;
    if (!r.fields[p]) {
      fact(p, `${title} can't be checked: Clay's companies have no readable ${blank} field.`, r.problems.find((x) => x.includes(` ${blank} `)) ?? "", "gap");
      continue;
    }
    if (v.which?.part === p) {
      const options = [...v.options.filter((o) => o.choice === "unknown").map(optionText), ...v.which.choices.map((c) => c.says), ...v.options.filter((o) => o.choice === "stated").map(optionText)];
      const plain = v.unknown!.saved ? undefined : { question: v.which.asks, options, recommended: options[0]!, form: d.which!.example, words: hashOf([r.stated?.rule, filterOf(r.cut)]), counted: true as const, ...(p === "size" ? {} : { several: true as const }) };
      fact(p, `${title}: not known yet.`, `${topWords(r, p)}${plain ? "" : ` To answer, correct this line, for example to "${d.which!.example}".`}`.trim(), state, plain);
      continue;
    }
    if (v.which) {
      // Nothing to say about it until that is answered; a correction still names it.
      facts.push({ key: p, says: unknownPart(p), evidence: topWords(r, p), state, asOf: r.readAt, detail: true });
      continue;
    }
    const unread = r.stated?.unread[p];
    // Once a person said what plays target, the client's own words no longer stand open.
    if (unread && !rule) {
      fact(p, `${title}: the stated profile can't be read as a limit, because ${unread}.`, topWords(r, p), "gap");
      continue;
    }
    if (v.unknown) {
      fact(p, unknownPart(p), topWords(r, p), "gap");
      continue;
    }
    const was = r.stated?.rule[p];
    const changed = shown && r.stated && canonical(shown[p]) !== canonical(was) && v.open;
    const evidence = was ? `Of what was stated here, ${heldWords(r.measures[p])} ${winRates(r.measures[p])} ` : "Nothing is stated. ";
    fact(p, `${title}: ${shown ? partWords(shown, p, labels) : "no limit"}${changed ? ` (stated: ${partWords(r.stated!.rule, p, labels)})` : ""}`, `${evidence}${topWords(r, p)}`.trim(), rule ? state : "gap");
  }
  if (d.words.length) fact("also", `Also, as stated: ${d.words.join("; ")}.`, `Kept in the rule as written, and not counted.${d.unchecked.length ? ` gw can't check this, so plays may still find such companies: ${noes(d.unchecked).join("; ")}.` : ""}`, rule ? state : "gap");
  if (d.how) fact("how", `How to apply it: ${d.how}`, "Set before, and kept after the filter.", rule ? state : "gap");

  const both = (x: z.infer<typeof CountSchema>) => `${x.won === null ? "unknown" : num(x.won)} won, ${x.lost === null ? "unknown" : num(x.lost)} lost`;
  const { counts } = r.dealTypes;
  if (counts && !v.stale) fact("deal_type", "New business is counted apart from renewals and expansions.", `Companies with a deal of each kind: new business ${both(counts.newBusiness)}; renewals and expansions ${both(counts.other)}; no known type ${both(counts.unknown)}. A company can be in more than one. Which types are new business is the line fields.new_business.`, state);
  else fact("deal_type", v.stale ? "These counts are by other deal types than the sheet now calls new business." : "New business can't be told apart from renewals and expansions, so both are in these counts.", d.nameTypes ? `The deal types in Clay don't say which is which: ${orList(d.nameTypes.slice(0, 6).map((x) => `"${x}"`))}${d.nameTypes.length > 6 ? ` and ${num(d.nameTypes.length - 6)} more` : ""}. To say so, correct the line fields.new_business${d.typesAre ? ", which says what these ids are" : ""}.` : v.stale ? "They have to be read again." : "Clay's deals have no type field with values.", "gap");
  // A missing size, country or industry field has its own line above.
  const limits = r.lasting.filter((x) => !PARTS.some((p) => !r.fields[p] && x.includes(` ${WHAT[p].blank} `)));
  if (limits.length) fact("limits", `About these counts: ${limits.join("; ")}.`, "", "gap");
  const out = leftOut(r);
  if (out.length) fact("left_out", `Left out of the counts: ${out.join("; ")}.`, `Of ${count(r.counted.found, "company", "companies")} with a closed deal ${window}. A blank is never evidence.`, "gap");
  return facts;
}

/** Where the wins really are, part by part: what a person answers the question with. */
const winsIn = (r: Reading): string => ((parts) => (parts.length ? `The wins, most first: ${parts.join("; ")}.` : ""))((["industries", "countries", "size"] as const).flatMap((p) => ((top) => (top ? [top.replace("Most won: ", `${{ size: "employees", countries: "countries", industries: "industries" }[p]} `).replace(/\.$/, "")] : []))(topWords(r, p))));
/** How many wins hold a usable value of this part, when so many don't that the groups alone would mislead. Null otherwise. */
function knownWins(r: Reading, p: Part): number | null {
  const known = r.groups[p].reduce((n, g) => n + g.won, 0);
  const { won } = r.counted.companies;
  return won - known > ICP_LIMITS.maxBlank * won ? known : null;
}
/** The groups most wins came from: "Most won: 51–200 (40), 201–500 (21), known for 70 of 100 wins". */
function topWords(r: Reading, p: Part): string {
  const top = [...r.groups[p]].filter((g) => g.won && g.label !== "all others").sort((a, b) => b.won - a.won).slice(0, 3);
  const known = knownWins(r, p);
  return top.length ? `Most won: ${top.map((g) => `${g.label} (${num(g.won)})`).join(", ")}${known === null ? "" : `, known for ${num(known)} of ${num(r.counted.companies.won)} wins`}.` : "";
}

export interface EvidenceTable {
  title: string;
  rows: Array<{ label: string; won: number; lost: number; rate: string }>;
}

/** The counts behind the facts, for a person: won and lost companies by size, country and industry. */
export function evidenceTables(f: Factory, clientId: string): EvidenceTable[] {
  const r = lastReading(f, clientId);
  if (!r) return [];
  return PARTS.flatMap((p) => {
    const rows = r.groups[p].filter((g) => sum(g)).map((g) => ({ ...g, rate: sum(g) < ICP_LIMITS.minCompanies ? `${pct(g.won, sum(g))} (few)` : pct(g.won, sum(g)) }));
    return rows.length ? [{ title: WHAT[p].title, rows }] : [];
  });
}

/** What the last reading couldn't read, in plain words. */
export const readingProblems = (f: Factory, clientId: string): string[] => lastReading(f, clientId)?.problems ?? [];

// Approving.

const CORRECTABLE = ["rule", ...PARTS, "never", "also", "how"];
const ANY = /^(?:any|all|none|no limit)$/i;

function correctedValues(reading: Reading, p: "countries" | "industries", text: string): string[] | null {
  if (ANY.test(text.trim())) return null;
  const field = reading.fields[p];
  const known = new Set((field?.values ?? []).map(p === "countries" ? countryKey : valueKey));
  // "Hospital and Health Care" is one industry: the longest name Clay knows at each place is the one meant.
  const [key, pieces] = [p === "countries" ? countryKey : valueKey, text.split(/(,|\bor\b|\band\b)/i)];
  const keys: string[] = [];
  if (p === "countries") {
    const shared = pieces.map((x) => x.trim()).find(isShared);
    const state = pieces.map((x) => x.trim()).find((x) => !isCountry(x) && !known.has(key(x)) && new Masked(x, []).items.some((i) => i.state && i.raw === x));
    const keeps = "for that, name the country plays may search, and the state stays in the client's words.";
    if (shared) throw new FactoryError(`Not saved: ${whichPlace(countryKey(shared))} For the country, say "${countryName(countryKey(shared))}". gw doesn't filter on a US state: ${keeps}`);
    if (state) throw new FactoryError(`Not saved: "${state}" is a US state, and no country. gw doesn't filter on a US state: ${keeps}`);
  }
  for (let i = 0; i < pieces.length; i += 2) {
    let end = pieces.length;
    const name = () => pieces.slice(i, end).join("").trim();
    while (end > i + 1 && !known.has(key(name()))) end -= 2;
    if (name()) keys.push(key(name()));
    i = end - 1;
  }
  const missing = keys.filter((k) => !known.has(k));
  if (missing.length) throw new FactoryError(`Not saved: no company in Clay has the ${WHAT[p].blank} ${orList(missing.map((x) => `"${x}"`))}. ${known.size ? `The most common: ${[...known].slice(0, 8).map((k) => reading.labels[k] ?? k).join(", ")}` : `Its companies have no ${WHAT[p].blank} there, so answer that part with "any"`}.`);
  if (!keys.length) throw new FactoryError(`Not saved: ${p} needs one or more names, or "any".`);
  return [...new Set(keys)];
}

/** Refuses when the profile the client states isn't the one that was read. */
function assertCurrent(f: Factory, client: ClientConfig, v: View, preview = false): void {
  const { reading: r, approved } = v;
  let now = v.restated;
  // A preview has no login and saves nothing: what the page read stands, and the yes asks Clay again.
  if (!preview && !now && !approved && (!r.stated || r.stated.source === IN_CLAY) && !statedHere(f, client.id)) {
    const inClay = statedInClay(clayx(CONTEXT_CALL, callOptions(f, client)));
    if (inClay !== undefined && inClay?.text !== r.stated?.text) now = inClay ?? { source: IN_CLAY, text: "", how: "" };
  }
  if (!now && v.reread) throw new FactoryError(`Not saved: the onboarding agent read the client's words again since you read this. Read it again: gw client icp ${client.id} --refresh`);
  if (!now) return;
  const says = (x: { text: string; how: string } | null) => `"${short(shownRule([x?.text, x?.how].filter(Boolean).join(" ") || "nothing"))}"`;
  throw new FactoryError(`Not saved: the profile stated for ${client.id} changed since you read it.\nYou read: ${says(r.stated)}\nNow ${now.source} says: ${says(now)}\nRead it again: gw client icp ${client.id} --refresh`);
}
/** What to ask about a US state in the client's words: no filter by country holds one. */
function statesIn(lines: readonly string[]): string[] {
  const states = [...new Set(lines.flatMap((x) => new Masked(x, []).items.filter((i) => i.state).map((i) => i.raw)))];
  const both = states.filter(isCountry);
  return [...both.map((x) => countryKey(x)).map((x) => `${whichPlace(x)} For the country, answer "the country ${x}".`),
    ...(states.length ? [`${both.length ? "A US state" : orList(states.map((x) => `"${x}"`))} is no country, so gw keeps it in the client's words and doesn't filter on it: answer with the country plays may search, or "any".`] : [])];
}
const short = (x: string) => (x.length > 300 ? `${x.slice(0, 300)}…` : x).replace(/\s+/g, " ");

/** Lines of each side a refusal prints: enough to see what moved. */
const DIFFER = 3;
/** A yes is to what the person read: refuses one given on an older reading, or to another person's answer. */
function assertAsRead(f: Factory, client: ClientConfig, v: View, expected: string | undefined): void {
  if (expected === undefined) throw new FactoryError(`Not saved: say which profile you read, with --expect <hash>. gw client icp ${client.id} prints the whole command.`);
  if (!new RegExp(`^[0-9a-f]{${HASH}}$`).test(expected)) throw new FactoryError(`--expect wants the ${HASH}-character hash gw client icp printed (lowercase hex); ${JSON.stringify(expected)} isn't one.`);
  if (viewHash(f, client.id, v) === expected) return;
  const { reading: r, approved } = v;
  const read = r.seen.find((x) => x.hash === expected);
  const now = linesOf(f, client.id, v);
  const at = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
  const why = approved && read && approved.at >= read.at ? `${approved.by} approved a profile on ${at(approved.at)}` : `the deals were read again on ${at(r.readAt)}`;
  const only = (xs: string[], others: string[]) => xs.filter((x) => !others.includes(x)).slice(0, DIFFER).map(short).join("\n  ");
  const [was, is] = read ? [only(read.says, now), only(now, read.says)] : ["", short(now[0]!)];
  const differs = !read ? `.\nNow: ${is}` : `, because ${why}.\n${was || is ? `You read: ${was || "nothing more"}\nNow: ${is || "nothing in its place"}` : "The decision reads the same, and the counts or the filter behind it differ (--details)."}`;
  throw new FactoryError(`Not saved: this isn't the profile you read${differs}\nRead it again: gw client icp ${client.id}`);
}

/** The words and names a rule is checked against. */
interface Wording {
  how: string;
  known: readonly string[];
  labels: Labels;
  /** The size the client stated. */
  stated: SizeRange | null;
  settled: readonly Settled[];
}
/** What a rule would target although the client's own words rule it out. */
function contradiction(rule: Rule, w: Wording): { names: string; words: string; key: "also" | "how" } | null {
  for (const [key, said] of [["also", rule.also], ["how", exclusionsIn(w.how)]] as const) {
    for (const words of said) {
      const bars = barsIn([words], w.known, w.settled);
      const out = (p: "countries" | "industries") => (rule[p] ?? []).filter((k) => bars[p].includes(k) || (bars.only[p]?.length && !bars.only[p].includes(k)));
      const hit = [...out("countries"), ...out("industries")].map((k) => w.labels[k] ?? k);
      const { size } = rule;
      // "50-500 employees, but not 200-300" stands as stated: the filter can't leave out the middle, and gw says so.
      const newly = (s: SizeRange) => overlaps(s, size!) && !(w.stated && overlaps(s, w.stated));
      const beyond = bars.only.size && w.stated && size && !covers([w.stated], size);
      if (size && (covers(bars.sizes, size) || bars.sizes.some(newly) || beyond)) hit.push(sizeWords(size));
      if (hit.length) return { names: orList(hit), words, key };
    }
  }
  return null;
}

interface Resolved {
  rule: Rule;
  how: string;
  cut: CheckedCut;
  /** What the person's answers settle. */
  settled: Settled[];
}
/** What `--set never=` rules out, one thing at a time: the longest name Clay knows at each comma is the one meant. */
function nevers(r: Reading, text: string): string[] {
  if (ANY.test(text.trim())) return [];
  const known = industriesOf(r);
  const pieces = text.split(/(,(?!\d{3}(?!\d))|;)/);
  const out: string[] = [];
  for (let i = 0; i < pieces.length; i += 2) {
    let end = pieces.length;
    const name = () => pieces.slice(i, end).join("").trim();
    while (end > i + 1 && !known.includes(valueKey(name()))) end -= 2;
    if (name()) out.push(leaveOut(name()));
    i = end - 1;
  }
  return out;
}
/** Markets the client's unsettled lines name, and that the answer neither targets nor rules out. */
function unsaidIn(words: readonly string[], rule: Rule, r: Reading): string[] {
  const bars = barsIn(rule.also.filter((x) => !words.includes(x)), industriesOf(r));
  const said = (kind: "countries" | "industries", x: string) => Boolean(rule[kind]?.includes(x)) || bars[kind].includes(x);
  return [...new Set(words.flatMap((w) => new Masked(w, industriesOf(r)).items).filter((i) => isMarket(i) && !(i.kind === "size" ? (rule.size && covers([rule.size], i.size!)) || covers(bars.sizes, i.size!) : i.kind !== "region" && i.values.every((x) => said(i.kind as "countries" | "industries", x)))).map((i) => i.raw))];
}
/** What a yes with these corrections saves: checked against the client's own words, and counted in Clay. */
function resolve(f: Factory, client: ClientConfig, v: View, given: Record<string, string>): Resolved {
  const { reading: r } = v;
  if (!runs(r.cut) && r.cut.problem === REREAD) throw new FactoryError(`Not saved: ${REREAD}. Run gw client icp ${client.id} --refresh.`);
  const { rule: ruleText, how: howText, ...parts } = given;
  let rule: Rule = v.rule ?? r.stated?.rule ?? { size: null, countries: null, industries: null, also: [] };
  const said = ruleText?.trim();
  const lost = v.open ? unreadIn(r) : [];
  const doubt = v.open ? (r.stated?.doubt ?? []) : [];
  // What isn't settled is never dropped in silence: a yes says each such part, or "any", and what is ruled out, or "none".
  const missing = v.which ? [] : [...(said === undefined || said === "stated" ? lost : []), ...(doubt.length ? ["never" as const] : [])].filter((p) => parts[p] === undefined);
  if (missing.length) throw new FactoryError(`Not saved: nothing here can be approved as it stands. ${doubt.length ? `These lines aren't settled: ${doubt.flatMap((d) => d.lines).map((x) => `"${short(x)}"`).join(", ")}. Which are targets, and which never?` : `${andList([...new Set(lost.map((p) => r.stated!.unread[p]!))])}.`} Say it with --set, "any" where there is no limit${doubt.length ? ' and "none" where nothing is ruled out' : ""}: ${fillIn(client.id, missing)}`);
  if (!Object.keys(given).length && !v.rule && v.options.length) throw new FactoryError(`Not saved: nothing here can be approved as it stands. Choose one of the options gw client icp ${client.id} prints.`);
  if (said !== undefined) {
    const chosen = v.options.find((o) => said === optionText(o) || said === o.choice)?.rule ?? (said === "stated" && v.open ? r.stated?.rule : undefined);
    if (chosen) rule = chosen;
    else {
      const typed = parseStated(said, industriesOf(r));
      if (typed.doubt.length && new Masked(said, industriesOf(r)).items.some(isMarket)) throw new FactoryError(`Not saved: gw can't be sure what "${said}" targets. Give only what plays target, like --set "rule=50-1,000 employees in the United States or Canada", and what they never do with --set never="…".`);
      const unread = PARTS.flatMap((p) => typed.unread[p] ?? [])[0];
      if (unread || !hasLimit(typed.rule)) throw new FactoryError(`Not saved: "${said}" doesn't read as a profile${unread ? `: ${unread}` : ""}. ${v.options.length ? `Say ${orList(v.options.map((o) => `"${o.choice}"`))}, or give` : "Give"} one like "50-1,000 employees in the United States or Canada".`);
      // New limits don't take back what the client said beside the old ones, exclusions first of all.
      const have = new Set(typed.rule.also.map((x) => x.toLowerCase()));
      rule = { ...typed.rule, also: [...typed.rule.also, ...rule.also.filter((x) => !have.has(x.toLowerCase()))] };
    }
  }
  if (parts.size !== undefined) {
    const size = ANY.test(parts.size.trim()) ? null : parseSize(parts.size);
    if (!size && !ANY.test(parts.size.trim())) throw new FactoryError(`Not saved: "${parts.size}" isn't one size range. Give one like "50-1,000", "200+" or "any".`);
    rule = { ...rule, size };
  }
  for (const p of ["countries", "industries"] as const) if (parts[p] !== undefined) rule = { ...rule, [p]: correctedValues(r, p, parts[p]!) };
  // The client's own lines stay in the rule, and what the answer leaves unsaid still stops a suggestion.
  const lines = doubt.flatMap((d) => d.words);
  /** Whether what an answer leaves unsaid of a line has to stay a warning. A description rules nothing out. */
  const vague = (x: string) => !v.which && unsaidIn([x], { ...rule, also: rule.also.filter((y) => y === x || !lines.includes(y)) }, r).length > 0;
  rule = { ...rule, also: [...new Set([...rule.also, ...lines])] };
  if (parts.also !== undefined) rule = { ...rule, also: ANY.test(parts.also.trim()) ? [] : parts.also.split(";").map((x) => x.trim()).filter(Boolean) };
  const no = parts.never === undefined ? [] : nevers(r, parts.never);
  rule = { ...rule, also: [...new Set([...rule.also, ...no])] };
  const none = { countries: [], industries: [], sizes: [], only: {} };
  const settled: Settled[] = [
    ...lines.map((x) => ({ ...none, words: x, vague: vague(x) })),
    ...no.filter((x) => barsIn([x], industriesOf(r)).unsettled.length).map((x) => ({ ...none, words: x, vague: true })),
  ];
  const how = howText === undefined ? v.how : ANY.test(howText.trim()) ? "" : howText.trim();
  const clash = contradiction(rule, { how, known: industriesOf(r), labels: r.labels, stated: r.stated?.rule.size ?? null, settled: [...settled, ...v.settled] });
  if (clash) throw new FactoryError(`Not saved: it would target ${clash.names}, which the profile rules out ("${clash.words}"). To change what is ruled out too, give ${clash.key === "also" ? "every condition" : "all of how it is applied"} again with --set ${clash.key}="…".`);
  // Counted already for the rules a person was shown; a corrected one is counted now, and refused when Clay can't.
  const fits = ruleCut(rule, r.fields);
  const mine = v.approved && !("problem" in fits) && canonical(v.approved.cut.filter) === canonical(fits.filter) ? v.approved.cut : undefined;
  const cut = "problem" in fits ? fits : (measured(r, rule)?.cut ?? mine ?? checkedCut(callOptions(f, client), rule, r.fields));
  if ("problem" in cut) throw new FactoryError(`Not saved: a play couldn't run this profile, because ${cut.problem}.`);
  return { rule, how, cut, settled };
}

const sameRule = (a: Rule, b: Rule) => ruleKey(a) === ruleKey(b);
/** The count and the shares of a rule the reading measured. */
const measured = (r: Reading, rule: Rule): { cut: CheckedCut; held: Measure } | undefined =>
  [...(r.change ? [{ rule: r.change.rule, cut: r.change.cut, held: r.change.measures.all }] : []), ...(r.stated && runs(r.cut) ? [{ rule: r.stated.rule, cut: r.cut, held: r.measures.all }] : [])].find((x) => sameRule(x.rule, rule));

function givenOf(corrections: Record<string, string>): { expect: string | undefined; given: Record<string, string> } {
  const { expect, ...given } = corrections;
  // Before anything is written: a preview keeps what was typed.
  for (const [k, x] of Object.entries(given)) refuseSecrets(x, `What you gave for ${JSON.stringify(k)}`);
  refuseSecrets(Object.values(given).join(" "), "This correction");
  const unknown = Object.keys(given).filter((k) => !CORRECTABLE.includes(k));
  if (unknown.includes("deal_type")) throw new FactoryError("Not saved: which deals are new business is a line of the client sheet, and every count follows it. Correct fields.new_business there.");
  if (unknown.length) throw new FactoryError(`Not saved: ${orList(unknown.map((k) => `"${k}"`))} can't be corrected here. You can correct ${orList(CORRECTABLE)}.`);
  return { expect, given };
}

/** A correction as it would be saved, for a person to read first. */
export interface Preview {
  /** The rule every play would follow. */
  sentence: string;
  targets: string;
  never: string;
  across: string | null;
  how: string;
  /** Companies in Clay that match it, by Clay's own count. */
  count: number;
  filter: unknown;
  words: string[];
  unchecked: string[];
  /** Markets the client's lines name that this neither targets nor rules out. */
  unsaid: string[];
  /** Says yes to exactly this. */
  hash: string;
}

/** Whether these corrections change what was shown, so a person has to read the result first. Choosing an option doesn't. */
export const needsPreview = (given: Record<string, string>): boolean => Object.entries(given).some(([k, v]) => !(k === "rule" && /^(?:focus|wider|stated|unknown)$/.test(v.trim())));

/** Whether a hash says yes to a correction the person was shown. */
export const isPreviewed = (f: Factory, clientId: string, hash: string): boolean => Boolean(lastReading(f, clientId)?.drafts.some((d) => d.hash === hash));

/** Whether a yes leaves the profile a question: a plain one does, while it is one. */
const saysUnknown = (v: View, given: Record<string, string>): boolean => v.unknown !== null && Object.keys(given).every((k) => k === "rule") && [undefined, "unknown", optionText(unknownOption(v.unknown.nevers))].includes(given.rule?.trim());

const DRAFTS = 10;
/** Works out what corrections would save, without saving it as the profile. The hash it returns saves exactly that. */
export function previewCorrections(f: Factory, clientId: string, corrections: Record<string, string>): Preview {
  const client = loadClient(f, clientId);
  return withClientLock(f, clientId, () => {
    const { expect, given: typed } = givenOf(corrections);
    const v = viewOf(f, clientId);
    if (!v) throw new FactoryError(`Nothing has been read for ${clientId} yet. Run gw client icp ${clientId} first.`);
    const given = answersOf(v, typed);
    assertCurrent(f, client, v);
    if (expect !== undefined) assertAsRead(f, client, v, expect);
    if (saysUnknown(v, given)) throw new FactoryError(`"Not known yet" is saved as it is printed, with nothing to look at first: use the command gw client icp ${clientId} prints for it.`);
    const x = resolve(f, client, v, given);
    const base = viewHash(f, clientId, v);
    const sentence = ruleSentence(x.rule, v.reading.labels);
    const hash = hashOf({ base, sentence, how: x.how, filter: x.cut.filter, count: x.cut.count });
    const says = [sentence, `${count(x.cut.count, "company", "companies")} in Clay ${x.cut.count === 1 ? "matches" : "match"} it.`, ...(x.how ? [`How to apply it: ${x.how}`] : [])];
    writeJson(join(clientDir(f, clientId), READING_FILE), { ...v.reading, drafts: [{ hash, base, given, ...x }, ...v.reading.drafts.filter((d) => d.hash !== hash && d.base === base)].slice(0, DRAFTS), seen: seenWith(v.reading.seen, { hash, says }) });
    return previewOf(v, { ...x, hash, given });
  });
}
function previewOf(v: View, x: Resolved & { hash: string; given: Record<string, string> }): Preview {
  const r = v.reading;
  const settled = [...x.settled, ...v.settled];
  return {
    sentence: ruleSentence(x.rule, r.labels), targets: targetWords(x.rule, r.labels), never: neverWords(x.rule.also, x.how, r, settled, v.open && x.given.never === undefined), across: acrossIn([x.rule]),
    how: x.how, count: x.cut.count, filter: x.cut.filter, words: x.rule.also, unchecked: uncheckedIn(x.rule.also, [x.rule], industriesOf(r), settled), unsaid: unsaidIn(x.settled.map((y) => y.words), x.rule, r), hash: x.hash,
  };
}

/** For the sheet: a corrected profile as it would be saved, with Clay's own count of it. The same words on the same page are counted once. */
function readBack(f: Factory, clientId: string, given: Record<string, string>, shown: SheetSection): ReadBack | null {
  const v = shown[MADE_FROM] as View;
  given = answersOf(v, given);
  // An option was on the page whole, with its count.
  if (Object.entries(given).every(([k, x]) => k === "rule" && v.options.some((o) => x === o.choice || x === optionText(o)))) return null;
  const draft = v.reading.drafts.find((d) => d.base === shown.hash && canonical(d.given) === canonical(given));
  const p = draft ? previewOf(v, draft) : previewCorrections(f, clientId, { ...given, expect: shown.hash });
  const quiet = p.words.filter((x) => !p.unchecked.includes(x));
  return {
    lines: [
      `Every play would follow: ${p.sentence}`,
      `${count(p.count, "company", "companies")} in Clay ${p.count === 1 ? "matches" : "match"} it. Its share of the past wins is counted at the next reading.`,
      `Plays target: ${p.targets}.${p.across ? ` ${p.across}` : ""} Never: ${p.never}.`,
      ...(p.unsaid.length ? [`Neither a target nor ruled out, though the client's lines name ${p.unsaid.length === 1 ? "it" : "them"}: ${p.unsaid.map((x) => `"${x}"`).join(", ")}.`] : []),
      ...(quiet.length ? [`Kept as stated, and in no filter: ${quiet.join("; ")}.`] : []),
      ...(p.unchecked.length ? [`gw can't check this, so plays may still find such companies: ${noes(p.unchecked).join("; ")}.`] : []),
      ...(p.how ? [`How to apply it: ${p.how}`] : []),
    ],
    say: given,
    expect: p.hash,
  };
}

function accept(f: Factory, clientId: string, corrections: Record<string, string>, by: string, shown?: SheetSection, preview = false): void {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Approving a customer profile needs a person at the terminal, outside a play stage.");
  const client = loadClient(f, clientId);
  withClientLock(f, clientId, () => {
    // What the page was made from, not what the files hold by now.
    const v = shown ? (shown[MADE_FROM] as View) : viewOf(f, clientId);
    if (!v) throw new FactoryError(`Nothing has been read for ${clientId} yet. Run gw client icp ${clientId} first.`);
    const r = v.reading;
    const { expect, given: typed } = givenOf(corrections);
    const given = answersOf(v, typed);
    assertCurrent(f, client, v, preview);
    const draft = r.drafts.find((d) => d.hash === expect && d.base === viewHash(f, clientId, v));
    if (draft && canonical(draft.given) !== canonical(given)) throw new FactoryError(`Not saved: --expect ${draft.hash} says yes to ${Object.entries(draft.given).map(([k, x]) => `${k}=${x}`).join(", ")}, and these corrections are others. Read what they would save first: run the command without --accept and --expect.`);
    if (!draft) assertAsRead(f, client, v, expect);
    // Nothing new was said about a profile whose counts are out of date: it stays as it was approved.
    if (v.stale && v.approved && !Object.keys(given).length) return;
    if (!v.stale && saysUnknown(v, given)) {
      saveNotKnown(f, clientId, v, by);
      return remember(f, clientId);
    }
    const { rule, how, cut, settled } = draft ?? resolve(f, client, v, given);
    const sentence = ruleSentence(rule, r.labels);
    // A new version makes every play in flight answer to it, so the same rule with the same filter writes none.
    const before = v.approved;
    // Only what is still in force can stay as it is: the standard may have been changed since the page was made.
    const inPlace = approvedProfile(f, clientId);
    const unchanged = inPlace && inPlace.sentence === sentence && inPlace.how === how && canonical(inPlace.cut.filter) === canonical(cut.filter);
    const saved = unchanged ? inPlace.cut : cut;
    if (!unchanged) refuseSecrets(`${sentence}\n${how}`, "This profile");
    if (!unchanged) setStandard(f, clientId, { key: ICP_STANDARD, rule: sentence, implementation: filterWords(saved, how), by });
    retireProposal(f, clientId, ICP_STANDARD);
    const approved: ApprovedProfile = {
      rule, sentence, how, labels: Object.fromEntries([...(rule.countries ?? []), ...(rule.industries ?? [])].map((k) => [k, r.labels[k] ?? k])),
      settled: [...settled, ...v.settled].filter((x, i, all) => rule.also.includes(x.words) && all.findIndex((y) => y.words === x.words) === i),
      fields: Object.fromEntries(PARTS.flatMap((p) => (r.fields[p] ? [[p, r.fields[p].id]] : []))),
      cut: saved,
      readAt: r.readAt,
      held: measured(r, rule)?.held ?? null,
      declined: [...(before?.declined ?? []), ...(r.change ? [r.change.rule] : [])].filter((x, i, all) => !sameRule(x, rule) && all.findIndex((y) => sameRule(y, x)) === i),
      by, at: nowIso(),
    };
    writeJson(join(clientDir(f, clientId), APPROVED_FILE), Approved.parse(approved));
    remember(f, clientId);
  });
}

/** What words rule out, each clause as the client says it. Under a label that says no ("Not a fit: resellers. Brokers."), nobody can tell where it ends, so all of it. */
const outIn = (words: string): string[] => words.split("\n").flatMap((l) => (mayRuleOut(labelOf(bare(l)) ?? "") ? [kept(bare(l))] : exclusionsIn(l).filter((w) => rulesOut(w) && namesSomething(w, []))));
/** How the profile is applied, as a yes to this page saves it: with "not known yet" the old profile's own words go too. */
const howShown = (v: View): string => (v.unknown ? outIn(v.how).join("; ") : v.how);
/** Said over words of a profile nobody has agreed to, wherever a play reads them. */
const NOT_AGREED = "not agreed yet. gw can't tell which of these are ruled out. Don't target by them, and ask a person about any company they may rule out:";
/**
 * What a play still reads of a section that states a profile, while who the client sells to isn't known: every line as it
 * is written, with its heading, its parent bullet and its table's head. A line is left out only when gw reads all of it
 * as a target and all else in the section too, because any line may be about another. Each stands in a quote under a
 * notice, so none reads as an agreed target. Null when nothing is left.
 */
export function notAgreed(text: string, industries: readonly string[], source: string, title = "ICP"): string | null {
  const all = blocksOf(`# ${title}\n${text}`, industries).map((b) => ({ ...b, over: b.over.slice(1) }));
  let lines = text.split("\n").map((l) => l.trimEnd());
  if (all.every((b) => b.is !== "doubt")) {
    const stays = all.filter((b) => b.is !== "plain");
    const [said, heads, gone] = [stays.flatMap((b) => b.lines.map((l) => l.text)), stays.flatMap((b) => b.over), all.filter((b) => b.is === "plain").flatMap((b) => [...b.lines.map((l) => l.text), ...b.over])];
    lines = stays.length ? lines.filter((l) => !gone.includes(l.trim()) && !gone.includes(bare(l).replace(/\s*:$/, "")) || said.includes(l.trim()) || heads.includes(bare(l).replace(/\s*:$/, ""))) : [];
  }
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines.length ? [`From ${source}, ${NOT_AGREED}`, "", ...lines.map((l) => (l ? `> ${l}` : ">"))].join("\n") : null;
}
/** Of research's own words, only the parts that may rule something out, whole. Its advice on whom to target goes with the old profile. */
export function notAgreedResearch(text: string): string | null {
  const says = (x: string) => mayRuleOut(x) || doubtfulSign(x);
  const blocks = blocksOf(text, []);
  // "None of these": it may be about any other part.
  const all = blocks.some((b) => b.lines.some((l) => says(l.text) && !namesSomething(l.text, [])));
  const lines = blocks.filter((b) => all || [...b.over, ...b.lines.map((l) => l.text)].some(says)).flatMap((b) => [...b.over.slice(-1).map((x) => `${x}:`), ...b.lines.map((l) => `${"  ".repeat(l.under.length)}${l.text}`)]);
  return lines.length ? [`From gw's research, ${NOT_AGREED}`, "", ...lines.map((l) => `> ${l}`)].join("\n") : null;
}
/** The last reading, or none where nobody can open it: then more of the client's words stay in doubt, and none is lost. */
function readingIfAny(f: Factory, clientId: string): Reading | null {
  try {
    return lastReading(f, clientId);
  } catch (e) {
    if (!(e instanceof ClientFileError)) throw e;
    return null;
  }
}
/** The words a client's profile was stated in when they aren't in its CLAUDE.md, for a play's copy of that: "not known yet" took the place of the standard that held them. */
export function statedElsewhere(f: Factory, clientId: string): string | null {
  const x = readingIfAny(f, clientId)?.stated;
  const { source, text, how } = x ?? standardSaid(f, clientId) ?? { source: IN_CONTEXT, text: "", how: "" };
  if (source === IN_CONTEXT) return null;
  // The words of an approved profile are gw's own, but for what was kept beside its limits.
  const said = [x && source === APPROVED_SOURCE ? x.rule.also.join("\n") : text, how].filter(Boolean).join("\n");
  return source === RESEARCH_SAID ? notAgreedResearch(said) : notAgreed(said, knownIndustries(f, clientId), source);
}
/** The names of the industries the client's companies hold, as the last reading has them. */
export const knownIndustries = (f: Factory, clientId: string): string[] => ((r) => (r ? industriesOf(r) : []))(readingIfAny(f, clientId));
/** What every stage reads while nobody has said who the client sells to. What the client rules out still holds. */
function saveNotKnown(f: Factory, clientId: string, v: View, by: string): void {
  const nevers = v.unknown!.nevers.map((x) => x.replace(/\.$/, ""));
  const rule = `${NOT_KNOWN} who this client sells to. Target no company by a customer profile, whatever CLAUDE.md or Clay's business context says of one: ask a person whom this play targets.${nevers.length ? ` What the client rules out stays ruled out: ${nevers.join("; ")}.` : ""}`;
  const now = notKnown(f, clientId);
  // How the old profile was applied goes with it, but for what that rules out.
  const implementation = howShown(v);
  if (now?.rule === rule && now.implementation === implementation) return;
  setStandard(f, clientId, { key: ICP_STANDARD, rule, implementation, by });
}
/** Whether who the client sells to is a question only a person answers, so nothing may put a guess in force. A reading nobody can open counts as one. */
export function profileIsOpen(f: Factory, clientId: string): boolean {
  if (notKnown(f, clientId)) return true;
  if (approvedProfile(f, clientId)) return false;
  try {
    const v = viewOf(f, clientId);
    // The client's own words were read, and nobody has seen yet what they limit.
    return v ? v.unknown !== null : clientsOwn(f, clientId) !== null;
  } catch (e) {
    if (!(e instanceof ClientFileError)) throw e;
    return true;
  }
}

/** Whether the client's wins were ever read beside its profile. */
export const isRead = (f: Factory, clientId: string): boolean => existsSync(join(clientDir(f, clientId), READING_FILE));

/** Whether research's proposals are down to the customer profile, which waits for the answer to that question. */
export function onlyProfileWaits(f: Factory, clientId: string): boolean {
  try {
    const waiting = load(f, clientId, "standards.proposed.json", ProposedStandards)?.standards ?? [];
    return waiting.length > 0 && waiting.every((x) => x.key === ICP_STANDARD) && profileIsOpen(f, clientId);
  } catch (e) {
    if (!(e instanceof ClientFileError)) throw e;
    return false;
  }
}

const REREAD = "the deals have to be read again by the deal types the client sheet now calls new business";

export interface OldProfilePlay {
  ref: string;
  /** Where it is, as a person says it: "Gate B", "Build". */
  at: string;
  /** How to have it planned again. */
  next: string;
}

/** Plays in flight that were researched or planned under another profile than the one in force, so they need a replan. */
export function playsOnOldProfile(f: Factory, clientId: string): OldProfilePlay[] {
  const now = loadStandards(f, clientId).find((s) => s.key === ICP_STANDARD);
  return listPlays(f, clientId).flatMap((play) => {
    if (play.status === "done" || play.status === "retired") return [];
    const dir = playDir(f, play);
    if (!existsSync(join(dir, ".greenware", "context", "client"))) return [];
    let then: Standard | undefined;
    try {
      then = standardsIn(dir).find((s) => s.key === ICP_STANDARD);
    } catch (e) {
      if (!(e instanceof ClientFileError)) throw e; // a damaged copy says nothing: a replan writes it again
    }
    if (then?.rule === now?.rule && then?.implementation === now?.implementation) return [];
    const stage = stageDef(play.stage, play.deliverable);
    return [{ ref: refString(play), at: stage.gate ? `Gate ${stage.gate}` : stage.title, next: (play.stage === "gate_b" && gateBStandardsProblem(f, play, play)?.command) || changeCommand(f, play, "plan it for the approved customer profile").replace(/^To change it: /, "") }];
  });
}

export const icpPart: ClientPart = { id: "icp", collect, section, accept, readBack, standards: [ICP_STANDARD], expects: true };

// Gate A.

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // missing, or reported by its own check
  }
}

/**
 * Gate A's one line about the approved profile, whenever the client has one (icp-aim.ts): starts inside its limits,
 * departs, may depart, or not fully checked and why, always with what wasn't compared. A plan that maps the standard as
 * n/a departs for the reason it gives. It compares the play with the copy it was planned from, so it says so when that is
 * missing or no longer the profile in force.
 */
export function profileLine(f: Factory, play: PlayState): { text: string; warn: boolean } | null {
  const again = `approve the profile again (gw client icp ${play.client}), then have this play replanned`;
  const dir = playDir(f, play);
  const copy = join(".greenware", "context", "client", APPROVED_FILE);
  const planFile = join(dir, play.deliverable === "workflow" ? "plan.md" : "spec.md");
  const where = `clients/${play.client}/standards.md`;
  /** What the profile says in words, with what it rules out first. */
  const beyond = (x: ForStage) => ((all: string[], no: (w: string) => boolean) => [...all.filter(no), ...all.filter((w) => !no(w))])([...new Set([...x.rule.also, ...exclusionsIn(x.how)])], (w) => saysNo(w, x.settled));
  const uncompared = (why: string, by: ForStage | null) => ({ text: withRest(`Not fully checked against the approved profile: ${why}.`, by && beyond(by), findsMore(dir, planFile, play.deliverable), where), warn: false });
  let now: ApprovedProfile | null;
  try {
    now = approvedProfile(f, play.client);
  } catch (e) {
    if (!(e instanceof ClientFileError)) throw e;
    return uncompared(`clients/${play.client}/${e.file} can't be read: line ${e.line} ${e.problem}`.replace(/\.$/, ""), null);
  }
  const read = existsSync(join(dir, copy)) ? ForStage.safeParse(readJsonFile(join(dir, copy))) : null;
  if (read && !read.success) return uncompared(`this play's copy of it can't be read (${join(refString(play), copy)}), so ${now ? "have this play replanned" : again}`, now);
  const not = now ? null : notKnown(f, play.client);
  if (not) return { text: `The customer profile is not known yet (${not.by}, ${day(not.at)}), so nothing here checks which companies this play targets. Read whom it targets yourself. What the client rules out: ${where}.`, warn: false };
  if (!now) return null;
  const a = inForce(read?.data ?? null, standardsIn(dir));
  if (a?.sentence !== now.sentence || a.how !== now.how || canonical(a.cut.filter) !== canonical(now.cut.filter)) return uncompared("this play was planned before the profile was last approved, so have it replanned", now);
  const limits = limitWords(a.rule, a.labels);
  const mapping = existsSync(planFile) ? standardMapping(readFileSync(planFile, "utf8"), ICP_STANDARD) : undefined;
  const answer = loadRequirements(dir)?.requirements.find((x) => x.key === ICP_STANDARD)?.answer ?? "";
  const standing = standingOf(dir, planFile, play.deliverable, answer, a.rule, beyond(a), a.fields);
  // The plan says itself that it leaves the profile, and why: there is nothing to compare.
  return standingLine(mapping?.notApplicable ? { ...standing, words: beyond(a), departs: [mapping.reason.trim().replace(/\.$/, "") || "its plan gives no reason"], may: [], open: { look: [], parts: [], why: [] }, readOn: null } : standing, limits, where);
}
