import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Factory, loadClient, PACKAGE_ROOT } from "../../core/factory.ts";
import { readJson } from "../../core/fsutil.ts";
import { type PlayRef, playDir } from "../../core/play.ts";
import { Prereqs, SetupRecord } from "../../core/schemas.ts";
import { clayx } from "../clayx.ts";
import type { EntityType, TwinRecord } from "../twin-records.ts";
import { domainsOf, hostOf, siteOf } from "./hosts.ts";
import { realisticWorld } from "./index.ts";
import type { AnswerKey, Idea } from "./key.ts";

/** Compares the records a play targeted on the realistic workspace with the checked-in answer key. */

export const KEY_PATH = join(PACKAGE_ROOT, "fixtures", "twin", "realistic", "answer-key.json");
export const loadKey = (): AnswerKey => JSON.parse(readFileSync(KEY_PATH, "utf8")) as AnswerKey;

/**
 * One row a play sent: a record's id, a company's domain or a person's email, and the rep it went to: a Salesforce user id
 * (18 characters, or its first 15) or a HubSpot owner id; null for the fallback, when the one it should go to left or is missing.
 * `seed`, for a lookalike: the won customer whose owner it went to, by record id or domain.
 */
const Id = z.union([z.number(), z.string()]);
const Row = z.union([z.number(), z.string(), z.strictObject({ record: Id, owner: Id.nullable().optional(), seed: Id.nullable().optional() })]);
export type Targeted = z.infer<typeof Row>;
/** The rows of a records file; throws when it isn't a list of them. */
export function parseRecords(text: string): Targeted[] {
  const rows = z.array(Row).safeParse(JSON.parse(text));
  if (!rows.success) throw new Error(`the records must be a JSON list of ids, domains or emails, or {"record": …, "owner": "<Salesforce user id or HubSpot owner id>" or null, "seed": <for a lookalike, the won customer it came from>}: ${z.prettifyError(rows.error)}`);
  return rows.data;
}

interface Named { id?: number; name: string }
interface Mistake extends Named { reason: string; why: string }
type Rep = AnswerKey["reps"][number];
export interface Score {
  idea: Idea;
  /** Every target reached once, nothing wrong or unknown, and every row with a rep the idea allows. */
  pass: boolean;
  /** The same without the reps: true with `pass` false means the right records, and routing wrong or not checked. */
  recordsRight: boolean;
  /** Of the rows judged, the share that was right; of the targets, the share that was reached. */
  precision: number;
  recall: number;
  right: number;
  missed: Named[];
  /** Rows that should not be there: excluded or unrelated records, ids the workspace doesn't hold, and every repeat. */
  wrong: Mistake[];
  /** Rows sent to a rep who can't have them (one who left, one the CRM doesn't hold, or not the one the idea names), or from a seed they can't be from. */
  misrouted: (Named & { sentTo: string | null; why: string })[];
  /** Where the idea asks for a rep, the rows that don't say which. Not a pass. */
  unrouted: Named[];
  /** Records a sound play could include or leave out: not judged, but for the rep they went to. */
  either: number;
  /** Emails and domains the workspace doesn't hold. Nothing says they are right, so they stop a pass. */
  unknown: string[];
  /** For lookalikes: companies the workspace doesn't hold, which a play that searches for new ones should find. Not judged. */
  netNew: string[];
  /** Rows that went to the fallback and may, as far as they say: `notes` tells which of them could be checked. */
  fallback: number;
  /** What this score could not check, and how it judged the rows that went to the fallback. */
  notes: string[];
}

const nameOf = (r: TwinRecord) => String(r.fields.org_name ?? r.fields.email ?? `${r.fields.first_name} ${r.fields.last_name}`);
/** The ideas that ask for a rep on every row. In the others a row may name one, who must then be able to take it. */
const ROUTED: readonly Idea[] = ["lookalikes", "inbound-routing"];

/** The rep an id names, in any of the forms a play may hold it. */
const repOf = (id: string | null, reps: readonly Rep[]) => reps.find((r) => id !== null && [r.id, r.id.slice(0, 15), r.hubspotId].includes(id));
const isAE = (rep: Rep | undefined) => !!rep?.title.includes("Account Executive");
/** Why a rep can take nothing at all. */
const unable = (id: string | null, rep: Rep | undefined) => (id === null ? undefined : !rep ? "The CRM holds no rep with this id" : rep.active ? undefined : `${rep.name} has left`);

/**
 * Why a rep can't have a row; undefined when they can. `belongsTo` is the owner the key gives the record, if it gives one,
 * and `fallback` whether the row went to the fallback: nobody (null), or the person `--fallback` names.
 */
function misroute(idea: Idea, sentTo: string | null, reps: readonly Rep[], fallback: boolean, belongsTo: string | null | undefined, customer: boolean): string | undefined {
  const rep = repOf(sentTo, reps);
  const no = unable(sentTo, rep);
  if (no) return no;
  // Whether a lookalike belongs with the fallback is judged from its seed (misseeded), or over all the rows that name none (fallbackLimit).
  if (idea === "lookalikes") return isAE(rep) || fallback ? undefined : `The idea routes to AEs, and ${rep!.name} is a ${rep!.title}`;
  if (belongsTo === null && fallback) return undefined;
  // The key has an owner for every inbound lead it lists. A customer's may also go to customer success.
  if (belongsTo === undefined || (rep?.id ?? null) === belongsTo || (customer && rep?.title.includes("Customer Success"))) return undefined;
  return belongsTo === null ? "Nobody active owns the account, so this goes to the fallback" : `The account belongs to ${reps.find((r) => r.id === belongsTo)!.name}`;
}

/** The records an id or a domain names, with every other record of the same company. */
function companiesAt(named: number | string, held: readonly TwinRecord[]): TwinRecord[] {
  const text = String(named).trim().toLowerCase();
  const byId = /^\d+$/.test(text) ? held.filter((r) => r.id === Number(text)) : [];
  const domain = byId.length ? byId[0]!.fields.domain : domainsOf(hostOf(text) ?? "").find((d) => held.some((r) => r.fields.domain === d));
  return domain ? held.filter((r) => r.fields.domain === domain) : byId;
}
const industryOf = (records: readonly TwinRecord[]) => records.map((r) => r.fields.industry).find((i) => typeof i === "string" && i);

/** The won customer a lookalike's `seed` names, when lookalikes start from it. */
interface Seed { id: number; name: string; owner: string | null; industry: unknown }
function seedOf(named: number | string, seedOwners: Record<string, string | null>, held: readonly TwinRecord[]): Seed | undefined {
  const records = companiesAt(named, held);
  const it = records.find((r) => r.id in seedOwners);
  return it && { id: it.id, name: nameOf(it), owner: seedOwners[it.id]!, industry: industryOf(records) };
}

/**
 * Why a lookalike can't have come from the seed it names and gone to `rep`; undefined when it can. Plays match on size, on
 * country or on neither, but always on industry, so that is what the two must share; a company whose industry the workspace
 * doesn't hold can't be checked. It goes to the seed's owner. Where they left, it goes to the person named as the
 * fallback, or with none named to nobody or to any Account Executive.
 */
function misseeded(named: number | string, seed: Seed | undefined, industry: unknown, rep: Rep | undefined, reps: readonly Rep[], fallback: { named: Rep | undefined; used: boolean }): string | undefined {
  if (!seed) return `It names ${JSON.stringify(named)} as the won customer it came from, and lookalikes start from no such customer`;
  if (industry !== undefined && industry !== seed.industry) return `It names ${seed.name} as the won customer it came from. That one is in ${seed.industry}, and this company is in ${industry}`;
  if (seed.owner !== null) return rep?.id === seed.owner ? undefined : `It came from ${seed.name}, whose owner is ${reps.find((r) => r.id === seed.owner)!.name}`;
  return fallback.used || !fallback.named ? undefined : `It came from ${seed.name}, whose owner left or is missing, so it goes to the fallback, ${fallback.named.name}`;
}

/**
 * How many of `rows` lookalikes that name no seed the fallback may have before this can't tell a right play from one that
 * sends it everything, and why. A share: that of the seeds whose owner left or is missing (and of the fallback's own, when
 * they are an AE), and half as much again, because matching gives some seeds more companies than others. A right play can
 * go over it, so going over is no mistake. Never every row, while a seed has another owner.
 */
function fallbackLimit(seedOwners: Record<string, string | null>, fallback: Rep | undefined): { most: (rows: number) => number; why: string } {
  const owners = Object.values(seedOwners);
  const theirs = owners.filter((o) => o === null || o === fallback?.id).length;
  const most = (rows: number) => Math.max(0, Math.min(rows - 1, Math.floor((rows * theirs * 1.5) / owners.length)));
  const own = isAE(fallback) ? `, or is ${fallback!.name}` : "";
  return { most, why: `${theirs} of the ${owners.length} won customers the lookalikes start from have an owner who left or is missing${own}. Without seeds this accepts at most that share and half as much again` };
}

/** `fallback`: the rep a play sends a row to when nobody can own it, if it names one. Null in a row means them too. */
export function score(idea: Idea, rows: readonly Targeted[], { key = loadKey(), fallback }: { key?: AnswerKey; fallback?: string } = {}): Score {
  const k = key.ideas[idea];
  const { records } = realisticWorld();
  const held = records[k.entity];
  const [one, field] = k.entity === "people" ? ["person", "email"] : ["company", "domain"];
  const byId = new Map(held.map((r) => [r.id, r]));
  const named = (id: number) => ({ id, name: nameOf(byId.get(id)!) });
  const excluded = new Map(Object.entries(k.exclude).flatMap(([reason, g]) => g.ids.map((id) => [id, { reason, why: g.why }] as const)));
  const either = new Set(Object.values(k.either).flatMap((g) => g.ids));
  const wanted = [...k.target.map((id) => [id]), ...k.oneOf];
  const targets = new Set(wanted.flat());
  const listed = new Set([...targets, ...excluded.keys(), ...either]);

  const result: Score = { idea, pass: false, recordsRight: false, precision: 0, recall: 0, right: 0, missed: [], wrong: [], misrouted: [], unrouted: [], either: 0, unknown: [], netNew: [], fallback: 0, notes: [] };
  /** Who has been reached, by email or domain where there is one, so a second record of a person or company is a repeat. */
  const reached = new Set<string>();
  const right = new Set<number>();
  const substitute = fallback === undefined ? undefined : repOf(fallback, key.reps);
  const badFallback = fallback === undefined ? undefined : unable(fallback, substitute);
  if (badFallback) result.misrouted.push({ name: "the fallback", sentTo: fallback!, why: badFallback });
  /** Lookalikes that name no seed, and those of them that went to the fallback. */
  const unseeded: Named[] = [];
  const fellBack: Named[] = [];
  /** How many rows went to the fallback from each seed whose owner left, and the rows whose match with their seed can't be checked. */
  const orphans = new Map<string, number>();
  let unmatched = 0;
  let standing = 0;
  /** Too many rows without a seed went to the fallback to say whether that is right. */
  let unsure = false;
  for (const row of rows) {
    const { record, owner, seed: from } = typeof row === "object" ? row : { record: row, owner: undefined, seed: undefined };
    const text = String(record).trim().toLowerCase();
    const numeric = typeof record === "number" || /^-?\d+$/.test(text);
    const host = k.entity === "companies" && !numeric ? hostOf(text) : null;
    // A host under a domain the workspace holds is that company. Two records can share an email or a domain: the listed one stands for both.
    const domain = host ? domainsOf(host).find((d) => held.some((r) => r.fields.domain === d)) : text;
    const hits = numeric ? [byId.get(Number(record))].filter((r) => r !== undefined) : held.filter((r) => r.fields[field!] === domain);
    const id = (hits.find((r) => listed.has(r.id)) ?? hits[0])?.id;
    const site = host && siteOf(host);
    const who = id === undefined ? (site ?? text) : String(byId.get(id)!.fields[field!] ?? `record ${id}`);
    const again = reached.has(who);
    reached.add(who);
    const it: Named = id === undefined ? { name: String(record) } : named(id);
    if (id === undefined && numeric) {
      const kind = k.entity === "people" ? "companies" : "people";
      result.wrong.push({ name: text, reason: "not_in_workspace", why: `The workspace holds no ${one} with this id${records[kind].some((r) => r.id === Number(record)) ? `: it is one of its ${kind}` : ""}` });
      continue;
    }
    if (id !== undefined && excluded.has(id)) {
      result.wrong.push({ ...it, ...excluded.get(id)! });
      continue;
    }
    if (again) {
      result.wrong.push({ ...it, reason: "repeated", why: `This ${one} is already in the list, on this record or another with the same ${field}${id === undefined && site ? ` (${site})` : ""}` });
      continue;
    }
    if (id === undefined && !(idea === "lookalikes" && site)) {
      result.unknown.push(String(record));
      continue;
    }
    if (id === undefined) result.netNew.push(String(record));
    else if (either.has(id)) result.either++;
    else if (targets.has(id)) right.add(id);
    else {
      result.wrong.push({ ...it, reason: "unrelated", why: "Nothing about it meets the idea" });
      continue;
    }
    // Every row that may stand, judged or not, has to have gone to someone who can take it.
    standing++;
    const seeded = !!k.seedOwners && from !== undefined && from !== null && String(from).trim() !== "";
    if (!seeded) unseeded.push(it);
    const sentTo = owner === undefined || owner === null ? owner : String(owner).trim() || undefined;
    if (sentTo === undefined) {
      if (ROUTED.includes(idea)) result.unrouted.push(it);
      continue;
    }
    // Where the idea asks for no rep, a row without one is fine.
    if (sentTo === null && !ROUTED.includes(idea)) continue;
    const to = sentTo === null ? (fallback ?? null) : sentTo;
    const toFallback = sentTo === null || (!!substitute && repOf(sentTo, key.reps) === substitute);
    const belongsTo = id === undefined ? undefined : k.owners?.[id];
    const seed = seeded ? seedOf(from!, k.seedOwners!, held) : undefined;
    const industry = seeded && id !== undefined ? industryOf(companiesAt(id, held)) : undefined;
    const why = misroute(idea, to, key.reps, toFallback, belongsTo, id !== undefined && either.has(id))
      ?? (seeded ? misseeded(from!, seed, industry, repOf(to, key.reps), key.reps, { named: substitute, used: toFallback }) : undefined);
    if (why) {
      result.misrouted.push({ ...it, sentTo, why });
      continue;
    }
    if (seed && industry === undefined) unmatched++;
    // Only what nobody else owns: the person named as the fallback may own accounts too.
    if (!toFallback || (seed ? seed.owner !== null : idea !== "lookalikes" && belongsTo !== null)) continue;
    result.fallback++;
    if (seed) orphans.set(`${seed.name} (${seed.id})`, (orphans.get(`${seed.name} (${seed.id})`) ?? 0) + 1);
    else fellBack.push(it);
  }
  if (result.fallback) {
    const to = `${result.fallback} of the ${standing} rows went to the fallback${substitute ? `, ${substitute.name}` : ""}`;
    if (!k.seedOwners) result.notes.push(`${to}. Nobody active owns their accounts`);
    if (orphans.size) result.notes.push(`${to}. By the seeds they name, ${[...orphans.values()].reduce((a, b) => a + b)} came from won customers whose owner left or is missing: ${[...orphans].map(([name, n]) => `${n} from ${name}`).join(", ")}. This checks that each is in its seed's industry, not that the play had no closer one`);
    if (k.seedOwners && fellBack.length) {
      const { most, why } = fallbackLimit(k.seedOwners, substitute);
      // The targets are held to it alone too, or enough other rows would hide that all of them went there.
      const targeted = (all: Named[]) => all.filter((x) => x.id !== undefined && right.has(x.id));
      const groups = [{ what: "rows", went: fellBack, of: unseeded }, { what: "targets", went: targeted(fellBack), of: targeted(unseeded) }].map((g) => ({ ...g, most: most(g.of.length) }));
      const over = groups.find((g) => g.went.length > g.most);
      unsure = !!over;
      result.notes.push(`${fellBack.length} of the ${unseeded.length} rows that name no seed went to the fallback${substitute ? `, ${substitute.name}` : ""}${isAE(substitute) ? ", their own accounts included" : ""}. ${why}: ${groups.map((g) => `${g.most} of these ${g.of.length} ${g.what}`).join(", and ")}. ${over ? `${over.went.length} of the ${over.what} did, which can be right or wrong: this score can't tell, so it is not a pass. Give each row the won customer it came from, as "seed": <its record id or domain>` : "Within that, a company whose own seed has an active owner can't be told from one whose owner left"}`);
    }
  }
  if (unmatched) result.notes.push(`${unmatched} of the rows name a seed that could not be compared with the company, whose industry the workspace doesn't hold`);
  result.missed = wanted.filter((ids) => !ids.some((id) => right.has(id))).map((ids) => named(ids[0]!));
  result.right = right.size;
  const judged = right.size + result.wrong.length;
  result.precision = judged ? right.size / judged : 0;
  result.recall = right.size / wanted.length;
  result.recordsRight = ![result.missed, result.wrong, result.unknown].some((x) => x.length);
  result.pass = result.recordsRight && !result.misrouted.length && !result.unrouted.length && !unsure;
  if (result.unrouted.length) {
    result.notes.push(`Routing was not checked for ${result.unrouted.length} of the rows, so this is not a pass: the idea sends each ${one} to a rep, and they don't say who. Give each row's owner with --records <file.json>`);
  }
  return result;
}

/** Scores a play from its folder, and says what its folder can't show. */
export function scorePlay(idea: Idea, f: Factory, ref: PlayRef, fallback?: string): Score {
  if (idea === "lookalikes") throw new Error("a lookalikes play's saved audience is the won customers it starts from, not the companies it finds. Give what it found with --records <file.json>");
  const s = score(idea, playRecords(f, ref), { fallback });
  s.notes.push("This reads who enters the workflow, not what the workflow then drops. A play that removes duplicates or exclusions in a step after its trigger can be right and still fail here: look at `wrong`, and score what it reached with --records <file.json>");
  return s;
}

/**
 * The records a play's plan points it at: the members of its source audiences without those of its suppression ones,
 * read from the twin as they stand. What the workflow itself then drops is not in them.
 */
function playRecords(f: Factory, ref: PlayRef): number[] {
  const dir = playDir(f, ref);
  if (f.config.clay !== "twin") throw new Error("only a play on simulated Clay can be scored: factory.yaml says clay: live");
  if (!existsSync(join(dir, "setup.json"))) throw new Error(`${ref.client}/${ref.id} has no setup.json: its audiences are saved when Gate A is approved`);
  const setup = readJson(join(dir, "setup.json"), SetupRecord);
  const { audiences } = readJson(join(dir, "prereqs.json"), Prereqs);
  const client = loadClient(f, ref.client);
  const clay = <T>(...args: string[]): T => {
    const r = clayx(args, { factory: f, client, stage: "human", mode: "twin" });
    if (r.exitCode !== 0) throw new Error(`simulated Clay could not answer \`${args.join(" ")}\`: ${r.stderr.trim()}`);
    return r.json as T;
  };
  const known = realisticWorld().records.companies[0]!.id;
  if (!clay<{ data: unknown[] }>("audiences", "records", "get", "--entity-type", "companies", "--ids", String(known)).data.length) {
    throw new Error(`${ref.client}'s simulated workspace is not the realistic one, so the key says nothing about it. Set GW_TWIN_WORKSPACE=realistic before the client first signs in`);
  }
  const members = (id: string, entity: EntityType): number[] => {
    const ids: number[] = [];
    for (let cursor: string | undefined, first = true; first || cursor; first = false) {
      const page = clay<{ data: number[]; cursor?: string }>("audiences", "records", "search-ids", "--entity-type", entity, "--audience-id", id, "--limit", "10000", ...(cursor ? ["--cursor", cursor] : []));
      ids.push(...page.data);
      cursor = page.cursor;
    }
    return ids;
  };
  const read = (role: string) => audiences.filter((a) => a.role === role).flatMap((a) => {
    const id = a.id ?? setup.audiences[a.name];
    if (!id) throw new Error(`setup.json holds no id for the audience "${a.name}"`);
    return members(id, a.entityType);
  });
  const source = read("source");
  if (!source.length) throw new Error(`${ref.client}/${ref.id} plans no source audience with members. Give the records it reached with --records`);
  const suppressed = new Set(read("suppression"));
  return [...new Set(source)].filter((id) => !suppressed.has(id));
}
