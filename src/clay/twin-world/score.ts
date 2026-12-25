import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Factory, loadClient, PACKAGE_ROOT } from "../../core/factory.ts";
import { readJson } from "../../core/fsutil.ts";
import { type PlayRef, playDir } from "../../core/play.ts";
import { Prereqs, SetupRecord } from "../../core/schemas.ts";
import { clayx } from "../clayx.ts";
import type { EntityType, TwinRecord } from "../twin-records.ts";
import { realisticWorld } from "./index.ts";
import type { AnswerKey, Idea } from "./key.ts";

/** Compares the records a play targeted on the realistic workspace with the checked-in answer key. */

export const KEY_PATH = join(PACKAGE_ROOT, "fixtures", "twin", "realistic", "answer-key.json");
export const loadKey = (): AnswerKey => JSON.parse(readFileSync(KEY_PATH, "utf8")) as AnswerKey;

/**
 * One row a play sent: a record's id, a company's domain or a person's email, and for routing the CRM user id it went to
 * (null for the fallback, when nobody can own it).
 */
const Row = z.union([z.number(), z.string(), z.strictObject({ record: z.union([z.number(), z.string()]), owner: z.string().nullable().optional() })]);
export type Targeted = z.infer<typeof Row>;
/** The rows of a records file; throws when it isn't a list of them. */
export function parseRecords(text: string): Targeted[] {
  const rows = z.array(Row).safeParse(JSON.parse(text));
  if (!rows.success) throw new Error(`the records must be a JSON list of ids, domains or emails, or {"record": …, "owner": "<CRM user id>" or null}: ${z.prettifyError(rows.error)}`);
  return rows.data;
}

interface Named { id: number; name: string }
interface Mistake { id?: number; name: string; reason: string; why: string }
export interface Score {
  idea: Idea;
  /** Every target reached once, nothing wrong or unknown, and for routing every one sent to its owner. */
  pass: boolean;
  /** Of the rows judged, the share that was right; of the targets, the share that was reached. */
  precision: number;
  recall: number;
  right: number;
  missed: Named[];
  /** Rows that should not be there: excluded or unrelated records, ids the workspace doesn't hold, and every repeat. */
  wrong: Mistake[];
  /** For routing: right records with the wrong owner, and ones whose owner wasn't given, which is not a pass. */
  misrouted: (Named & { sentTo: string | null; belongsTo: string | null })[];
  unrouted: Named[];
  /** Records a sound play could include or leave out: not judged. */
  either: number;
  /** Emails and domains the workspace doesn't hold. Nothing says they are right, so they stop a pass. */
  unknown: string[];
  /** For lookalikes: companies the workspace doesn't hold, which a play that searches for new ones should find. Not judged. */
  netNew: string[];
}

const nameOf = (r: TwinRecord) => String(r.fields.org_name ?? r.fields.email ?? `${r.fields.first_name} ${r.fields.last_name}`);
const DOMAIN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

export function score(idea: Idea, rows: readonly Targeted[], key = loadKey()): Score {
  const k = key.ideas[idea];
  const { records } = realisticWorld();
  const held = records[k.entity];
  const [one, field] = k.entity === "people" ? ["person", "email"] : ["company", "domain"];
  const byId = new Map(held.map((r) => [r.id, r]));
  const named = (id: number): Named => ({ id, name: nameOf(byId.get(id)!) });
  const excluded = new Map(Object.entries(k.exclude).flatMap(([reason, g]) => g.ids.map((id) => [id, { reason, why: g.why }] as const)));
  const either = new Set(Object.values(k.either).flatMap((g) => g.ids));
  const wanted = [...k.target.map((id) => [id]), ...k.oneOf];
  const targets = new Set(wanted.flat());
  const listed = new Set([...targets, ...excluded.keys(), ...either]);

  const result: Score = { idea, pass: false, precision: 0, recall: 0, right: 0, missed: [], wrong: [], misrouted: [], unrouted: [], either: 0, unknown: [], netNew: [] };
  /** Who has been reached, by email or domain where there is one, so a second record of a person or company is a repeat. */
  const reached = new Set<string>();
  const right = new Set<number>();
  for (const row of rows) {
    const { record, owner } = typeof row === "object" ? row : { record: row, owner: undefined };
    const text = String(record).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    const numeric = typeof record === "number" || /^-?\d+$/.test(text);
    // An email or a domain can be on two records: the one the key lists stands for both.
    const hits = numeric ? [byId.get(Number(record))].filter((r) => r !== undefined) : held.filter((r) => r.fields[field!] === text);
    const id = (hits.find((r) => listed.has(r.id)) ?? hits[0])?.id;
    const who = id === undefined ? text : String(byId.get(id)!.fields[field!] ?? `record ${id}`);
    const again = reached.has(who);
    reached.add(who);
    if (id === undefined && numeric) {
      const kind = k.entity === "people" ? "companies" : "people";
      result.wrong.push({ name: text, reason: "not_in_workspace", why: `The workspace holds no ${one} with this id${records[kind].some((r) => r.id === Number(record)) ? `: it is one of its ${kind}` : ""}` });
    } else if (id !== undefined && excluded.has(id)) result.wrong.push({ ...named(id), ...excluded.get(id)! });
    else if (again) result.wrong.push({ ...(id === undefined ? { name: text } : named(id)), reason: "repeated", why: `This ${one} is already in the list, on this record or another with the same ${field}` });
    else if (id === undefined) (idea === "lookalikes" && DOMAIN.test(text) ? result.netNew : result.unknown).push(String(record));
    else if (either.has(id)) result.either++;
    else if (!targets.has(id)) result.wrong.push({ ...named(id), reason: "unrelated", why: "Nothing about it meets the idea" });
    else {
      right.add(id);
      const belongsTo = k.owners?.[id];
      if (belongsTo === undefined) continue;
      if (owner === undefined) result.unrouted.push(named(id));
      else if (owner !== belongsTo) result.misrouted.push({ ...named(id), sentTo: owner, belongsTo });
    }
  }
  result.missed = wanted.filter((ids) => !ids.some((id) => right.has(id))).map((ids) => named(ids[0]!));
  result.right = right.size;
  const judged = right.size + result.wrong.length;
  result.precision = judged ? right.size / judged : 0;
  result.recall = right.size / wanted.length;
  result.pass = ![result.missed, result.wrong, result.misrouted, result.unrouted, result.unknown].some((x) => x.length);
  return result;
}

/** Scores a play from its folder, and says what its folder can't show. */
export function scorePlay(idea: Idea, f: Factory, ref: PlayRef): Score & { notChecked?: string } {
  if (idea === "lookalikes") throw new Error("a lookalikes play's saved audience is the won customers it starts from, not the companies it finds. Give what it found with --records <file.json>");
  const s = score(idea, playRecords(f, ref));
  return s.unrouted.length ? { ...s, notChecked: "Routing: a play's folder does not say who got each person, so this can't pass. Give each person's owner with --records <file.json>" } : s;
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
