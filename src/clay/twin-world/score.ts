import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

/** A targeted record: its id, a company's domain or a person's email; and, for routing, the CRM user id it went to. */
export type Targeted = number | string | { record: number | string; owner?: string | null };
interface Named { id: number; name: string }
export interface Score {
  idea: Idea;
  /** Every target reached, and nothing wrong. */
  pass: boolean;
  /** Of the records judged, the share that was right; of the targets, the share that was reached. */
  precision: number;
  recall: number;
  right: number;
  missed: Named[];
  wrong: (Named & { reason: string; why: string })[];
  /** Right records sent to the wrong owner. */
  misrouted: (Named & { sentTo: string | null; belongsTo: string | null })[];
  /** Records a sound play could include or leave out: not judged. */
  either: number;
  /** Given, but not in the workspace, as a net-new company is: not judged. */
  unknown: string[];
}

const nameOf = (r: TwinRecord) => String(r.fields.org_name ?? r.fields.email ?? `${r.fields.first_name} ${r.fields.last_name}`);

export function score(idea: Idea, targeted: readonly Targeted[], key = loadKey()): Score {
  const k = key.ideas[idea];
  const held = realisticWorld().records[k.entity];
  const byId = new Map(held.map((r) => [r.id, r]));
  const named = (id: number): Named => ({ id, name: nameOf(byId.get(id)!) });
  const excluded = new Map(Object.entries(k.exclude).flatMap(([reason, g]) => g.ids.map((id) => [id, { reason, why: g.why }] as const)));
  const either = new Set(Object.values(k.either).flatMap((g) => g.ids));
  const wanted = [...k.target.map((id) => [id]), ...k.oneOf];
  const listed = new Set([...wanted.flat(), ...excluded.keys(), ...either]);

  const field = k.entity === "people" ? "email" : "domain";
  /** A domain or an email can be on two records. It names one target, so the record the key lists stands for both. */
  const idOf = (record: number | string): number | undefined => {
    if (/^\d+$/.test(String(record))) return byId.has(Number(record)) ? Number(record) : undefined;
    const text = String(record).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    const hits = held.filter((r) => r.fields[field] === text);
    return (hits.find((r) => listed.has(r.id)) ?? hits[0])?.id;
  };

  const sent = new Map<number, string | null | undefined>();
  const unknown: string[] = [];
  for (const t of targeted) {
    const { record, owner } = typeof t === "object" ? t : { record: t, owner: undefined };
    const id = idOf(record);
    if (id === undefined) unknown.push(String(record));
    else sent.set(id, owner);
  }

  const wrong: Score["wrong"] = [];
  const missed: Named[] = [];
  const right: number[] = [];
  for (const ids of wanted) {
    const [first, ...more] = ids.filter((id) => sent.has(id));
    if (first === undefined) missed.push(named(ids[0]!));
    else right.push(first);
    for (const id of more) wrong.push({ ...named(id), reason: "duplicate", why: `The same ${k.entity === "people" ? "person" : "company"} as ${first}, targeted twice` });
  }
  for (const id of sent.keys()) {
    if (excluded.has(id)) wrong.push({ ...named(id), ...excluded.get(id)! });
    else if (!listed.has(id)) wrong.push({ ...named(id), reason: "unrelated", why: "Nothing about it meets the idea" });
  }
  const misrouted = right.flatMap((id) => {
    const [sentTo, belongsTo] = [sent.get(id), k.owners?.[id]];
    return sentTo === undefined || belongsTo === undefined || sentTo === belongsTo ? [] : [{ ...named(id), sentTo, belongsTo }];
  });
  const judged = right.length + wrong.length;
  return {
    idea, pass: !missed.length && !wrong.length && !misrouted.length, precision: judged ? right.length / judged : 0, recall: right.length / wanted.length,
    right: right.length, missed, wrong, misrouted, either: [...sent.keys()].filter((id) => either.has(id)).length, unknown,
  };
}

/**
 * The records a play's plan points it at: the members of its source audiences without those of its suppression ones,
 * read from the twin as they stand. What the workflow itself then drops is not in them.
 */
export function playRecords(f: Factory, ref: PlayRef): number[] {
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
