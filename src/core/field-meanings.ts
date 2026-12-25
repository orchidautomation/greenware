import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clayxReads } from "../clay/clayx.ts";
import { type ClientPart, factsHash, type SheetFact, type SheetSection } from "./client-facts.ts";
import { clayText, plainId, showable } from "./client-text.ts";
import { clientDir, type Factory, FactoryError } from "./factory.ts";
import { COMMON_CONCEPTS, decideField, describeEntry, type FieldEntity, type FieldMap, isMapped, loadFieldMap, parseFieldMap, resolveFieldProposal } from "./fields.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { listed as listing } from "./printable.ts";
import { type ClientConfig, ClayFieldValues } from "./schemas.ts";
import { confirmSaved, parseClientJson, withClientLock } from "./standards.ts";

/**
 * What a client's important fields mean (ORCHID-763), the client sheet's `fields` part. Two homes, one per kind of fact:
 * `fields.yaml` (src/core/fields.ts) says which of the client's own fields holds a concept, and `field-meanings.json`
 * here says which stored values mean something a play cuts by, such as which stage counts as closed-won.
 *
 * Reading is free: the field's stored values with their counts, checked against the CRM's own won and closed flags.
 * What was read waits in the factory's gitignored `.greenware/client-readings/`, which no stage sees, until a person
 * approves the sheet.
 */

export const MEANINGS_FILE = "field-meanings.json";
/** The entities whose fields are read. Its own list, not fields.ts's: the schemas below need it while the modules still load. */
const ENTITIES = ["companies", "people", "deals"] as const satisfies readonly FieldEntity[];
/** Stored values asked for per field, and how many of them are checked against the CRM's flags (one free count each way). */
const VALUES_READ = 50;
const VALUES_CHECKED = 12;

const SeenValue = z.object({
  value: z.string(),
  count: z.number().int().nonnegative(),
  /** How the CRM's own flag reads on the deals that hold this value. Absent: not checked. */
  won: z.enum(["all", "none", "mixed"]).optional(),
  closed: z.enum(["all", "none", "mixed"]).optional(),
});
type SeenValue = z.infer<typeof SeenValue>;

const FieldRef = z.object({ id: z.string().min(1), name: z.string().min(1) });
type FieldRef = z.infer<typeof FieldRef>;

const Meaning = z.object({
  entityType: z.enum(ENTITIES),
  field: FieldRef,
  /** The stored values that carry the meaning. Empty: a person said the client has no such value. */
  values: z.array(z.string()),
  /** Every value the field held when it was read, with its number of records. */
  seen: z.array(SeenValue),
  /** The field holds more values than were read. */
  truncated: z.boolean(),
  /** Records with nothing in the field. */
  blank: z.number().int().nonnegative(),
  /** Records whose value can't be shown or saved (an address, a code mark, a line break, over 80 characters). */
  leftOut: z.number().int().nonnegative().optional(),
  /** The CRM's own yes/no field for the same thing (`is_won`), when there is one. */
  flag: FieldRef.optional(),
  asOf: z.string(),
});
export type Meaning = z.infer<typeof Meaning>;
const Meanings = z.record(z.string(), Meaning);
export type Meanings = z.infer<typeof Meanings>;

/** Every approved version, oldest first: a play keeps the one in force when it started. */
const MeaningsFile = z.object({ versions: z.array(z.object({ at: z.string(), by: z.string(), meanings: Meanings })).min(1) });

/** What a play's context holds: the one version it goes by. */
export const MeaningsSnapshot = z.object({ approvedAt: z.string(), meanings: Meanings });

const Reading = z.object({
  collectedAt: z.string(),
  meanings: z.record(z.string(), Meaning.extend({ problem: z.string().optional(), ask: z.object({ question: z.string(), options: z.array(z.string()), recommended: z.string() }).optional() })),
  /** How many records a yes/no field is on for, by concept. */
  on: z.record(z.string(), z.object({ on: z.number().int().nonnegative(), of: z.number().int().nonnegative(), wonButOff: z.number().int().nonnegative().optional() })).default({}),
  /** Fields the workspace has, so an approved meaning whose field is gone is noticed. Null for an entity that couldn't be read. */
  fields: z.record(z.string(), z.array(z.string()).nullable()).default({}),
});
type Reading = z.infer<typeof Reading>;

interface MeaningKind {
  key: string;
  /** Starts the sheet's line: "Closed-won means …". */
  label: string;
  /** How a question names it, for the check that nobody is asked twice. */
  asked: RegExp;
  /** A plan's cut must use the whole meaning. False where cutting by one value of it is ordinary (deals at one open stage). */
  held: boolean;
}

export const MEANING_KINDS: readonly MeaningKind[] = [
  { key: "closed_won", label: "Closed-won", asked: /\bclosed?[\s-]*won\b|\bwon deals?\b/i, held: true },
  { key: "closed_lost", label: "Closed-lost", asked: /\bclosed?[\s-]*lost\b|\blost deals?\b/i, held: true },
  { key: "open_deal", label: "An open deal", asked: /\bopen (?:deals?|opportunit(?:y|ies))\b/i, held: false },
  { key: "new_business", label: "New business", asked: /\bnew[\s-]*business\b/i, held: true },
  { key: "customer_value", label: "A current customer", asked: /\bcurrent customers?\b/i, held: true },
  { key: "do_not_contact_value", label: "Do not contact", asked: /\bdo[\s-]*not[\s-]*contact\b/i, held: true },
];
const kindOf = (key: string): MeaningKind => MEANING_KINDS.find((k) => k.key === key) ?? { key, label: key, asked: /(?!)/, held: false };

const path = (f: Factory, clientId: string, file: string) => join(clientDir(f, clientId), file);

function loadFile(f: Factory, clientId: string): z.infer<typeof MeaningsFile> | null {
  const p = path(f, clientId, MEANINGS_FILE);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), MeaningsFile, clientId, MEANINGS_FILE) : null;
}

const readingPath = (f: Factory, clientId: string) => join(f.root, ".greenware", "client-readings", clientId, MEANINGS_FILE);

/** What was last read. Scratch: one that can't be parsed counts as none, and the next reading replaces it. */
function loadReading(f: Factory, clientId: string): Reading | null {
  try {
    return Reading.parse(JSON.parse(readFileSync(readingPath(f, clientId), "utf8")));
  } catch {
    return null;
  }
}

export function loadMeanings(f: Factory, clientId: string): Meanings | null {
  return loadFile(f, clientId)?.versions.at(-1)?.meanings ?? null;
}

/** The meanings in force at `at` (a play's start), as its stages read them. Null when none were approved by then. */
export function meaningsSnapshot(f: Factory, clientId: string, at: string): z.infer<typeof MeaningsSnapshot> | null {
  const version = loadFile(f, clientId)?.versions.filter((v) => v.at <= at).at(-1);
  return version ? { approvedAt: version.at, meanings: version.meanings } : null;
}

// ------------------------------------------------------------------ reading

const terms = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const WON = /\bwon\b/;
const LOST = /\b(?:lost|disqualified|unqualified)\b/;
const NEW_BUSINESS = /\bnew (?:business|logo|customer|biz|client)\b|^new$/;
const CUSTOMER = /\b(?:customer|client|active|current)\b/;
const NOT_CUSTOMER = /\b(?:former|past|previous|churned|churn|ex|non|not|no|prospect|inactive|lost|never)\b/;
const BLOCKED = /^(?:yes|true|1|y|dnc|do not contact|do not email|opted out|opt out|unsubscribed)$/;

interface WorkspaceField extends FieldRef {
  dataType: string;
}
const FieldList = z.object({ data: z.array(z.object({ id: z.string(), name: z.string(), dataType: z.string().default("unknown") })) });
const isFlag = (x: WorkspaceField) => /^(?:boolean|checkbox)$/.test(x.dataType);
const named = (x: WorkspaceField, re: RegExp) => [x.id, x.name].some((s) => re.test(terms(s)));

/** The field a concept is mapped to, approved or proposed. */
function conceptFields(f: Factory, clientId: string): FieldMap {
  const proposed = path(f, clientId, "fields.proposed.yaml");
  const waiting = existsSync(proposed) ? parseFieldMap(readFileSync(proposed, "utf8")).map : {};
  return { ...waiting, ...loadFieldMap(f, clientId) };
}

const quoted = (values: readonly string[]) => listing(values.map((v) => `"${v}"`), "or");
const sameValues = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/** Read what the client's fields hold. Returns what couldn't be read, in plain words. */
export async function collectFieldMeanings(f: Factory, client: ClientConfig): Promise<string[]> {
  const o = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const problems: string[] = [];
  const own = client.domain ? [client.domain] : [];

  const lists = await clayxReads(ENTITIES.map((t) => ["audiences", "fields", "list", "--entity-type", t, "--include-system"]), o);
  const fields = Object.fromEntries(
    ENTITIES.map((t, i) => {
      const parsed = FieldList.safeParse(lists[i]!.json);
      const ok = lists[i]!.exitCode === 0 && parsed.success;
      if (!ok) problems.push(`the ${t} fields`);
      return [t, ok ? parsed.data.data.filter((x) => plainId(x.id) && !x.name.startsWith("[GREENWARE] ")).map((x) => ({ ...x, name: clayText(x.name, own) || x.id, dataType: clayText(x.dataType) })) : null];
    }),
  ) as Record<FieldEntity, WorkspaceField[] | null>;
  if (ENTITIES.every((t) => !fields[t])) throw new FactoryError(`Clay didn't list ${client.id}'s fields`);

  const count = async (queries: string[]): Promise<Array<number | null>> => {
    const reads = await clayxReads(queries.map((q) => ["audiences", "records", "search-count", "--query", q]), o);
    return reads.map((r) => {
      const n = (r.json as { count?: unknown } | undefined)?.count;
      return r.exitCode === 0 && typeof n === "number" ? n : null;
    });
  };
  interface Values {
    entityType: FieldEntity;
    field: WorkspaceField;
    seen: SeenValue[];
    blank: number;
    leftOut: number;
    truncated: boolean;
  }
  const values = async (wanted: Array<{ entityType: FieldEntity; field: WorkspaceField }>): Promise<Values[]> => {
    const reads = await clayxReads(wanted.map((w) => ["audiences", "fields", "list-values", w.field.id, "--entity-type", w.entityType, "--limit", String(VALUES_READ)]), o);
    return wanted.flatMap((w, i) => {
      const parsed = ClayFieldValues.safeParse(reads[i]!.json);
      if (reads[i]!.exitCode !== 0 || !parsed.success) {
        problems.push(`the values of the ${w.entityType} field "${w.field.name}"`);
        return [];
      }
      // What somebody typed into the CRM is data. A value that can't go on the page as it is counts as left out, never as nothing.
      const held = parsed.data.data.flatMap((v) => (v.value === null ? [] : [{ value: String(v.value), count: v.count }]));
      const seen = held.filter((v) => showable(v.value, own));
      const leftOut = held.filter((v) => !showable(v.value, own)).reduce((sum, v) => sum + v.count, 0);
      return [{ ...w, seen, leftOut, blank: parsed.data.data.find((v) => v.value === null)?.count ?? 0, truncated: parsed.data.truncated }];
    });
  };

  const deals = fields.deals ?? [];
  const plain = (re: RegExp) => deals.filter((x) => /^(?:text|select|single_select|unknown)$/.test(x.dataType) && named(x, re));
  const best = (list: Values[], re: RegExp) => list.find((x) => x.seen.some((v) => re.test(terms(v.value)))) ?? list.find((x) => x.seen.length) ?? list[0];
  const stages = await values(plain(/\bstage\b/).slice(0, 4).map((field) => ({ entityType: "deals" as const, field })));
  const types = await values(plain(/\b(?:record|deal|opportunity) type\b|^type$/).slice(0, 4).map((field) => ({ entityType: "deals" as const, field })));
  const stage = best(stages, WON);
  const type = best(types, NEW_BUSINESS);
  if (fields.deals && !stage && !problems.some((p) => p.includes("deals field"))) problems.push("which deals are won: the workspace has no deal stage field");

  const collectedAt = nowIso();
  const meanings: Reading["meanings"] = {};
  const meaning = (v: Values, picked: string[], flag?: FieldRef): Meaning => ({
    entityType: v.entityType,
    field: { id: v.field.id, name: v.field.name },
    values: picked,
    seen: v.seen,
    truncated: v.truncated,
    blank: v.blank,
    ...(v.leftOut ? { leftOut: v.leftOut } : {}),
    ...(flag ? { flag: { id: flag.id, name: flag.name } } : {}),
    asOf: collectedAt,
  });
  const unread = (v: Values, what: string) => `no value of "${v.field.name}" reads as ${what}: it holds ${listed(v)}`;

  if (stage?.seen.length) {
    const wonFlag = deals.find((x) => isFlag(x) && named(x, /^(?:is )?won$/));
    const closedFlag = deals.find((x) => isFlag(x) && named(x, /^(?:is )?closed$/));
    const checked = stage.seen.slice(0, VALUES_CHECKED);
    for (const [flag, as] of [[wonFlag, "won"], [closedFlag, "closed"]] as const) {
      if (!flag) continue;
      const counts = await count(checked.flatMap((v) => [true, false].map((on) => `count from opportunities where ${stage.field.id} = ${JSON.stringify(v.value)} and ${flag.id} = ${on}`)));
      checked.forEach((v, i) => {
        const [yes, no] = [counts[2 * i], counts[2 * i + 1]];
        if (yes == null || no == null || yes + no === 0) return;
        v[as] = no === 0 ? "all" : yes === 0 ? "none" : "mixed";
      });
    }
    const says = (v: SeenValue): "won" | "lost" | "open" => {
      const name = terms(v.value);
      if (v.won === "all") return "won";
      if (v.won === undefined && WON.test(name)) return "won";
      if (LOST.test(name) || v.closed === "all") return "lost";
      return WON.test(name) ? "won" : "open";
    };
    const of = (is: "won" | "lost" | "open") => stage.seen.filter((v) => says(v) === is).map((v) => v.value);
    const won = of("won");
    // The value's name and the CRM's own flag disagree: the one thing here only a person can settle.
    const byName = stage.seen.filter((v) => WON.test(terms(v.value))).map((v) => v.value);
    const byFlag = stage.seen.filter((v) => v.won === "all").map((v) => v.value);
    const clash = byFlag.length > 0 && byName.length > 0 && stage.seen.some((v) => WON.test(terms(v.value)) && (v.won === "none" || v.won === "mixed"));
    if (won.length) {
      meanings.closed_won = {
        ...meaning(stage, clash ? byFlag : won, wonFlag),
        ...(clash && !sameValues(byFlag, byName)
          ? { ask: { question: `Which deals count as closed-won? By name it is ${quoted(byName)}, but "${wonFlag!.name}" is on for ${quoted(byFlag)}.`, options: [byFlag.join(", "), byName.join(", ")], recommended: byFlag.join(", ") } }
          : {}),
      };
    } else meanings.closed_won = { ...meaning(stage, [], wonFlag), problem: unread(stage, "closed-won") };
    if (of("lost").length) meanings.closed_lost = meaning(stage, of("lost"));
    if (of("open").length && won.length) meanings.open_deal = meaning(stage, of("open"));
  }
  if (type && type.seen.length > 1) {
    const picked = type.seen.filter((v) => NEW_BUSINESS.test(terms(v.value))).map((v) => v.value);
    meanings.new_business = { ...meaning(type, picked), ...(picked.length ? {} : { problem: unread(type, "new business") }) };
  }

  // Customers and do-not-contact: by the field the client's map gives the concept, whether approved or still proposed.
  const on: Reading["on"] = {};
  for (const [concept, key, match] of [
    ["customer", "customer_value", (s: string) => CUSTOMER.test(s) && !NOT_CUSTOMER.test(s)],
    ["do_not_contact", "do_not_contact_value", (s: string) => BLOCKED.test(s)],
  ] as const) {
    const entry = conceptFields(f, client.id)[concept];
    if (!isMapped(entry) || entry.entityType === "deals") continue;
    const field = fields[entry.entityType]?.find((x) => x.id === entry.id);
    if (!field) continue;
    if (isFlag(field)) {
      // A customer flag is worth what it agrees with: companies with a won deal that it leaves off are named.
      const won = concept === "customer" && entry.entityType === "companies" ? meanings.closed_won : undefined;
      const [yes, all, wonAll, wonOn] = await count([
        `count from ${entry.entityType} where ${field.id} = true`,
        `count from ${entry.entityType}`,
        ...(won?.values.length ? ["", ` and ${field.id} = true`].map((and) => `count from companies where opportunities.exists(${won.field.id} in (${won.values.map((v) => JSON.stringify(v)).join(", ")}))${and}`) : []),
      ]);
      if (yes != null && all != null) on[concept] = { on: yes, of: all, ...(wonAll != null && wonOn != null ? { wonButOff: Math.max(0, wonAll - wonOn) } : {}) };
    } else if (/^(?:text|select|single_select|unknown)$/.test(field.dataType)) {
      const [v] = await values([{ entityType: entry.entityType, field }]);
      if (!v?.seen.length) continue;
      const picked = v.seen.filter((x) => match(terms(x.value))).map((x) => x.value);
      meanings[key] = { ...meaning(v, picked), ...(picked.length ? {} : { problem: unread(v, kindOf(key).label.toLowerCase()) }) };
    }
  }

  writeJson(readingPath(f, client.id), Reading.parse({ collectedAt, meanings, on, fields: Object.fromEntries(ENTITIES.map((t) => [t, fields[t]?.map((x) => x.id) ?? null])) }));
  return problems;
}

// ------------------------------------------------------------------ the sheet

const ONE: Record<FieldEntity, string> = { companies: "company", people: "person", deals: "deal" };
const n = (x: number) => x.toLocaleString("en-US");

function listed(v: { seen: readonly SeenValue[]; truncated: boolean }, max = 6): string {
  const shown = v.seen.slice(0, max).map((x) => `"${x.value}" (${n(x.count)})`).join(", ");
  const more = v.seen.length - max;
  return more > 0 || v.truncated ? `${shown}, and ${more > 0 ? `${more}${v.truncated ? " or more" : ""}` : "more"} others` : shown;
}

/** Whether the CRM's own flag picks exactly the records the meaning does. Null when there is no flag or it wasn't checked for every value. */
export function flagAgrees(m: Meaning): boolean | null {
  if (!m.flag) return null;
  if (m.truncated || m.blank || m.leftOut || m.seen.some((v) => v.count > 0 && v.won === undefined)) return null;
  return m.seen.every((v) => v.count === 0 || v.won === (m.values.includes(v.value) ? "all" : "none"));
}

/** Whether the CRM's own won and closed marks say the same for every record, so there is nothing for a person to judge. */
function isPlain(key: string, m: Meaning): boolean {
  if (key === "closed_won") return flagAgrees(m) === true;
  if (!["closed_lost", "open_deal"].includes(key) || !m.values.length || m.truncated || m.blank || m.leftOut) return false;
  if (key === "open_deal") return m.seen.every((v) => v.count === 0 || v.closed === (m.values.includes(v.value) ? "none" : "all"));
  return m.seen.every((v) => v.count === 0 || (m.values.includes(v.value) ? v.won === "none" && v.closed === "all" : v.won === "all" || v.closed === "none"));
}

export function meaningSays(key: string, m: Meaning): string {
  const { label } = kindOf(key);
  const field = `${ONE[m.entityType]} field "${m.field.name}"`;
  return m.values.length ? `${label} means the ${field} is ${quoted(m.values)}.` : `${label}: the client records no such value.`;
}

/** `others`: also list the field's other values. Once per field is enough for a page. */
function meaningEvidence(m: Meaning, others = true): string {
  const total = m.seen.reduce((sum, v) => sum + v.count, 0) + m.blank + (m.leftOut ?? 0);
  const hit = m.seen.filter((v) => m.values.includes(v.value)).reduce((sum, v) => sum + v.count, 0);
  const rest = { ...m, seen: m.seen.filter((v) => !m.values.includes(v.value)) };
  const agrees = flagAgrees(m);
  return [
    `${n(hit)} of ${m.truncated ? "at least " : ""}${n(total)} ${m.entityType}`,
    others && rest.seen.length ? `the others hold ${listed(rest)}` : "",
    m.blank ? `${n(m.blank)} are blank` : "",
    m.leftOut ? `${n(m.leftOut)} hold text that isn't shown or used (an address, odd characters or over 80 long)` : "",
    agrees === true ? `"${m.flag!.name}" is on for the same deals` : agrees === false ? `"${m.flag!.name}" is on for different deals` : "",
  ].filter(Boolean).join("; ");
}

const fieldGone = (m: Meaning, now: Reading | null): boolean => {
  const have = now?.fields[m.entityType];
  return !!have && !have.includes(m.field.id);
};

/** The approved meaning beside a newer reading: the same, or the one thing that changed and needs a person. */
function refreshed(key: string, was: Meaning, now: Reading, others: boolean): Pick<SheetFact, "says" | "evidence" | "state" | "asOf" | "ask"> {
  const says = meaningSays(key, was);
  if (fieldGone(was, now)) {
    const guess = now.meanings[key];
    if (guess && !guess.problem) return { says: meaningSays(key, guess), evidence: `"${was.field.name}", which it was read from, is gone; ${meaningEvidence(guess)}`, state: "proposed", asOf: guess.asOf };
    return { says: `${kindOf(key).label} was read from "${was.field.name}", which Clay no longer has.`, evidence: `approved as ${quoted(was.values)}`, state: "gap", asOf: now.collectedAt };
  }
  const read = Object.values(now.meanings).find((m) => m.entityType === was.entityType && m.field.id === was.field.id);
  if (!read) return { says, evidence: meaningEvidence(was, others), state: "confirmed", asOf: was.asOf };
  const current: Meaning = { ...was, seen: read.seen, truncated: read.truncated, blank: read.blank, leftOut: read.leftOut, asOf: read.asOf };
  const known = new Set(was.seen.map((v) => v.value));
  const guess = now.meanings[key];
  const added = guess && guess.field.id === was.field.id && was.values.length ? guess.values.filter((v) => !known.has(v) && !was.values.includes(v)) : [];
  if (!added.length) return { says, evidence: meaningEvidence(current, others), state: "confirmed", asOf: read.asOf };
  const both = [...was.values, ...added];
  return {
    says: meaningSays(key, { ...was, values: both }),
    evidence: `new since it was approved: ${listed({ seen: read.seen.filter((v) => added.includes(v.value)), truncated: false })}`,
    state: "proposed",
    asOf: read.asOf,
    ask: { question: `"${was.field.name}" has a new value, ${quoted(added)}. Does it count as ${kindOf(key).label.toLowerCase()} too?`, options: [both.join(", "), was.values.join(", ")], recommended: both.join(", ") },
  };
}

function conceptFacts(f: Factory, clientId: string, reading: Reading | null): SheetFact[] {
  const approved = loadFieldMap(f, clientId);
  const all = conceptFields(f, clientId);
  return COMMON_CONCEPTS.map((c) => c.key)
    .concat(Object.keys(all).filter((k) => !COMMON_CONCEPTS.some((c) => c.key === k)).sort())
    .flatMap((key): SheetFact[] => {
      const e = all[key];
      if (!e) return [];
      const label = key.replaceAll("_", " ");
      const seen = reading?.on[key];
      const gone = isMapped(e) && reading?.fields[e.entityType] && !reading.fields[e.entityType]!.includes(e.id);
      if (gone) return [{ key, says: `The ${label} field was "${e.name}", which Clay no longer has.`, evidence: describeEntry(e), state: "gap" as const, asOf: reading!.collectedAt }];
      return [
        {
          key,
          says: isMapped(e) ? `The ${label} field is the ${ONE[e.entityType]} field "${e.name}"${e.writable ? ", and plays may write it" : ""}.` : `The client has no ${label} field.`,
          evidence: [isMapped(e) ? `${e.id}, ${e.dataType}` : e.none, seen ? `on for ${n(seen.on)} of ${n(seen.of)} ${isMapped(e) ? e.entityType : "records"}` : "", seen?.wonButOff ? `off for ${n(seen.wonButOff)} with a closed-won deal` : ""].filter(Boolean).join("; "),
          state: approved[key] ? ("confirmed" as const) : ("proposed" as const),
          asOf: (seen ? reading?.collectedAt : e.at) ?? e.at ?? reading?.collectedAt ?? "",
        },
      ];
    });
}

function fieldsSection(f: Factory, clientId: string): SheetSection | null {
  const reading = loadReading(f, clientId);
  const approved = loadMeanings(f, clientId) ?? {};
  if (!reading && !Object.keys(approved).length) return null;
  const told = new Set<string>();
  const first = (m: Meaning) => !told.has(`${m.entityType}:${m.field.id}`) && !!told.add(`${m.entityType}:${m.field.id}`);
  const facts: SheetFact[] = MEANING_KINDS.flatMap(({ key, label }) => {
    const was = approved[key];
    const now = reading?.meanings[key];
    if (was) return [{ key, ...(reading ? refreshed(key, was, reading, first(was)) : { says: meaningSays(key, was), evidence: meaningEvidence(was, first(was)), state: "confirmed" as const, asOf: was.asOf }) }];
    if (!now) return [];
    if (now.problem) return [{ key, says: `${label}: not known yet.`, evidence: now.problem, state: "gap" as const, asOf: now.asOf }];
    return [{ key, says: meaningSays(key, now), evidence: meaningEvidence(now, first(now)), state: "proposed" as const, asOf: now.asOf, ...(now.ask ? { ask: now.ask } : isPlain(key, now) ? { settled: true } : {}) }];
  });
  facts.push(...conceptFacts(f, clientId, reading));
  return facts.length ? { id: "fields", title: "What the client's fields mean", facts, hash: factsHash(facts) } : null;
}

// ------------------------------------------------------------------ a person's yes

const plainValue = (s: string) => s.trim().replace(/^["'“”‘’]+|["'“”‘’.]+$/g, "").trim();

/** A correction as the values it names: `Closed Won, Contract Signed`, `Stage: Closed Won`, or `none`. */
function correctedMeaning(key: string, m: Meaning, typed: string): Meaning {
  const text = plainValue(typed);
  if (/^none$/i.test(text)) return { ...m, values: [] };
  // Longest first, so a value that holds a comma, an "or" or a shorter value is still read as itself.
  const values = new Set<string>();
  let rest = text.toLowerCase().startsWith(`${m.field.name.toLowerCase()}:`) ? text.slice(m.field.name.length + 1) : text;
  for (const { value } of [...m.seen].sort((a, b) => b.value.length - a.value.length)) {
    const left = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu"), "\u0000");
    if (left !== rest) values.add(value);
    rest = left;
  }
  const unknown = rest.split(/\u0000|[,;]|\b(?:or|and)\b/i).map(plainValue).filter(Boolean);
  if (m.truncated) for (const v of unknown.splice(0)) values.add(v);
  if (!values.size || unknown.length) {
    throw new FactoryError(`fields.${key}: ${unknown.length ? `"${m.field.name}" holds no value ${quoted(unknown)}` : "name at least one value"}. It holds ${listed(m, 20)}. Give the values that count, separated by commas, or none.`);
  }
  return { ...m, values: [...m.seen.map((v) => v.value).filter((v) => values.has(v)), ...[...values].filter((v) => !m.seen.some((x) => x.value === v))] };
}

/** What two versions must share for the second not to be a new one. When it was read, and how many records, is no change. */
const meant = (m: Meanings) => Object.entries(m).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.entityType, v.field.id, [...v.values].sort(), v.seen.map((x) => x.value).sort()]);

function acceptFields(f: Factory, clientId: string, corrections: Record<string, string>, by: string): void {
  const shown = fieldsSection(f, clientId);
  for (const key of Object.keys(corrections)) if (!shown?.facts.some((x) => x.key === key)) throw new FactoryError(`the sheet has no fact fields.${key}`);
  withClientLock(f, clientId, () => {
    const reading = loadReading(f, clientId);
    const file = loadFile(f, clientId);
    const approved = file?.versions.at(-1)?.meanings ?? {};
    const next: Meanings = {};
    for (const { key } of MEANING_KINDS) {
      const now = reading?.meanings[key];
      // A meaning whose field is gone is replaced by what was read now, or dropped.
      const was = approved[key] && !fieldGone(approved[key], reading) ? approved[key] : undefined;
      const fact = shown?.facts.find((x) => x.key === key);
      if (!fact || (!was && !now)) continue;
      const read = now ? Meaning.parse({ ...now, problem: undefined, ask: undefined }) : null;
      const base = was ? { ...was, ...(read && read.field.id === was.field.id ? { seen: read.seen, truncated: read.truncated, blank: read.blank, leftOut: read.leftOut, asOf: read.asOf, ...(read.flag ? { flag: read.flag } : {}) } : {}) } : read!;
      const said = corrections[key] ?? fact.ask?.recommended;
      if (said !== undefined) next[key] = correctedMeaning(key, base, said);
      else if (fact.state !== "gap") next[key] = base;
    }
    for (const [key, typed] of Object.entries(corrections)) {
      if (MEANING_KINDS.some((k) => k.key === key)) continue;
      const was = conceptFields(f, clientId)[key];
      const value = plainValue(typed);
      decideField(f, clientId, { concept: key, value, by, writable: isMapped(was) && was.writable && [was.name.toLowerCase(), was.id.toLowerCase()].includes(value.toLowerCase()) });
    }
    if (existsSync(path(f, clientId, "fields.proposed.yaml"))) resolveFieldProposal(f, clientId, "accept");
    if (Object.keys(next).length && !Bun.deepEquals(meant(next), meant(approved))) {
      const wrote = { versions: [...(file?.versions ?? []), { at: nowIso(), by, meanings: next }] };
      writeJson(path(f, clientId, MEANINGS_FILE), wrote);
      confirmSaved(clientId, MEANINGS_FILE, "the approved meanings", wrote, loadFile(f, clientId));
    }
  });
}

export const fieldsPart: ClientPart = { id: "fields", collect: collectFieldMeanings, section: fieldsSection, accept: acceptFields };
