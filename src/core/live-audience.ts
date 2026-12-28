import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { utc } from "./cuts.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { hideFilter, sameAsKept } from "./kept-filter.ts";
import { goLiveEdits, goLiveTriggers, type Read, readDraft, signedTriggerNames, triggerAudience } from "./golive.ts";
import { playDir, type PlayRef } from "./play.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { shownSnapshot } from "./snapshot.ts";

/**
 * The audience a workflow actually runs on, read from Clay: each trigger's saved audience (`audiences get`) and
 * its member count (`audiences records search-count`), next to the audience the plan named. A person can rename
 * or re-cut an audience after Plan, so the plan's text is not evidence of what runs. The engine reads it when
 * the play reaches Gate B (the triggers as they will go live, golive.md applied) and again before Document
 * writes the operator docs (the published workflow's triggers), and records it in audience-live.json.
 */

export const LIVE_AUDIENCE_FILE = "audience-live.json";

const LiveAudience = z.object({
  triggerId: z.string(),
  triggerType: z.string(),
  audienceId: z.string(),
  /** Null when Clay has no audience with this id. */
  name: z.string().nullable(),
  entityType: z.string().nullable(),
  filter: z.unknown(),
  /** The filter as one line of canonical JSON: what the operator docs copy. */
  filterText: z.string().nullable(),
  count: z.number().nullable(),
  /** The audience as the plan named it: prereqs.json's name (new cuts) or an existing audience the plan reuses. */
  plan: z.object({ origin: z.enum(["new", "existing"]), name: z.string().nullable() }).nullable(),
  /** Where the live audience differs from the plan's. Empty when they match. */
  mismatches: z.array(z.string()),
});
export type LiveAudience = z.infer<typeof LiveAudience>;

const LiveAudienceRecord = z.object({
  checkedAt: z.string(),
  /** Gate B reads the triggers as they will go live; Document reads the published workflow. */
  at: z.enum(["gate_b", "document"]),
  workflowId: z.string(),
  audiences: z.array(LiveAudience),
  /** Why Clay couldn't be read; the audiences are then unknown, not matching. */
  error: z.string().optional(),
});
export type LiveAudienceRecord = z.infer<typeof LiveAudienceRecord>;

interface PlanAudience {
  origin: "new" | "existing";
  name: string | null;
  /** The filter Clay saved at Gate A (setup.json), for new cuts, and its keyed hash when it hides opt-outs. */
  filter?: unknown;
  filterHash?: string;
}

/** Every audience the plan names, by id: the cuts Gate A created (named as prereqs.json wrote them) and the existing audiences it reuses. */
function planAudiences(f: Factory, ref: PlayRef): Map<string, PlanAudience> {
  const out = new Map<string, PlanAudience>();
  const setup = loadSetup(f, ref);
  if (!setup) return out;
  let prereqs: ReturnType<typeof loadPrereqs> = null;
  try {
    prereqs = loadPrereqs(playDir(f, ref));
  } catch {
    // An unreadable prereqs.json only costs the plan's name: the id and Gate A's filter still compare.
  }
  for (const [key, id] of Object.entries(setup.audiences)) {
    const planned = prereqs?.audiences.find((a) => a.name === key || `${a.entityType}:${a.name}` === key);
    out.set(id, { origin: planned?.id ? "existing" : "new", name: planned?.name ?? key, filter: setup.audienceFilters[key], filterHash: setup.audienceFilterHashes?.[key] });
  }
  for (const id of setup.existingAudiences) if (!out.has(id)) out.set(id, { origin: "existing", name: null });
  return out;
}

const quote = (s: string) => JSON.stringify(s);

function compare(root: string, live: { audienceId: string; name: string | null; filter: unknown }, plan: PlanAudience | undefined): string[] {
  if (live.name === null) return [`audience ${live.audienceId} no longer exists in Clay${plan?.name ? ` (the plan named it ${quote(plan.name)})` : ""}`];
  if (!plan) return [`runs on audience ${quote(live.name)} (${live.audienceId}), which the plan doesn't name`];
  const out: string[] = [];
  if (plan.name !== null && plan.name !== live.name) out.push(`audience changed since Plan: ${quote(plan.name)} → ${quote(live.name)} (${live.audienceId})`);
  if (plan.filter !== undefined && !sameAsKept(root, { shown: plan.filter, hash: plan.filterHash }, live.filter)) out.push(`audience ${quote(live.name)} (${live.audienceId}) changed since Plan: its filter is not the cut Gate A saved`);
  return out;
}

function errorCode(stderr: string): string | null {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error?: { code?: string } }).error?.code ?? null;
  } catch {
    return null;
  }
}

/** Read each trigger's audience and its count, and compare it with the plan's. A string is why Clay couldn't be read. */
function readAudiences(f: Factory, ref: PlayRef, read: Read, triggers: Array<{ id: string; type: string; settings: Record<string, unknown> }>): LiveAudience[] | string {
  const plan = planAudiences(f, ref);
  const out: LiveAudience[] = [];
  for (const t of triggers) {
    const audienceId = triggerAudience(t.settings);
    if (!audienceId) continue;
    const got = read(["audiences", "get", audienceId]);
    if (got.exitCode !== 0 && errorCode(got.stderr) !== "not_found") return `cannot read audience ${audienceId} (audiences get exit ${got.exitCode})`;
    const body = got.exitCode === 0 ? (got.json as { name?: unknown; entityType?: unknown; filter?: unknown } | undefined) : undefined;
    const name = typeof body?.name === "string" ? body.name : null;
    const entityType = typeof body?.entityType === "string" ? body.entityType : null;
    let count: number | null = null;
    if (name !== null && entityType) {
      const c = read(["audiences", "records", "search-count", "--entity-type", entityType, "--audience-id", audienceId]);
      if (c.exitCode !== 0) return `cannot count audience ${audienceId} (search-count exit ${c.exitCode})`;
      const n = (c.json as { count?: unknown } | undefined)?.count;
      count = typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    const planned = plan.get(audienceId);
    const live = { audienceId, name, filter: body?.filter ?? null };
    const shownFilter = hideFilter(live.filter, f.root);
    out.push({
      triggerId: t.id,
      triggerType: t.type,
      audienceId,
      name,
      entityType,
      // Committed, and copied into the operator docs: opt-outs and contacts in it are counted, not listed.
      filter: shownFilter,
      filterText: live.filter === null ? null : canonical(shownFilter),
      count,
      plan: planned ? { origin: planned.origin, name: planned.name } : null,
      mismatches: compare(f.root, live, planned),
    });
  }
  return out;
}

function record(f: Factory, ref: PlayRef, at: LiveAudienceRecord["at"], workflowId: string, audiences: LiveAudience[] | string): LiveAudienceRecord {
  const rec: LiveAudienceRecord = typeof audiences === "string"
    ? { checkedAt: nowIso(), at, workflowId, audiences: [], error: audiences }
    : { checkedAt: nowIso(), at, workflowId, audiences };
  writeJson(join(playDir(f, ref), LIVE_AUDIENCE_FILE), rec);
  return rec;
}

/**
 * At Gate B: the audience each trigger will run on once golive.md is applied, read from Clay and compared with
 * the plan's. Returns the status-line note: empty when every audience matches the plan (or no trigger runs on one).
 */
export function gateBAudienceNote(f: Factory, ref: PlayRef, read: Read): string {
  const snap = shownSnapshot(f, ref);
  if (!snap) return "";
  const edits = goLiveEdits(f, ref);
  const rec = record(f, ref, "gate_b", snap.workflowId, readAudiences(f, ref, read, goLiveTriggers(snap, typeof edits === "string" ? [] : edits, signedTriggerNames(snap))));
  if (rec.error) return ` · could not read the trigger's audience from Clay (${rec.error}): check it with gw clay audiences get before you approve`;
  const mismatches = rec.audiences.flatMap((a) => a.mismatches);
  return mismatches.length ? ` · ${mismatches.join("; ")}` : "";
}

/**
 * Before Document: the published workflow's triggers and their audiences, read live, so the operator docs name
 * what actually runs. Returns why Clay couldn't be read, or null.
 */
export function recordDocumentAudiences(f: Factory, ref: PlayRef, read: Read, workflowId: string): string | null {
  const draft = readDraft(read, workflowId);
  if (typeof draft === "string") return `Document needs the live trigger and its audience, but ${draft}`;
  const rec = record(f, ref, "document", workflowId, readAudiences(f, ref, read, draft.triggers.map((t) => ({ id: t.id, type: t.triggerType, settings: t.settings }))));
  return rec.error ? `Document needs the live trigger and its audience, but ${rec.error}` : null;
}

/** The last recorded read (audience-live.json), or null when there is none or it can't be read. */
export function recordedAudiences(dir: string): LiveAudienceRecord | null {
  const p = join(dir, LIVE_AUDIENCE_FILE);
  if (!existsSync(p)) return null;
  try {
    return LiveAudienceRecord.parse(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return null;
  }
}

/** One audience as Gate B shows it under its trigger. `at`: when it was read. */
export function audienceLine(a: LiveAudience, at: string): string {
  if (a.name === null) return `Audience in Clay: none with id ${a.audienceId}`;
  return `Audience in Clay: ${quote(a.name)} (${a.audienceId}) · ${a.count === null ? "count unknown" : `${a.count} record${a.count === 1 ? "" : "s"}, counted ${utc(at)}`}`;
}

const squash = (s: string) => s.replace(/\s+/g, "");

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What may stand between an audience's name and its count: its id, markup, and words that say how many it holds. */
const BESIDE = String.raw`(?:[\s\x60*_"'”(),:;|=~—–-]|\b(?:has|have|holds?|contains?|with|is|at|now|currently|count|total|size|live|members?|records?|companies|people)\b)*`;
/** What may follow it there. "40 per run", "40%" and "40-day" are other numbers. */
const COUNT_ENDS = String.raw`(?=[\x60*_"'”]*\s*(?:$|[).,;|](?!\d)|(?:as of|now|today|in total|total|live)\b))`;

/**
 * Whether the README gives the audience's count: "1,234 records", "members", or the audience's own kind of record
 * ("companies", "people"), or the plain number right after the audience's name. The number anywhere else could be anything.
 */
function countStated(readme: string, a: LiveAudience & { name: string; count: number }): boolean {
  const number = `(?:${[...new Set([String(a.count), a.count.toLocaleString("en-US")])].join("|")})`;
  const kind = a.entityType === "companies" ? "|companies|company" : a.entityType === "people" ? "|people|person" : "";
  if (new RegExp(`(?<![\\d,.])${number}\\s+(?:records?|members?${kind})\\b`, "i").test(readme)) return true;
  const beside = new RegExp(`${literal(a.name)}${BESIDE}(?<![\\d.,\\w])${number}${COUNT_ENDS}`, "im");
  return beside.test(readme.replaceAll(a.audienceId, " "));
}

/**
 * deliverables/README.md against the audiences Document's engine read recorded: each one's name, id, member count
 * and filter must be in it, so the operator doc describes what runs, not what the plan once said.
 */
export function liveAudienceDocErrors(dir: string, readme: string): string[] {
  const rec = recordedAudiences(dir);
  if (!rec || rec.at !== "document" || rec.error) return [];
  const flat = squash(readme);
  const errors: string[] = [];
  for (const a of rec.audiences) {
    if (a.name === null) continue;
    const missing: string[] = [];
    if (!readme.includes(a.name)) missing.push(`its name ${quote(a.name)}`);
    if (!readme.includes(a.audienceId)) missing.push(`its id ${a.audienceId}`);
    if (a.count !== null && !countStated(readme, { ...a, name: a.name, count: a.count })) missing.push(`its member count (${a.count}, written as "${a.count} records")`);
    if (a.filterText !== null && !flat.includes(squash(a.filterText))) missing.push(`its filter (filterText in ${LIVE_AUDIENCE_FILE}, copied as is)`);
    if (missing.length) errors.push(`deliverables/README.md must describe the audience the workflow runs on (trigger ${a.triggerType}, read from Clay into ${LIVE_AUDIENCE_FILE}), but it lacks ${missing.join(", ")}`);
  }
  return errors;
}
