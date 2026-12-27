import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clayxReads, loginRejected } from "../clay/clayx.ts";
import { type Against, type ClientPart, factsHash, MADE_FROM, madeFrom, readFrom, readHere, type SheetFact, type SheetSection, type Unread } from "./client-facts.ts";
import { clayText, plainId, showable } from "./client-text.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { COMMON_CONCEPTS, decideField, describeEntry, type FieldEntity, type FieldMap, isMapped, loadFieldMap, parseFieldMap, resolveFieldProposal } from "./fields.ts";
import { nowIso, readFile, writeJson } from "./fsutil.ts";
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
/** Stored values asked for per field. Every stage among them is checked against the CRM's flags (one free count each way). */
const VALUES_READ = 200;

const SeenValue = z.object({
  value: z.string(),
  count: z.number().int().nonnegative(),
  /** How the CRM's own flag reads on the deals that hold this value: "all" and "none" only when every one says so. Absent: not checked. */
  won: z.enum(["all", "none", "mixed"]).optional(),
  closed: z.enum(["all", "none", "mixed"]).optional(),
  /** On how many of them the won flag is on, and how many are not: off or not filled in, which Clay's search can't tell apart. */
  wonYes: z.number().int().nonnegative().optional(),
  wonNo: z.number().int().nonnegative().optional(),
  /** The same for the closed flag. */
  closedYes: z.number().int().nonnegative().optional(),
  closedNo: z.number().int().nonnegative().optional(),
});
export type SeenValue = z.infer<typeof SeenValue>;

const FieldRef = z.object({ id: z.string().min(1), name: z.string().min(1) });
export type FieldRef = z.infer<typeof FieldRef>;
const DealField = FieldRef.extend({ dataType: z.string().optional() });
export type DealField = z.infer<typeof DealField>;

const Meaning = z.object({
  entityType: z.enum(ENTITIES),
  field: FieldRef,
  /** A yes/no field: `values` is "true" or "false", whichever of the two a person said carries the meaning. */
  yesNo: z.boolean().optional(),
  /** The stored values that carry the meaning. Empty: a person said the client has no such value. */
  values: z.array(z.string()),
  /** Every value the field held when it was read, with its number of records. */
  seen: z.array(SeenValue),
  /** The field holds more values than were read. */
  truncated: z.boolean(),
  /** Records with nothing in the field. Always 0 on a yes/no field, whose "false" in `seen` is no and not filled in together. */
  blank: z.number().int().nonnegative(),
  /** Records whose value can't be shown or saved (an address, a code mark, a line break, over 80 characters). */
  leftOut: z.number().int().nonnegative().optional(),
  /** The CRM's own yes/no field for the same thing (`is_won`), when there is one. */
  flag: FieldRef.optional(),
  /** For a deal's stage: the CRM's own won and closed flags, which every count in `seen` was checked against. */
  marks: z.object({ won: FieldRef.optional(), closed: FieldRef.optional() }).optional(),
  /** For a yes/no customer field: the companies with a closed-won deal, on how many of them it is yes and no, and the stages (`by`) that were counted as won. */
  won: z.object({ of: z.number().int().nonnegative(), yes: z.number().int().nonnegative(), no: z.number().int().nonnegative(), by: z.object({ field: z.string(), values: z.array(z.string()) }).optional() }).optional(),
  asOf: z.string(),
  /** The Clay workspace its counts are of. Absent on one approved before gw noted it. */
  workspace: z.string().optional(),
});
export type Meaning = z.infer<typeof Meaning>;
const Meanings = z.record(z.string(), Meaning);
export type Meanings = z.infer<typeof Meanings>;

/** Every approved version, oldest first: a play keeps the one in force when it started. */
const MeaningsFile = z.object({ versions: z.array(z.object({ at: z.string(), by: z.string(), meanings: Meanings })).min(1) });

/** What a play's context holds: the one version it goes by, each meaning with what gw counted since (`counted`) when it read Clay again. */
const Counted = Meaning.pick({ seen: true, truncated: true, blank: true, leftOut: true, asOf: true });
type Counted = z.infer<typeof Counted>;
/** A field the client's map names for a meaning, where nobody has approved which of its values carry it. `yesNo`: whether yes or no does. */
const Mapped = z.object({ entityType: z.enum(ENTITIES), field: FieldRef, yesNo: z.boolean() });
export type Mapped = z.infer<typeof Mapped>;
export const MeaningsSnapshot = z.object({
  /** Absent: only the field map is approved. */
  approvedAt: z.string().optional(),
  /** By meaning: the field `fields.yaml` names for it, where no values are approved in `meanings`. */
  mapped: z.record(z.string(), Mapped).optional(),
  meanings: z.record(z.string(), Meaning.extend({ counted: Counted.optional() })),
  /** The name and type of every deal field, so a line can name `audf_t1` and a plain date can be told from the rest. Absent: nobody read them here. */
  dealFields: z.array(DealField).optional(),
});

/** A question with the stored values each option stands for, so picking one is never read back from its words. */
const Choice = z.object({
  question: z.string(),
  options: z.array(z.string()),
  /** Absent: a person has to pick. */
  recommended: z.string().optional(),
  values: z.array(z.array(z.string())),
  /** Per option, the meaning that gets the values instead of the one the question is about: "count it as won". */
  gives: z.array(z.string().nullable()).optional(),
});
type Choice = z.infer<typeof Choice>;

const Reading = z.object({
  collectedAt: z.string(),
  /** The Clay workspace it was read from. */
  workspace: z.string().optional(),
  meanings: z.record(z.string(), Meaning.extend({ problem: z.string().optional(), ask: Choice.optional() })),
  /** How many records a yes/no field is on for, by concept. */
  on: z.record(z.string(), z.object({ on: z.number().int().nonnegative(), off: z.number().int().nonnegative().optional(), field: z.string().optional(), of: z.number().int().nonnegative() })).default({}),
  /** Fields the workspace has, so an approved meaning whose field is gone is noticed. Null for an entity that couldn't be read. */
  fields: z.record(z.string(), z.array(z.string()).nullable()).default({}),
  dealFields: z.array(DealField).optional(),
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
  { key: "closed_unclear", label: "Neither won nor lost", asked: /(?!)/, held: false },
  { key: "open_deal", label: "An open deal", asked: /\bopen (?:deals?|opportunit(?:y|ies))\b/i, held: false },
  { key: "new_business", label: "New business", asked: /\bnew[\s-]*business\b/i, held: true },
  { key: "customer_value", label: "A current customer", asked: /\bcurrent customers?\b/i, held: true },
  { key: "do_not_contact_value", label: "Do not contact", asked: /\bdo[\s-]*not[\s-]*contact\b/i, held: true },
];
/**
 * A meaning with none of its counts: they are another workspace's. The names of its values stay, so a plan is held to
 * them as before, and `counted` says that no value was counted here, so Gate A never reads that as "there are no others".
 */
const uncountedHere = ({ won: _, leftOut: __, workspace: ___, ...m }: Meaning): Meaning & { counted?: Counted } => {
  const none = { seen: m.yesNo ? [] : m.seen.map(({ value }) => ({ value, count: 0 })), blank: 0 };
  return { ...m, ...none, ...(m.yesNo ? {} : { counted: { ...none, truncated: true, asOf: m.asOf } }) };
};
const NOT_COUNTED_HERE = "approved before, and not counted in this Clay workspace yet";
const kindOf = (key: string): MeaningKind => MEANING_KINDS.find((k) => k.key === key) ?? { key, label: key, asked: /(?!)/, held: false };

const path = (f: Factory, clientId: string, file: string) => join(clientDir(f, clientId), file);

function loadFile(f: Factory, clientId: string): z.infer<typeof MeaningsFile> | null {
  const p = path(f, clientId, MEANINGS_FILE);
  return existsSync(p) ? parseClientJson(readFileSync(p, "utf8"), MeaningsFile, clientId, MEANINGS_FILE) : null;
}

const readingPath = (f: Factory, clientId: string) => join(f.root, ".greenware", "client-readings", clientId, MEANINGS_FILE);

/** What was last read. Scratch: one that can't be parsed, or that came from another workspace, counts as none, and the next reading replaces it. */
function loadReading(f: Factory, clientId: string): Reading | null {
  try {
    const reading = Reading.parse(JSON.parse(readFileSync(readingPath(f, clientId), "utf8")));
    if (!readHere(loadClient(f, clientId), reading.workspace)) return null;
    for (const m of Object.values(reading.meanings)) Object.assign(m, reading.workspace ? { workspace: reading.workspace } : {});
    return reading;
  } catch {
    return null;
  }
}

export function loadMeanings(f: Factory, clientId: string): Meanings | null {
  return loadFile(f, clientId)?.versions.at(-1)?.meanings ?? null;
}

/** The meanings in force at `at` (a play's start), as its stages read them. Null when nothing about its fields was approved by then. */
export function meaningsSnapshot(f: Factory, clientId: string, at: string): z.infer<typeof MeaningsSnapshot> | null {
  const version = loadFile(f, clientId)?.versions.filter((v) => v.at <= at).at(-1);
  const map = loadFieldMap(f, clientId);
  const reading = loadReading(f, clientId);
  const client = loadClient(f, clientId);
  const mapped = Object.fromEntries(Object.entries(MEANT_BY).flatMap(([key, concept]): Array<[string, Mapped]> => {
    const e = map[concept];
    if (!isMapped(e) || stillMapped(key, version?.meanings[key], map)?.values.length) return [];
    return [[key, { entityType: e.entityType, field: { id: e.id, name: clayText(e.name) || e.id }, yesNo: isYesNo(e.dataType) || reading?.on[concept]?.field === e.id }]];
  }));
  if (!version && !Object.keys(mapped).length) return null;
  return {
    ...(version ? { approvedAt: version.at } : {}),
    ...(Object.keys(mapped).length ? { mapped } : {}),
    ...(reading?.dealFields ? { dealFields: reading.dealFields } : {}),
    meanings: Object.fromEntries(Object.entries(version?.meanings ?? {}).filter(([key, m]) => stillMapped(key, m, map)).map(([key, m]) => {
      const now = reading && Object.values(reading.meanings).find((x) => oneField(x, m) && !!x.yesNo === !!m.yesNo);
      // What a person approved holds in any workspace. What was counted for it holds only where it was counted.
      if (!readHere(client, m.workspace)) return [key, now && (!m.yesNo || now.seen.length) ? { ...uncountedHere(m), counted: undefined, ...Counted.parse(now), ...(now.won ? { won: now.won } : {}), ...readFrom(client) } : uncountedHere(m)];
      return [key, now && now.asOf > m.asOf && (!m.yesNo || now.seen.length) ? { ...m, counted: Counted.parse(now) } : m];
    })),
  };
}

// ------------------------------------------------------------------ reading

const terms = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const NEGATED = /\b(?:not|non|never|no|un|without|isn t|wasn t)\b/;
const LOST = /\b(?:lost|disqualified|unqualified|not won|never won)\b/;
/** A stage named as won. "Not Won" and "Closed Lost - Competitor Won" aren't. */
const isWonName = (s: string) => /\bwon\b/.test(s) && !LOST.test(s) && !NEGATED.test(s);
/** The one place that says what a deal type's name means: the ideal customer check counts by what this section ends up with. */
const RENEWAL = /renew|expan|up ?sell|cross ?sell|add ?on|existing|upgrade|downgrade|extension|amend|churn|contraction/;
const isNewBusiness = (s: string) => /\bnew\b|newbusiness|newlogo|acquisition/.test(s) && !RENEWAL.test(s) && !NEGATED.test(s);
const CUSTOMER = /\b(?:customer|client|active|current)\b/;
const NOT_CUSTOMER = /\b(?:former|past|previous|churned|churn|ex|non|not|no|prospect|inactive|lost|never)\b/;
const isBlocked = (s: string) => /^(?:yes|true|1|y|dnc)$|^(?:do not|don t|never) (?:contact|email|call|mail)\b|^(?:opted out|opt out|unsubscribed)\b/.test(s);

/** Names of people nobody should write to, for a value gw only has to point out. Wider than what it proposes by itself. */
const WARNS = /\b(?:do not|don t|never|no) (?:contact|e ?mail|call|mail|market\w*)\b|\bopt(?:ed)? ?out\b|\b(?:dnc|gdpr|ccpa|legal|privacy|erasure|deceased|spam|stop)\b|\b(?:unsub|remov|delet|forg[eo]t|suppress|block|blacklist|bounc|complain|revok|withdr|refus|litig|lawsuit)\w*/;
/** Whether a value nobody has judged reads like the meaning: it is named wherever it gets past a cut, however few records hold it. */
export function suspect(key: string, value: string): boolean {
  const s = terms(value);
  if (key === "do_not_contact_value") return isBlocked(s) || WARNS.test(s);
  if (key === "customer_value") return CUSTOMER.test(s) && !NOT_CUSTOMER.test(s);
  return STAGE_KINDS.includes(key) && isWonName(s);
}

interface WorkspaceField extends FieldRef {
  dataType: string;
}
const FieldList = z.object({ data: z.array(z.object({ id: z.string(), name: z.string(), dataType: z.string().default("unknown") })) });
const isYesNo = (dataType: string) => /^(?:boolean|checkbox)$/i.test(dataType);
const isFlag = (x: WorkspaceField) => isYesNo(x.dataType);
const named = (x: WorkspaceField, re: RegExp) => [x.id, x.name].some((s) => re.test(terms(s)));

/** Everything this part's page is made from, read once: what a yes saves comes from here, not from the files as they are by then. */
interface Source {
  reading: Reading | null;
  approved: Meanings;
  /** fields.yaml, and what onboarding proposes for it. */
  map: FieldMap;
  proposed: FieldMap;
  own: string[];
  /** Whether a meaning's counts are of the workspace the client is pinned to now. */
  here: (m: Meaning) => boolean;
}

function readSource(f: Factory, clientId: string): Source {
  const proposed = path(f, clientId, "fields.proposed.yaml");
  const client = loadClient(f, clientId);
  const { domain } = client;
  return {
    here: (m) => readHere(client, m.workspace),
    reading: loadReading(f, clientId),
    approved: loadMeanings(f, clientId) ?? {},
    map: loadFieldMap(f, clientId),
    proposed: existsSync(proposed) ? parseFieldMap(readFile(proposed)).map : {},
    own: domain ? [domain] : [],
  };
}

/** The field a concept is mapped to, approved or proposed. */
const conceptFields = (s: Pick<Source, "map" | "proposed">): FieldMap => ({ ...s.proposed, ...s.map });

const quoted = (values: readonly string[]) => listing(values.map((v) => `"${v}"`), "or");
const sameValues = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/** The options of a question about values, each with the values it stands for. The first is recommended. */
function choice(question: string, sets: string[][]): Choice {
  const values = sets.filter((x, i) => x.length && sets.findIndex((y) => sameValues(x, y)) === i);
  const options = values.map((v) => v.join(", "));
  return { question, options, recommended: options[0]!, values };
}

/** Read what the client's fields hold. Returns what couldn't be read, in plain words. */
export async function collectFieldMeanings(f: Factory, client: ClientConfig): Promise<Unread[]> {
  const o = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const problems: string[] = [];
  const lasting: Unread[] = [];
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
  // Every one, a play's own too: a cut may name it.
  const dealList = FieldList.safeParse(lists[ENTITIES.indexOf("deals")]!.json);
  const dealFields = fields.deals && dealList.success ? dealList.data.data.filter((x) => plainId(x.id)).map((x) => ({ id: x.id, name: clayText(x.name, own) || x.id, dataType: clayText(x.dataType) })) : undefined;
  if (lists.some((r) => r.exitCode !== 0 && (loginRejected(r) || r.stderr.includes("clay_session_expired")))) throw new FactoryError(`${client.id}'s Clay login has expired. Sign in again: gw client login ${client.id}`);
  if (ENTITIES.every((t) => !fields[t])) throw new FactoryError(`Clay didn't list ${client.id}'s fields`);

  /** One that fails is a problem by `what` it counts, so the next page reads it again. */
  const count = async (queries: string[], what: string): Promise<Array<number | null>> => {
    const reads = await clayxReads(queries.map((q) => ["audiences", "records", "search-count", "--query", q]), o);
    const counts = reads.map((r) => {
      const n = (r.json as { count?: unknown } | undefined)?.count;
      return r.exitCode === 0 && typeof n === "number" ? n : null;
    });
    if (counts.includes(null)) problems.push(what);
    return counts;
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
  const best = (list: Values[], is: (s: string) => boolean) => list.find((x) => x.seen.some((v) => is(terms(v.value)))) ?? list.find((x) => x.seen.length) ?? list[0];
  const stages = await values(plain(/\bstage\b/).slice(0, 4).map((field) => ({ entityType: "deals" as const, field })));
  // A field somebody mapped as the deal type answers before one that is only called so.
  const concepts = conceptFields(readSource(f, client.id));
  const mapped = ["deal_type", "opportunity_type"].flatMap((c) => { const e = concepts[c]; return isMapped(e) && e.entityType === "deals" ? deals.filter((x) => x.id === e.id) : []; });
  const types = await values((mapped.length ? mapped.slice(0, 1) : plain(/\b(?:record|deal|opportunity) type\b|^type$|^dealtype$/).slice(0, 4)).map((field) => ({ entityType: "deals" as const, field })));
  const stage = best(stages, isWonName);
  const type = best(types, isNewBusiness);
  if (fields.deals && !stage && !problems.some((p) => p.includes("deals field"))) lasting.push({ lasting: "Which deals are won isn't known: the workspace has no deal stage field" });

  const wonFlag = deals.find((x) => isFlag(x) && named(x, /^(?:is )?won$/));
  const closedFlag = deals.find((x) => isFlag(x) && named(x, /^(?:is )?closed$/));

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
    ...(v === stage && (wonFlag || closedFlag) ? { marks: { ...(wonFlag ? { won: { id: wonFlag.id, name: wonFlag.name } } : {}), ...(closedFlag ? { closed: { id: closedFlag.id, name: closedFlag.name } } : {}) } } : {}),
    asOf: collectedAt,
  });
  const unread = (v: Values, what: string) => (v.seen.length || v.truncated ? `no value of "${v.field.name}" reads as ${what}: it holds ${listed(v)}` : `"${v.field.name}" is empty on every record${v.leftOut ? ` but ${n(v.leftOut)}, whose text isn't shown or used` : ""}`);

  if (stage?.seen.length) {
    const checked = stage.seen.filter((v) => v.count > 0);
    // `= true` alone: every other deal is no or not filled in, and Clay answers those two alike (ORCHID-798).
    const ofEach = ([[wonFlag, "won"], [closedFlag, "closed"]] as const).flatMap(([flag, as]) => (flag ? [{ as, counts: count(checked.map((v) => `count from opportunities where ${stage.field.id} = ${JSON.stringify(v.value)} and ${flag.id} = true`), `how many deals of each stage "${flag.name}" is on for`) }] : []));
    for (const { as, counts: asked } of ofEach) {
      const counts = await asked;
      checked.forEach((v, i) => {
        const yes = counts[i];
        if (yes == null) return;
        const no = Math.max(0, v.count - yes);
        v[as] = yes === v.count ? "all" : yes === 0 ? "none" : "mixed";
        Object.assign(v, as === "won" ? { wonYes: yes, wonNo: no } : { closedYes: yes, closedNo: no });
      });
    }
    // A flag that is on for no deal at all is one nobody maintains: it says nothing about which deals were won.
    const flagged = stage.seen.some((v) => v.wonYes);
    const byName = stage.seen.filter((v) => isWonName(terms(v.value))).map((v) => v.value);
    const byFlag = stage.seen.filter((v) => v.won === "all").map((v) => v.value);
    const won = stage.seen.map((v) => v.value).filter((v) => byName.includes(v) || byFlag.includes(v));
    // The value's name and the CRM's own flag disagree: the one thing here only a person can settle.
    const partly = stage.seen.filter((v) => byName.includes(v.value) && v.won === "mixed" && v.wonYes).map((v) => v.value);
    const clash = byFlag.length > 0 && stage.seen.some((v) => byName.includes(v.value) && (v.won === "none" || v.won === "mixed"));
    if (won.length) {
      const picked = clash ? stage.seen.map((v) => v.value).filter((v) => byFlag.includes(v) || partly.includes(v)) : won;
      meanings.closed_won = {
        ...meaning(stage, picked, wonFlag),
        ...(clash && !sameValues(byFlag, byName)
          ? { ask: choice(`Which deals count as closed-won? By name it is ${quoted(byName)}, but "${wonFlag!.name}" is on for ${quoted(byFlag)}${partly.length ? ` and for some of ${quoted(partly)}` : ""}.`, [picked, byFlag, byName]) }
          : {}),
      };
    } else meanings.closed_won = { ...meaning(stage, [], wonFlag), problem: unread(stage, "closed-won") };
    // Each stage is at most one of won, lost and open. One the closed-won question is about is neither of the others. It is
    // open only when the closed flag was counted and is off for every deal: any other is a question, with its numbers.
    const rest = checked.filter((v) => !won.includes(v.value));
    const lost = rest.filter((v) => LOST.test(terms(v.value)) || (flagged && v.closed === "all" && v.won === "none"));
    const open = rest.filter((v) => !lost.includes(v) && v.closed === "none");
    const unclear = rest.filter((v) => !lost.includes(v) && !open.includes(v)).map((v) => v.value);
    if (lost.length) meanings.closed_lost = meaning(stage, lost.map((v) => v.value));
    else if (unclear.length) meanings.closed_lost = { ...meaning(stage, []), problem: "no stage is known to be lost" };
    if (unclear.length) meanings.closed_unclear = { ...meaning(stage, unclear), ask: unclearAsk(stage.seen, unclear) };
    if (open.length && won.length) meanings.open_deal = meaning(stage, open.map((v) => v.value));
    else if (unclear.length) meanings.open_deal = { ...meaning(stage, []), problem: "no stage is known to be open" };
  }
  const picked = type?.seen.filter((v) => isNewBusiness(terms(v.value))).map((v) => v.value) ?? [];
  if (type && (type.seen.length > 1 || picked.length)) {
    meanings.new_business = { ...meaning(type, picked), ...(picked.length ? {} : { problem: `${unread(type, "new business")}${type.seen.some((v) => isRecordType(v.value)) ? `. ${RECORD_TYPES} To say so, correct fields.new_business to the id that means new business` : ""}` }) };
  }

  // Customers and do-not-contact: by the field the client's map gives the concept, whether approved or still proposed.
  const on: Reading["on"] = {};
  for (const [concept, key, match] of [
    ["customer", "customer_value", (s: string) => CUSTOMER.test(s) && !NOT_CUSTOMER.test(s)],
    ["do_not_contact", "do_not_contact_value", isBlocked],
  ] as const) {
    const entry = conceptFields(readSource(f, client.id))[concept];
    if (!isMapped(entry) || entry.entityType === "deals") continue;
    const field = fields[entry.entityType]?.find((x) => x.id === entry.id);
    if (!field) continue;
    if (isFlag(field)) {
      // A customer flag is worth what it agrees with: it is compared with the companies that have a won deal.
      const won = concept === "customer" && entry.entityType === "companies" ? (loadMeanings(f, client.id)?.closed_won ?? meanings.closed_won) : undefined;
      // Clay counts a stored no and a field nobody filled in alike, so what isn't yes is the rest (ORCHID-798).
      const [yes, all, wonAll, wonYes] = await count([
        `count from ${entry.entityType} where ${field.id} = true`,
        `count from ${entry.entityType}`,
        ...(won?.values.length ? ["", ` and ${field.id} = true`].map((and) => `count from companies where opportunities.exists(${won.field.id} in (${won.values.map((v) => JSON.stringify(v)).join(", ")}))${and}`) : []),
      ], `how many ${entry.entityType} "${field.name}" is yes for`);
      const both = yes != null && all != null;
      // Which of the two carries the meaning isn't in the field's name ("OK to contact"), so the page says it for a person to turn round.
      meanings[key] = { entityType: entry.entityType, field: { id: field.id, name: field.name }, yesNo: true, values: ["true"], seen: both ? [{ value: "true", count: yes }, { value: "false", count: Math.max(0, all - yes) }] : [], truncated: false, blank: 0, ...(won && wonAll != null && wonYes != null ? { won: { of: wonAll, yes: wonYes, no: Math.max(0, wonAll - wonYes), by: { field: won.field.id, values: won.values } } } : {}), asOf: collectedAt };
      if (yes != null && all != null) on[concept] = { field: field.id, on: yes, of: all };
    } else if (!/^(?:text|select|single_select|unknown)$/.test(field.dataType)) {
      // Its values aren't listed, so a person has to name the ones that count: `truncated` lets them, in double quotes.
      const none = meaning({ entityType: entry.entityType, field, seen: [], blank: 0, leftOut: 0, truncated: true }, []);
      meanings[key] = { ...none, problem: `"${field.name}" is a ${field.dataType} field, and gw doesn't read which of its values count: name them in double quotes, or give a yes/no or text field` };
    } else {
      const [v] = await values([{ entityType: entry.entityType, field }]);
      if (!v) continue;
      const picked = v.seen.filter((x) => match(terms(x.value))).map((x) => x.value);
      meanings[key] = { ...meaning(v, picked), ...(picked.length ? {} : { problem: unread(v, kindOf(key).label.toLowerCase()) }) };
    }
  }

  // Under the client's lock, so an approval never sees half of one reading and half of the next.
  withClientLock(f, client.id, () => writeJson(readingPath(f, client.id), Reading.parse({ collectedAt, ...readFrom(client), meanings, on, ...(dealFields ? { dealFields } : {}), fields: Object.fromEntries(ENTITIES.map((t) => [t, fields[t]?.map((x) => x.id) ?? null])) })));
  return [...problems, ...lasting];
}

// ------------------------------------------------------------------ the sheet

const ONE: Record<FieldEntity, string> = { companies: "company", people: "person", deals: "deal" };
const n = (x: number) => x.toLocaleString("en-US");

/** How many of a field's values fit in a sentence. The rest are in the fact's `rest`, whole. */
const VALUES_SHOWN = 6;

function listed(v: { seen: readonly SeenValue[]; truncated: boolean }, max = VALUES_SHOWN): string {
  if (!v.seen.length) return v.truncated ? "values that weren't read" : "nothing";
  const shown = v.seen.slice(0, max).map((x) => `"${x.value}" (${n(x.count)})`).join(", ");
  const more = v.seen.length - max;
  return more > 0 || v.truncated ? `${shown}, and ${more > 0 ? `${more}${v.truncated ? " or more" : ""} ${more === 1 && !v.truncated ? "other" : "others"}` : "others that weren't read"}` : shown;
}

const uncounted = (m: Meaning) => ({ ...m, seen: m.seen.filter((v) => !m.values.includes(v.value)) });

/** Every value the meaning doesn't count, when its line shortens them. */
const restOf = (m: Meaning): Pick<SheetFact, "rest"> => (uncounted(m).seen.length > VALUES_SHOWN ? { rest: `not counted: ${listed(uncounted(m), Infinity)}` } : {});

/** Whether the CRM's own flag picks exactly the records the meaning does. Null when there is no flag or it wasn't checked for every value. */
export function flagAgrees(m: Meaning): boolean | null {
  if (!m.flag) return null;
  if (m.truncated || m.blank || m.leftOut || m.seen.some((v) => v.count > 0 && v.won === undefined)) return null;
  return m.seen.every((v) => v.count === 0 || v.won === (m.values.includes(v.value) ? "all" : "none"));
}

/** Where the CRM's own won flag says otherwise, value by value, with its counts. Empty also when it wasn't checked. */
function flagMisses(m: Meaning): Against[] {
  if (!m.flag) return [];
  return m.seen.flatMap((v) => {
    if (v.count === 0 || v.wonYes === undefined || v.wonNo === undefined) return [];
    if (m.values.includes(v.value) ? v.wonYes >= v.count : v.wonYes === 0) return [];
    const rest = v.count > v.wonYes ? `${NOT_YES}, for ${n(v.count - v.wonYes)}` : "";
    return [{ what: v.value, count: m.values.includes(v.value) ? v.count - v.wonYes : v.wonYes, says: `"${m.flag!.name}" is on for ${n(v.wonYes)} of ${n(v.count)} "${v.value}" deals${rest ? ` (${rest})` : ""}` }];
  });
}

/** Whether the CRM's own won and closed marks say the same for every record, so there is nothing for a person to judge. */
function isPlain(key: string, m: Meaning): boolean {
  if (key === "closed_won") return flagAgrees(m) === true && !m.values.some((v) => LOST.test(terms(v)));
  // Clay answers a closed flag that is no and one nobody filled in alike, so all of an open stage's deals could be blank.
  if (key !== "closed_lost" || !m.values.length || m.truncated || m.blank || m.leftOut) return false;
  // A name that reads as won is never settled as something else, and a won flag that is on for no deal settles nothing.
  if (m.values.some((v) => isWonName(terms(v))) || m.seen.some((v) => m.values.includes(v.value) && v.wonYes)) return false;
  return m.seen.some((v) => v.wonYes) && m.seen.every((v) => v.count === 0 || (m.values.includes(v.value) ? v.won === "none" && v.closed === "all" : v.won === "all" || v.closed === "none"));
}

/** Whether every one of these stages is closed for certain, so what is unclear is only how it ended. */
const allClosed = (seen: readonly SeenValue[], values: readonly string[]) => values.every((v) => seen.find((x) => x.value === v)?.closed === "all");

/**
 * How the stages count that nothing says are open, won or lost. The question names every one with its deals: one left
 * out is one nobody is asked about. The recommended answer guesses nothing: a play that keeps won deals out says so at Gate A.
 */
function unclearAsk(seen: readonly SeenValue[], values: string[], also: readonly string[] = []): Choice {
  const closed = allClosed(seen, values);
  const options = [`As ${closed ? "neither" : "none of these"}; a play that keeps won deals out names them at Gate A`, "As closed-won", "As closed-lost", ...(closed ? [] : ["As open"])];
  const stages = values.map((v) => {
    const x = seen.find((y) => y.value === v);
    const count = x?.count ?? 0;
    const how = [
      closed ? "" : x?.closedYes === undefined ? "closed or not wasn't counted" : `${n(x.closedYes)} closed`,
      x?.wonYes ? `${n(x.wonYes)} marked won` : "",
    ].filter(Boolean).join(", ");
    return `"${v}" (${n(count)} ${count === 1 ? "deal" : "deals"}${how ? `, ${how}` : ""})`;
  });
  return {
    question: closed
      ? `${listing(stages, "and")} ${values.length === 1 ? "is" : "are"} closed, and nothing says whether those deals were won or lost. How do they count?`
      : `Nothing says for every deal at ${listing(stages, "and")} whether it is open, won or lost. How do they count?`,
    options,
    recommended: options[0]!,
    values: [[...also, ...values], values, values, ...(closed ? [] : [values])],
    gives: [null, "closed_won", "closed_lost", ...(closed ? [] : ["open_deal"])],
  };
}

export function meaningSays(key: string, m: Meaning): string {
  if (key === "closed_unclear" && m.values.length) {
    const stages = listing(m.values.map((v) => `"${v}"`), "and");
    return allClosed(m.seen, m.values)
      ? `${stages} ${m.values.length === 1 ? "is" : "are"} closed, and nothing says whether those deals were won or lost: they count as neither.`
      : `Nothing says for every deal at ${stages} whether it is open, won or lost: they count as none of these.`;
  }
  const { label } = kindOf(key);
  const field = `${ONE[m.entityType]} field "${m.field.name}"`;
  if (m.yesNo && m.values.length) return `In the ${field}, ${m.values[0] === "true" ? "yes means" : `${NOT_YES}, means`} ${labelIn(key)}.`;
  return m.values.length ? `${label} means the ${field} is ${quoted(m.values)}.` : `${label}: the client records no such value.`;
}

/** What a yes/no field says of everybody who isn't a yes: Clay's searches answer a stored no and an empty field alike, so gw never says which it is (ORCHID-798). */
export const NOT_YES = "no, or not filled in";
/** A yes/no field's stored value as a person says it. */
export const yesOrNo = (value: string): string => (value === "true" ? "yes" : value === "false" ? "no" : value);
/** The meaning in the middle of a sentence. */
export const labelIn = (key: string): string => kindOf(key).label.toLowerCase();

/** How many hold it. A yes/no field approved before ORCHID-798 may still hold its blank ones apart from its "false". */
const countOf = (m: Meaning, value: string) => (m.seen.find((v) => v.value === value)?.count ?? 0) + (m.yesNo && value === "false" ? m.blank : 0);
const totalOf = (m: Meaning) => m.seen.reduce((sum, v) => sum + v.count, 0) + m.blank;
/** Do not contact would be true of more than half of all people. */
const blocksMost = (m: Meaning, value: string) => countOf(m, value) * 2 > totalOf(m);

/**
 * Which of yes and no carries the meaning, asked only where the counts disagree with yes, which every field starts from:
 * do not contact on more than half of everybody, or a customer field that is yes less often among the companies with a
 * won deal than among the others. gw never says which it is, so nothing is recommended.
 */
function whichWay(key: string, m: Meaning): Choice | null {
  const others = m.won ? { of: Math.max(0, totalOf(m) - m.won.of), yes: Math.max(0, countOf(m, "true") - m.won.yes) } : null;
  const disagrees = key === "do_not_contact_value" ? blocksMost(m, "true") : !!m.won && !!others && m.seen.length > 0 && m.won.yes * others.of < others.yes * m.won.of;
  if (!disagrees) return null;
  const why = m.won && others && key === "customer_value" ? `It is yes for ${n(m.won.yes)} of ${n(m.won.of)} ${m.won.of === 1 ? "company" : "companies"} with a closed-won deal, and for ${n(others.yes)} of the ${n(others.of)} others` : `It is ${meaningEvidence(m)}`;
  return { question: `In the ${ONE[m.entityType]} field "${m.field.name}", does yes or no mean ${labelIn(key)}? ${why}.`, options: [`Yes means ${labelIn(key)}`, `${NOT_YES[0]!.toUpperCase()}${NOT_YES.slice(1)}, means ${labelIn(key)}`], values: [["true"], ["false"]] };
}

/** What gw counted that speaks against what a line says. It is on the page whoever approved the line. */
function speaksAgainst(key: string, m: Meaning): Against[] {
  if (m.yesNo) {
    const [value = "true"] = m.values;
    if (key === "do_not_contact_value") return blocksMost(m, value) ? [{ what: "blocked", count: countOf(m, value), says: meaningEvidence(m) }] : [];
    const missed = m.won ? (value === "true" ? m.won.of - m.won.yes : m.won.yes) : 0;
    return missed > 0 ? [{ what: "won", count: missed, says: `${value === "true" ? `${NOT_YES},` : "yes"} for ${n(missed)} of ${n(m.won!.of)} companies with a closed-won deal` }] : [];
  }
  if (key === "closed_won") return flagMisses(m);
  if (!STAGE_KINDS.includes(key)) return [];
  return m.seen.filter((v) => m.values.includes(v.value) && v.count > 0).flatMap((v) => {
    const all: Array<[number, string]> = [[v.wonYes ?? 0, "marked won"], [key === "open_deal" ? v.closedYes ?? 0 : 0, "marked closed"], [key === "closed_lost" ? v.closedNo ?? 0 : 0, "not marked closed"]];
    const is = all.filter(([count]) => count);
    return is.length ? [{ what: v.value, count: is.reduce((sum, [count]) => sum + count, 0), says: `of ${n(v.count)} "${v.value}" deals, ${is.map(([count, how]) => `${n(count)} ${how}`).join(" and ")}` }] : [];
  });
}

/** `others`: also list the field's other values. Once per field is enough for a page. */
function meaningEvidence(m: Meaning, others = true): string {
  if (m.yesNo) return m.seen.length ? `yes on ${n(countOf(m, "true"))} ${m.entityType}; ${NOT_YES}, on ${n(countOf(m, "false"))}` : "Clay didn't count how many are yes";
  const total = m.seen.reduce((sum, v) => sum + v.count, 0) + m.blank + (m.leftOut ?? 0);
  const hit = m.seen.filter((v) => m.values.includes(v.value)).reduce((sum, v) => sum + v.count, 0);
  const rest = uncounted(m);
  const agrees = flagAgrees(m);
  // Stages the closed flag is on for no deal at: that is all gw knows of them, and it isn't the same as open.
  const notClosed = m.marks?.closed ? m.seen.filter((v) => m.values.includes(v.value) && v.closed === "none").reduce((sum, v) => sum + v.count, 0) : 0;
  const unchecked = m.flag ? m.seen.filter((v) => v.count > 0 && v.won === undefined).length : 0;
  return [
    `${n(hit)} of ${m.truncated ? "at least " : ""}${n(total)} ${m.entityType}`,
    others && rest.seen.length ? `the others hold ${listed(rest)}` : "",
    m.blank ? `${n(m.blank)} are blank` : "",
    m.leftOut ? `${n(m.leftOut)} hold text that isn't shown or used (an address, a quote or other odd characters, or over 80 long)` : "",
    ...(agrees ? [`"${m.flag!.name}" is on for the same deals`] : flagMisses(m).map((x) => x.says)),
    notClosed ? `"${m.marks!.closed!.name}" is ${NOT_YES}, for ${notClosed === hit ? `${hit === 1 ? "it" : `all ${n(hit)}`}` : `${n(notClosed)} of them`}` : "",
    unchecked ? `"${m.flag!.name}" wasn't compared for ${n(unchecked)} of its values` : "",
  ].filter(Boolean).join("; ");
}

/** Every deal at this stage is marked won. */
const isWon = (m: Pick<Meaning, "seen">, value: string) => m.seen.some((v) => v.value === value && v.count > 0 && v.won === "all");

const fieldGone = (m: Meaning, now: Reading | null): boolean => {
  const have = now?.fields[m.entityType];
  return !!have && !have.includes(m.field.id);
};

/** A line of the page with what a yes to it saves: the meaning, with the values the line shows, and the values behind each answer. */
type Line = SheetFact & { ask?: Choice; base?: Meaning };

/** What was read, without what only the page needs. */
const asRead = (m: Meaning): Meaning => Meaning.parse(m);

/** What the CRM says of every deal at a stage, where that isn't what the stage was approved as. */
const against = (key: string, m: Pick<Meaning, "seen">, value: string): "won" | "closed" | null => {
  if (!["open_deal", "closed_lost", "closed_unclear"].includes(key)) return null;
  if (isWon(m, value)) return "won";
  return key === "open_deal" && m.seen.some((v) => v.value === value && v.count > 0 && v.closed === "all") ? "closed" : null;
};

const movedTo = (to: "won" | "closed", key: string, was: Meaning, read: Meaning): string[] => was.values.filter((v) => against(key, read, v) === to && against(key, was, v) !== to);

/** The approved stages that every deal has moved past since: from lost, open or unclear to won, or from open to closed. */
function movedSince(key: string, was: Meaning, read: Meaning): { to: "won" | "closed"; values: string[] } | null {
  const won = movedTo("won", key, was, read);
  if (won.length) return { to: "won", values: won };
  const closed = movedTo("closed", key, was, read);
  return closed.length ? { to: "closed", values: closed } : null;
}

/** A meaning as it was read, for a person's first yes. */
function proposed(key: string, now: Meaning, others = true): Omit<Line, "key"> {
  const which = now.yesNo ? whichWay(key, now) : null;
  if (which) return { says: `In the ${ONE[now.entityType]} field "${now.field.name}", nobody has said whether yes or no means ${labelIn(key)}.`, evidence: meaningEvidence(now, others), state: "proposed", asOf: now.asOf, base: asRead(now), ask: which };
  return { says: meaningSays(key, now), evidence: `${meaningEvidence(now, others)}${now.yesNo ? `; if ${yesOrNo(now.values[0]!) === "yes" ? "no" : "yes"} means it, correct this line to "${yesOrNo(now.values[0]!) === "yes" ? "no" : "yes"}"` : ""}`, state: "proposed", asOf: now.asOf, base: asRead(now), ...restOf(now) };
}

/** The approved meaning where nothing newer was read of it: with what was counted then, unless that was in another workspace. */
const standing = (key: string, was: Meaning, others: boolean, here: boolean): Omit<Line, "key"> =>
  ({ says: meaningSays(key, was), evidence: here ? meaningEvidence(was, others) : NOT_COUNTED_HERE, state: "confirmed", asOf: was.asOf, base: was, ...(here ? restOf(was) : {}) });

/** A stage as it was approved, so the next page still asks about it. Of another workspace's count only what its flags said is kept, never a number. */
const keptAs = (was: SeenValue | undefined, now: SeenValue, here: boolean): SeenValue =>
  !was || here ? was ?? now : { value: now.value, count: now.count, ...(was.won ? { won: was.won } : {}), ...(was.closed ? { closed: was.closed } : {}) };

/** The approved meaning beside a newer reading: the same, or the one thing that changed and needs a person. */
function refreshed(key: string, was: Meaning, now: Reading, others: boolean, here: boolean): Omit<Line, "key"> {
  const says = meaningSays(key, was);
  const guess = now.meanings[key];
  if (fieldGone(was, now)) {
    if (guess && !guess.problem) return { says: meaningSays(key, guess), evidence: `"${was.field.name}", which it was read from, is gone; ${meaningEvidence(guess)}`, state: "proposed", asOf: guess.asOf, base: asRead(guess), ...restOf(guess), ...(guess.ask ? { ask: guess.ask } : {}) };
    return { says: `${kindOf(key).label} was read from "${was.field.name}", which Clay no longer has.`, evidence: `approved as ${quoted(was.values)}`, state: "gap", asOf: now.collectedAt, ...(guess ? { base: asRead(guess) } : {}) };
  }
  const read = Object.values(now.meanings).find((m) => m.entityType === was.entityType && m.field.id === was.field.id);
  if (read && !!read.yesNo !== !!was.yesNo) return { ...proposed(key, read), evidence: `"${was.field.name}" ${read.yesNo ? "holds yes or no now" : "no longer holds yes or no"}, so say again what it means; ${meaningEvidence(read)}` };
  if (read && was.yesNo) {
    if (!read.seen.length && !here) return standing(key, was, others, here);
    const current = read.seen.length ? { ...was, seen: read.seen, blank: read.blank, won: read.won, asOf: read.asOf, workspace: read.workspace } : was;
    return { says, evidence: meaningEvidence(current), state: "confirmed", asOf: current.asOf, base: current };
  }
  if (!read) return standing(key, was, others, here);
  const current: Meaning = { ...was, seen: read.seen, truncated: read.truncated, blank: read.blank, leftOut: read.leftOut, asOf: read.asOf, workspace: read.workspace, ...(read.flag && read.flag.id === was.flag?.id ? { flag: read.flag } : {}) };
  // A stage that moved and isn't asked about here keeps what it was approved on, so the next page still asks.
  const since = movedSince(key, was, read);
  const waits = new Set([...movedTo("won", key, was, read), ...movedTo("closed", key, was, read)].filter((v) => !since?.values.includes(v)));
  if (waits.size) current.seen = read.seen.map((v) => (waits.has(v.value) ? keptAs(was.seen.find((x) => x.value === v.value), v, here) : v));
  const known = new Set(was.seen.map((v) => v.value));
  const holds = (m: Meaning) => m.seen.filter((v) => was.values.includes(v.value)).reduce((sum, v) => sum + v.count, 0);
  if (was.values.length && holds(was) > 0 && holds(read) === 0 && !read.truncated) {
    // Renamed or retired: a meaning that matches nothing would leave every later play without a single record.
    const [one, gone] = [ONE[was.entityType], quoted(was.values)];
    const found = guess && !guess.problem && guess.field.id === was.field.id ? guess.values : [];
    if (!found.length) return { says: `${kindOf(key).label} was ${gone}, which no ${one} holds any more.`, evidence: `"${was.field.name}" now holds ${listed(read)}`, state: "gap", asOf: read.asOf, base: current, ...restOf({ ...read, values: [] }) };
    const next = { ...current, values: found };
    return {
      says: meaningSays(key, next),
      evidence: `approved as ${gone}, which no ${one} holds any more; ${meaningEvidence(next)}`,
      state: "proposed",
      asOf: read.asOf,
      base: next,
      ...restOf(next),
      ask: choice(`No ${one} is ${gone} any more. Does ${quoted(found)} count as ${kindOf(key).label.toLowerCase()} now?`, [found, was.values]),
    };
  }
  if (since) {
    const { to, values } = since;
    const left = { ...current, values: was.values.filter((v) => !values.includes(v)) };
    const stages = listed({ seen: read.seen.filter((v) => values.includes(v.value)), truncated: false });
    const [as, now_] = [key === "open_deal" ? "open" : key === "closed_lost" ? "lost" : "neither won nor lost", to === "won" ? "won" : "closed"];
    const one = values.length === 1;
    // Closed and not won is lost only where the won flag is kept at all; otherwise nothing says how it ended.
    const lost = read.seen.some((v) => v.wonYes) && values.every((v) => read.seen.find((x) => x.value === v)?.won === "none");
    const answers: Array<[string, string | null]> = to === "won"
      ? [["As closed-won", "closed_won"], [`Still as ${as}`, null]]
      : [...(lost ? [["As closed-lost", "closed_lost"] as [string, string]] : []), ["As neither won nor lost", "closed_unclear"], ...(lost ? [] : [["As closed-lost", "closed_lost"] as [string, string]]), ["As closed-won", "closed_won"], ["Still as open", null]];
    return {
      says: left.values.length ? meaningSays(key, left) : `No stage approved as ${as} is left: every deal at ${quoted(values)} has since been ${now_}.`,
      evidence: `approved as ${as}, and every deal there has since been ${now_}: ${stages}`,
      state: "proposed",
      asOf: read.asOf,
      base: current,
      ...restOf(left),
      ask: { question: `Every deal at ${stages} has been ${now_} since a person approved ${one ? `that stage as ${as}. Does it` : `those stages as ${as}. Do they`} count as ${to === "won" ? "closed-won now" : `closed now, and how did ${one ? "it" : "they"} end`}?`, options: answers.map(([x]) => x), recommended: answers[0]![0], values: answers.map(([, gives]) => (gives ? values : was.values)), gives: answers.map(([, gives]) => gives) },
    };
  }
  const added = guess && guess.field.id === was.field.id && was.values.length ? guess.values.filter((v) => !known.has(v) && !was.values.includes(v)) : [];
  if (!added.length) return { says, evidence: meaningEvidence(current, others), state: "confirmed", asOf: read.asOf, base: current, ...restOf(current) };
  const next = { ...current, values: [...was.values, ...added] };
  if (key === "closed_unclear") return { says: meaningSays(key, next), evidence: `new since it was approved: ${quoted(added)}`, state: "proposed", asOf: read.asOf, base: next, ask: unclearAsk(read.seen, added, was.values) };
  return {
    says: meaningSays(key, next),
    evidence: `new since it was approved: ${listed({ seen: read.seen.filter((v) => added.includes(v.value)), truncated: false })}`,
    state: "proposed",
    asOf: read.asOf,
    base: next,
    ...restOf(next),
    ask: choice(`"${was.field.name}" has a new value, ${quoted(added)}. Does it count as ${kindOf(key).label.toLowerCase()} too?`, [next.values, was.values]),
  };
}

/** What a deal's stage can mean. One stage is one of these. */
export const STAGE_KINDS: readonly string[] = ["closed_won", "closed_lost", "closed_unclear", "open_deal"];
const oneField = (a: Meaning, b: Meaning) => a.entityType === b.entityType && a.field.id === b.field.id;

/** The values of `m` that a stage meaning before it already has, with which. `before` is in the order of who goes first. */
function claimed(key: string, m: Meaning, before: ReadonlyArray<readonly [string, Meaning]>): Map<string, string> {
  if (!STAGE_KINDS.includes(key)) return new Map();
  return new Map(m.values.flatMap((v) => {
    const owner = before.find(([k, x]) => k !== key && STAGE_KINDS.includes(k) && oneField(x, m) && x.values.includes(v));
    return owner ? [[v, owner[0]] as const] : [];
  }));
}

/** The same lines, with every stage in one meaning only: an approved one keeps it before a question does, and that before a guess. */
function apart(lines: Line[]): Line[] {
  const rank = (x: Line) => (x.state === "confirmed" ? 0 : x.ask ? 1 : 2);
  const before: Array<[string, Meaning]> = [];
  const out = new Map<Line, Line | null>();
  for (const x of lines.filter((y) => y.base && y.state !== "gap").sort((a, b) => rank(a) - rank(b))) {
    const taken = claimed(x.key, x.base!, before);
    if (!taken.size) { before.push([x.key, x.base!]); continue; }
    const base = { ...x.base!, values: x.base!.values.filter((v) => !taken.has(v)) };
    const why = [...taken].map(([v, key]) => `"${v}" counts as ${kindOf(key).label.toLowerCase()}`).join(", ");
    const { ask, settled: _, rest: __, ...line } = x;
    const sets = ask?.values.map((set) => set.filter((v) => !taken.has(v))) ?? [];
    if (base.values.length) before.push([x.key, base]);
    out.set(x, base.values.length ? { ...line, says: meaningSays(x.key, base), evidence: `${why}; ${meaningEvidence(base)}`, state: "proposed", base, ...restOf(base), ...(x.key === "closed_unclear" && ask ? { ask: unclearAsk(base.seen, base.values) } : sets.some((s) => s.length && !sameValues(s, base.values)) ? { ask: choice(ask!.question, [base.values, ...sets]) } : {}) } : null);
  }
  return lines.flatMap((x) => { const y = out.get(x); return y === undefined ? [x] : y ? [y] : []; });
}

function conceptFacts(source: Source): Line[] {
  const { reading, map: approved, own } = source;
  const all = conceptFields(source);
  return COMMON_CONCEPTS.map((c) => c.key)
    .concat(Object.keys(all).filter((k) => !COMMON_CONCEPTS.some((c) => c.key === k)).sort())
    .flatMap((key): Line[] => {
      const e = all[key];
      if (!e) return [];
      const label = key.replaceAll("_", " ");
      const seen = reading?.on[key];
      const gone = isMapped(e) && reading?.fields[e.entityType] && !reading.fields[e.entityType]!.includes(e.id);
      if (gone) return [{ key, says: `The ${label} field was "${clayText(e.name, own) || e.id}", which Clay no longer has.`, evidence: describeEntry(e), state: "gap" as const, asOf: reading!.collectedAt }];
      return [
        {
          key,
          says: entrySays(key, e, own),
          evidence: [isMapped(e) ? `${e.id}, ${e.dataType}` : e.none, seen ? `on for ${n(seen.on)} of ${n(seen.of)} ${isMapped(e) ? e.entityType : "records"}` : ""].filter(Boolean).join("; "),
          state: approved[key] ? ("confirmed" as const) : ("proposed" as const),
          asOf: (seen ? reading?.collectedAt : e.at) ?? e.at ?? reading?.collectedAt ?? "",
        },
      ];
    });
}

/** The concept whose field a meaning is read from. Another field for it takes the old one's values along. */
const MEANT_BY: Record<string, string> = { customer_value: "customer", do_not_contact_value: "do_not_contact" };

/** The meaning, unless the client's map gives its concept another field now, or none. */
function stillMapped<M extends Meaning>(key: string, m: M | undefined, map: FieldMap): M | undefined {
  const e = m && MEANT_BY[key] ? map[MEANT_BY[key]] : undefined;
  return m && e && !(isMapped(e) && e.id === m.field.id && e.entityType === m.entityType) ? undefined : m;
}

/** The stages nobody has counted as won, lost or open yet. */
function stillUnclear({ reading, approved }: Source): string[] {
  const settled = STAGE_KINDS.filter((k) => k !== "closed_unclear").flatMap((k) => approved[k]?.values ?? []);
  return (reading?.meanings.closed_unclear?.values ?? approved.closed_unclear?.values ?? []).filter((v) => !settled.includes(v));
}

/** The section's lines, each with what a yes to it saves. The page gets only the words. */
function fieldLines(source: Source): Line[] {
  const { reading, approved } = source;
  if (!reading && !Object.keys(approved).length) return [];
  const map = conceptFields(source);
  const told = new Set<string>();
  const first = (m: Meaning) => !told.has(`${m.entityType}:${m.field.id}`) && !!told.add(`${m.entityType}:${m.field.id}`);
  const lines = MEANING_KINDS.flatMap(({ key, label }): Line[] => {
    const was = stillMapped(key, approved[key], map);
    const now = stillMapped(key, reading?.meanings[key], map);
    if (was) return [{ key, ...(reading ? refreshed(key, was, reading, first(was), source.here(was)) : standing(key, was, first(was), source.here(was))) }];
    if (!now) return [];
    const base = asRead(now);
    if (now.problem) {
      const left = key === "open_deal" || key === "closed_lost" ? stillUnclear(source) : null;
      if (key === "open_deal" && !left?.length) return [];
      const evidence = !left ? now.problem : `no stage is known to be ${key === "open_deal" ? "open" : "lost"}${left.length ? `: see ${quoted(left)}. To count ${left.length === 1 ? "it" : "all of them"} so, correct fields.closed_unclear to "As ${key === "open_deal" ? "open" : "closed-lost"}"` : ""}`;
      return [{ key, says: `${label}: not known yet.`, evidence, state: "gap", asOf: now.asOf, base, ...restOf(now) }];
    }
    return [{ key, ...proposed(key, now, first(now)), ...(now.ask ? { ask: now.ask } : isPlain(key, now) ? { settled: true } : {}) }];
  });
  return [...apart(lines).map((x) => (x.base && !source.here(x.base) ? x : withAgainst(x, approved[x.key]))), ...conceptFacts(source)];
}

/** The line with every count that speaks against it, in its evidence and where a known line shows it. */
function withAgainst(x: Line, was: Meaning | undefined): Line {
  if (!x.base || x.state === "gap" || x.ask) return x;
  // A value that came in since the approval and reads like the meaning.
  const fresh = was && !x.base.yesNo && Object.hasOwn(MEANT_BY, x.key) ? x.base.seen.filter((v) => v.count > 0 && !x.base!.values.includes(v.value) && !was.seen.some((y) => y.value === v.value) && suspect(x.key, v.value)) : [];
  const all = [...speaksAgainst(x.key, x.base), ...fresh.map((v): Against => ({ what: v.value, count: v.count, says: `"${v.value}" (${n(v.count)}) is new since it was approved, and not counted` }))];
  return all.length ? { ...x, evidence: [...all.map((y) => y.says).filter((says) => !x.evidence.includes(says)), x.evidence].join("; "), against: all } : x;
}

/** A field mapped since the last reading (gw client decide, or an edit by hand) hasn't been counted yet, and a customer field was counted against the stages that meant won then. */
function staleFields(f: Factory, clientId: string): boolean {
  const { reading, ...source } = readSource(f, clientId);
  if (!reading) return false;
  const map = conceptFields(source);
  const customer = stillMapped("customer_value", reading.meanings.customer_value, map);
  if (customer?.yesNo && customer.entityType === "companies" && !countedBy(customer, source.approved.closed_won ?? reading.meanings.closed_won)) return true;
  return Object.entries(MEANT_BY).some(([key, concept]) => {
    const e = map[concept];
    const read = reading.meanings[key];
    return isMapped(e) && e.entityType !== "deals" && !!reading.fields[e.entityType]?.includes(e.id) && !(read?.field.id === e.id && read.entityType === e.entityType);
  });
}

/** Whether a customer field was counted against the companies these stages make won. */
const countedBy = (customer: Meaning, won: Meaning | undefined) => sameValues(customer.won?.by?.values ?? [], won?.values ?? []) && (!won?.values.length || customer.won?.by?.field === won.field.id);

/**
 * The stage corrections that give closed-won other deals than the customer field was counted against. They are saved
 * alone and the client is read again, so nobody approves a customer field on counts of the wrong companies.
 */
function recounts(lines: readonly Line[], corrections: Record<string, string>): Record<string, string> | null {
  const customer = lines.find((x) => x.key === "customer_value" && x.base?.yesNo && x.base.entityType === "companies")?.base;
  const typed = Object.entries(corrections).filter(([key]) => STAGE_KINDS.includes(key));
  if (!customer || !typed.length) return null;
  const won = (said: Array<[string, string]>) => approvedMeanings(lines, Object.fromEntries(said)).closed_won;
  if (countedBy(customer, won(typed))) return null;
  const before = won([])?.values ?? [];
  const first = typed.filter(([key, text]) => key === "closed_won" || !sameValues(won([[key, text]])?.values ?? [], before));
  if (!first.length) return null;
  // What is saved now is what was typed, never a recommended answer nobody has said yes to.
  if (!first.some(([key]) => key === "closed_won") && lines.some((x) => x.key === "closed_won" && x.ask)) throw new FactoryError("fields.closed_won has a question of its own: answer it in the same command, because who counts as a customer is compared with it");
  return Object.fromEntries(first);
}

/** The approved meanings with these corrections and nothing else of the page. A stage they take leaves the others. */
function withOnly(lines: readonly Line[], approved: Meanings, corrections: Record<string, string>): Meanings {
  const all = approvedMeanings(lines, corrections);
  const typed = Object.keys(corrections);
  const keys = new Set([...(typed.some((key) => STAGE_KINDS.includes(key)) ? ["closed_won"] : []), ...typed]);
  const saved = Object.entries(all).filter(([key]) => keys.has(key));
  const rest = Object.entries(approved).flatMap(([key, m]): Array<[string, Meaning]> => {
    if (keys.has(key)) return [];
    const taken = claimed(key, m, saved);
    const values = m.values.filter((v) => !taken.has(v));
    return taken.size && !values.length ? [] : [[key, { ...m, values }]];
  });
  return Object.fromEntries([...rest, ...saved]);
}

/** Which corrections the sheet hands over first, besides another field for a concept. */
function rereadsFor(shown: SheetSection, corrections: Record<string, string>): string[] {
  const lines = fieldLines(shown[MADE_FROM] as Source).filter((x) => shown.facts.some((y) => y.key === x.key));
  return Object.keys(recounts(lines, corrections) ?? {});
}

function fieldsSection(f: Factory, clientId: string): SheetSection | null {
  const source = readSource(f, clientId);
  const facts = fieldLines(source).map(({ ask, base: _, ...x }): SheetFact => (ask ? { ...x, ask: { question: ask.question, options: ask.options, ...(ask.recommended === undefined ? {} : { recommended: ask.recommended }) } } : x));
  return facts.length ? madeFrom({ id: "fields", title: "What the client's fields mean", facts, hash: factsHash(facts) }, source) : null;
}

/**
 * Which deals are new business, as the page has it now: what a person approved, or the guess a yes would save. Null when
 * nothing says. The ideal customer check counts by this and keeps no list of its own.
 */
export function newBusiness(f: Factory, clientId: string): Pick<Meaning, "entityType" | "field" | "values" | "seen"> | null {
  const line = fieldLines(readSource(f, clientId)).find((x) => x.key === "new_business");
  return line?.base ?? null;
}
/** Whether the deal types were ever read here. */
export const meaningsRead = (f: Factory, clientId: string): boolean => loadReading(f, clientId) !== null || loadMeanings(f, clientId) !== null;

/** What holds now about one line of the page, with who last changed it and when, where that is recorded. */
export interface InForce {
  says: string;
  by?: string;
  at?: string;
}

/** What `fields.yaml` says now about a concept, for the file plays read: the map wins over the page it was approved on. Null when it says nothing. */
export function conceptInForce(f: Factory, clientId: string, key: string): InForce | null {
  const e = loadFieldMap(f, clientId)[key];
  const { domain } = loadClient(f, clientId);
  return e ? { says: entrySays(key, e, domain ? [domain] : []), ...(e.by ? { by: clayText(e.by) } : {}), ...(e.at ? { at: clayText(e.at) } : {}) } : null;
}

/** What each field means for a play that started at `at`, in the values `meaningsSnapshot` gives it, and since which version it says so. */
export function meaningsInForce(f: Factory, clientId: string, at: string): Map<string, InForce> {
  const versions = loadFile(f, clientId)?.versions.filter((v) => v.at <= at) ?? [];
  const meanings = versions.length ? meaningsSnapshot(f, clientId, at)?.meanings ?? {} : {};
  return new Map(MEANING_KINDS.flatMap(({ key }): Array<[string, InForce]> => {
    if (!meanings[key]) return [];
    const said = versions.map((v) => (v.meanings[key] ? meaningSays(key, v.meanings[key]) : null));
    const says = said.at(-1)!;
    let first = said.length - 1;
    while (first > 0 && said[first - 1] === says) first--;
    const { by, at: since } = versions[first]!;
    return [[key, { says, by: clayText(by), at: since }]];
  }));
}

/** The name is the client's own text, and an older fields.yaml may hold it as it was typed. */
const entrySays = (key: string, e: FieldMap[string], own: readonly string[]): string => {
  const label = key.replaceAll("_", " ");
  return isMapped(e) ? `The ${label} field is the ${ONE[e.entityType]} field "${clayText(e.name, own) || clayText(e.id)}"${e.writable ? ", and plays may write it" : ""}.` : `The client has no ${label} field.`;
};

/** Whether a line of the approved page is about what a field's values mean (as opposed to which field holds something). */
export const isMeaning = (key: string): boolean => MEANING_KINDS.some((k) => k.key === key);

// ------------------------------------------------------------------ a person's yes

/** Salesforce's own ids of record types: 012, then 12 or 15 more letters and digits. */
export const isRecordType = (x: string): boolean => /^012[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(x.trim());
export const RECORD_TYPES = "Those are Salesforce record type ids. Their names are in Salesforce Setup, under Object Manager, Opportunity, Record Types: open one, and its id is in the page's address.";
/** The text with each record type id as Clay has it: Salesforce shows one with 15 characters in some places and 18 in others, and the first 15 name it. */
const withKnownIds = (text: string, seen: readonly SeenValue[]): string =>
  text.replace(/(?<![\p{L}\p{N}])012[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?(?![\p{L}\p{N}])/gu, (id) => (seen.some((v) => v.value === id) ? id : seen.find((v) => isRecordType(v.value) && v.value.trim().slice(0, 15) === id.slice(0, 15))?.value ?? id));

const plainValue = (s: string) => s.trim().replace(/^["'“”‘’]+|["'“”‘’.]+$/g, "").trim();

/** The values a text names, left to right: the longest that fits, in its exact capitals, else every one it equals but for capitals. */
function valuesIn(text: string, seen: readonly SeenValue[]): { values: Set<string>; rest: string } {
  const all = [...seen].sort((a, b) => b.value.length - a.value.length).map(({ value }) => ({ value, re: new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iuy") }));
  const values = new Set<string>();
  let rest = "";
  for (let i = 0; i < text.length; ) {
    const fits = all.flatMap(({ value, re }) => { re.lastIndex = i; const m = re.exec(text); return m ? [{ value, as: m[0] }] : []; });
    const longest = fits.filter((x) => x.as.length === fits[0]!.as.length);
    if (!longest.length) { rest += text[i++]; continue; }
    const exact = longest.filter((x) => x.value === x.as);
    for (const { value } of exact.length ? exact : longest) values.add(value);
    rest += "\u0000";
    i += longest[0]!.as.length;
  }
  return { values, rest };
}

/** A correction as the values it names: `Closed Won, Contract Signed`, `Stage: Closed Won`, or `none`. A word that names none of them is refused, never guessed at. */
function correctedMeaning(key: string, m: Meaning, typed: string): Meaning {
  const text = typed.trim();
  if (m.yesNo) {
    const said = /^(?:(yes|true|on)|(?:no|false|off)(?:,?\s+or\s+not\s+filled\s+in,?)?)(?:\s+means\s+(?:a\s+)?(.+))?$/i.exec(plainValue(text));
    const concept = MEANT_BY[key]!;
    if (!said || (said[2] && said[2].toLowerCase() !== labelIn(key).replace(/^a /, ""))) throw new FactoryError(`fields.${key}: say yes or no, whichever of the two means ${labelIn(key)} in "${m.field.name}". If that field is about something else, correct fields.${concept} to the right field, or to none.`);
    return { ...m, values: [said[1] ? "true" : "false"] };
  }
  if (/^none$/i.test(plainValue(text))) return { ...m, values: [] };
  const { values, rest } = valuesIn(withKnownIds(text.toLowerCase().startsWith(`${m.field.name.toLowerCase()}:`) ? text.slice(m.field.name.length + 1) : text, m.seen), m.seen);
  // Not every value was read: one in double quotes is taken exactly as typed, because that is a person naming it.
  const left = m.truncated ? rest.replace(/"([^"\u0000]+)"/g, (_, value: string) => { values.add(value); return "\u0000"; }) : rest;
  const unknown = left.split(/\u0000|[,;]|\b(?:or|and)\b/i).map(plainValue).filter(Boolean);
  if (!values.size || unknown.length) {
    const why = !unknown.length ? "name at least one value" : m.truncated ? `${quoted(unknown)} ${unknown.length === 1 ? "isn't" : "aren't"} among the values of "${m.field.name}" that were read; it holds more, so put one in double quotes to use it exactly as typed` : `"${m.field.name}" holds no value ${quoted(unknown)}`;
    throw new FactoryError(`fields.${key}: ${why}. It holds ${listed(m, 20)}. Give the values that count, separated by commas, or none.`);
  }
  return { ...m, values: [...m.seen.map((v) => v.value).filter((v) => values.has(v)), ...[...values].filter((v) => !m.seen.some((x) => x.value === v))] };
}

/** `people: Email Status` as the entity and the field: how a correction says which one, when two entities have the name. */
function fieldNamed(typed: string): { entity?: FieldEntity; value: string } {
  const m = /^\s*(companies|people|deals)\s*:\s*([\s\S]+)$/i.exec(typed);
  return m ? { entity: m[1]!.toLowerCase() as FieldEntity, value: plainValue(m[2]!) } : { value: plainValue(typed) };
}

/** What two versions must share for the second not to be a new one: also the workspace they were counted in. When it was read, and how many records, is no change; a stage kept as it was though every deal there was won or closed since is an answer, so nobody is asked again. */
const meant = (m: Meanings) => Object.entries(m).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.entityType, v.field.id, [...v.values].sort(), v.seen.map((x) => x.value).sort(), v.values.map((x) => [x, against(k, v, x)]).filter(([, x]) => x).sort(), v.workspace ?? null]);

/** Another field for one of these changes which values were read at all, so the page is read again before it is approved. */
const REFIELDS = Object.values(MEANT_BY);
/** And which deals are new business changes every count behind the ideal customer check. */
const REREADS = [...REFIELDS, "new_business"];

function acceptFields(f: Factory, clientId: string, corrections: Record<string, string>, by: string, page?: SheetSection): void {
  const section = page ?? fieldsSection(f, clientId);
  for (const key of Object.keys(corrections)) if (!section?.facts.some((x) => x.key === key)) throw new FactoryError(`the sheet has no fact fields.${key}`);
  if (!section) return;
  // What the page was made from, not what the files hold by now.
  const source = section[MADE_FROM] as Source;
  const lines = fieldLines(source).filter((x) => section.facts.some((y) => y.key === x.key));
  withClientLock(f, clientId, () => {
    // What has to be read again by is recorded alone: nothing else on the page is approved with it.
    const stages = recounts(lines, corrections);
    const reread = !!stages || Object.keys(corrections).some((k) => REREADS.includes(k));
    const first = { ...stages, ...(corrections.new_business === undefined ? {} : { new_business: corrections.new_business }) };
    const next = reread ? withOnly(lines, source.approved, first) : approvedMeanings(lines, corrections);
    for (const [key, typed] of Object.entries(corrections)) {
      if (isMeaning(key)) continue;
      const was = conceptFields(source)[key];
      const { entity, value } = fieldNamed(typed);
      decideField(f, clientId, {
        concept: key, value, by, ...(entity ? { entity } : {}),
        writable: isMapped(was) && was.writable && [was.name.toLowerCase(), was.id.toLowerCase()].includes(value.toLowerCase()),
        ambiguous: (entities) => `"${value}" is a field of ${entities.join(" and ")}; say which: ${entities.map((e) => `--correct "fields.${key}=${e}: ${value}"`).join(" or ")}`,
      });
    }
    if (reread && !Object.keys(first).length) return;
    // Only fields the page showed as there: one Clay no longer has is a gap on it, and stays undecided.
    if (!reread && existsSync(path(f, clientId, "fields.proposed.yaml"))) resolveFieldProposal(f, clientId, "accept", { shown: source.proposed, only: (concept) => lines.some((x) => x.key === concept && x.state !== "gap") });
    const file = loadFile(f, clientId);
    if (!Bun.deepEquals(meant(next), meant(file?.versions.at(-1)?.meanings ?? {}))) {
      const wrote = { versions: [...(file?.versions ?? []), { at: nowIso(), by, meanings: next }] };
      writeJson(path(f, clientId, MEANINGS_FILE), wrote);
      confirmSaved(clientId, MEANINGS_FILE, "the approved meanings", wrote, loadFile(f, clientId));
    }
  });
}

/** "As open", said of the stages nothing is known about: which meaning gets them. The bare word is that answer only where no stage is called so. */
function countedAs(typed: string, seen: readonly SeenValue[]): string | null {
  const m = /^(as\s+)?(?:(?:closed?[\s-]*)?(won|lost)|(open))$/i.exec(plainValue(typed));
  if (!m || (!m[1] && seen.some((v) => v.value.toLowerCase() === plainValue(typed).toLowerCase()))) return null;
  return m[3] ? "open_deal" : `closed_${m[2]!.toLowerCase()}`;
}

/** The meanings a yes to these lines saves, with what a person typed. A stage they give one meaning is taken out of the others. */
function approvedMeanings(lines: readonly Line[], corrections: Record<string, string>): Meanings {
  const said: Meanings = {};
  const kept: Meanings = {};
  const given: Array<{ to: string; base: Meaning; values: string[] }> = [];
  for (const { key, ask, base, state } of lines) {
    const typed = corrections[key]?.trim();
    if (!base) {
      if (typed !== undefined && isMeaning(key)) throw new FactoryError(`fields.${key}: nothing was read to take a value from. Read the client again first: gw client refresh <client>`);
      continue;
    }
    const as = key === "closed_unclear" && typed !== undefined ? countedAs(typed, base.seen) : null;
    // A question gw has no answer for saves nothing until a person picks one.
    if (ask && ask.recommended === undefined && typed === undefined) continue;
    const picked = ask ? (typed === undefined ? 0 : as ? ask.gives!.indexOf(as) : ask.options.indexOf(typed)) : -1;
    const to = picked >= 0 ? ask!.gives?.[picked] : as;
    if (to) {
      const values = picked >= 0 ? ask!.values[picked]! : base.values;
      given.push({ to, base, values });
      const rest = base.values.filter((v) => !values.includes(v));
      if (rest.length) kept[key] = { ...base, values: rest };
    } else if (picked >= 0) (typed === undefined ? kept : said)[key] = { ...base, values: ask!.values[picked]! };
    else if (typed !== undefined) said[key] = correctedMeaning(key, base, typed);
    else if (state !== "gap") kept[key] = base;
  }
  // "Count it as won" adds to what won means, whether that was typed too or is as the page had it. A stage named in
  // another line of the same yes stays there: the answer is about the rest.
  const named = Object.entries(said).filter(([key]) => STAGE_KINDS.includes(key) && key !== "closed_unclear");
  for (const { to, base, values: all } of given) {
    const values = all.filter((v) => !named.some(([key, m]) => key !== to && m.values.includes(v)));
    if (!values.length) continue;
    const m = said[to] ?? kept[to] ?? lines.find((x) => x.key === to)?.base ?? { ...base, values: [] };
    said[to] = { ...m, values: [...new Set([...m.values, ...values])] };
    delete kept[to];
  }
  const spoken = Object.entries(said);
  for (const [key, m] of spoken) {
    const [both] = claimed(key, m, spoken);
    if (both) throw new FactoryError(`"${both[0]}" can't be both ${[key, both[1]].sort((a, b) => STAGE_KINDS.indexOf(a) - STAGE_KINDS.indexOf(b)).map((k) => kindOf(k).label.toLowerCase()).join(" and ")}: name it in one of the two`);
  }
  // Naming some of the unclear stages, or none, says nothing about the others: they stay unclear.
  const unclear = lines.find((x) => x.key === "closed_unclear")?.base;
  if (said.closed_unclear && unclear) {
    const values = [...new Set([...unclear.values, ...said.closed_unclear.values])].filter((v) => !spoken.some(([key, m]) => key !== "closed_unclear" && STAGE_KINDS.includes(key) && m.values.includes(v)));
    if (values.length) said.closed_unclear = { ...said.closed_unclear, values };
    else delete said.closed_unclear;
  }
  for (const [key, m] of Object.entries(kept)) {
    const taken = claimed(key, m, spoken);
    if (taken.size === m.values.length && taken.size) delete kept[key];
    else if (taken.size) kept[key] = { ...m, values: m.values.filter((v) => !taken.has(v)) };
  }
  return { ...kept, ...said };
}

export const fieldsPart: ClientPart = { id: "fields", collect: collectFieldMeanings, section: fieldsSection, accept: acceptFields, rereads: REREADS, rereadsFor, stale: staleFields };
