import { readingPart } from "./reading-progress.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allPages, type ClayCallResult, notFound } from "../clay/clayx.ts";
import { readHere } from "./client-facts.ts";
import { Reads } from "./client-reads.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { filtersMissing, hiddenSays, hidesFilters, keepFacts, rawFacts } from "./kept-filter.ts";
import { hideClayText, hidePeople } from "./private-data.ts";
import { canonical } from "./integrity.ts";
import { recordedAudiences } from "./live-audience.ts";
import { loadPlay, playDir, playDirs, refString } from "./play.ts";
import { SAVED_AUDIENCE_ID, SIGNAL_AUDIENCE_REF, type ClientConfig, type WorkspaceAudience, type WorkspaceFacts, WorkspaceFactsSchema } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { reconcileRecipes } from "./audience-recipes.ts";

/**
 * Workspace facts (`gw client refresh` → clients/<id>/workspace.json): saved audiences, record counts and
 * field definitions, collected read-only by the engine. Agents read the snapshot instead of hand-copied ids
 * in CLAUDE.md, and the numbers are as fresh as the last refresh (its date is in the file).
 */

export type { WorkspaceAudience, WorkspaceFacts };

/** Clay's error code from a failed call's stderr envelope ({"error":{"code",...}}), if any. */
function errorCode(stderr: string): { code?: string; message?: string } {
  try {
    const e = (JSON.parse(stderr.trim()) as { error?: { code?: unknown; message?: unknown } }).error;
    return { code: typeof e?.code === "string" ? e.code : undefined, message: typeof e?.message === "string" ? e.message : undefined };
  } catch {
    return {};
  }
}

function errorMessage(stderr: string, exitCode: number): string {
  const parsed = errorCode(stderr);
  // Hidden before it is cut: half a key reads as a word.
  if (parsed.message) return hideClayText(parsed.message);
  const trimmed = hideClayText(stderr.trim());
  return trimmed ? trimmed.slice(0, 200) : `exit ${exitCode}`;
}

/** What the Clay CLI can't tell us: unknown (null), never guessed. Workflows can't write table rows is a fixed Clay fact. */
const UNKNOWN_CAPABILITIES = { findLeadsEnabled: null, workflowsCanWriteTableRows: false, planTier: null } as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Normalize a filter AST so equivalent predicates compare equal regardless of GroupOp item order. */
export function normalizeFilterForComparison(filter: unknown): unknown {
  if (Array.isArray(filter)) return filter.map(normalizeFilterForComparison);
  if (!isRecord(filter)) return filter;
  if (filter.type === "GroupOp" && Array.isArray(filter.items)) {
    // Each is written out once: a list of thousands of conditions would be written out for every comparison.
    const items = filter.items.map(normalizeFilterForComparison).map((x) => ({ x, key: canonical(x) })).sort((a, b) => a.key.localeCompare(b.key)).map(({ x }) => x);
    const mode = typeof filter.combinationMode === "string" ? filter.combinationMode.toLowerCase() : filter.combinationMode;
    return { ...filter, combinationMode: mode, items };
  }
  return Object.fromEntries(Object.entries(filter).map(([k, v]) => [k, normalizeFilterForComparison(v)]));
}

/** Human-readable one-line summary of a Clay audience filter AST. */
export function summarizeAudienceFilter(filter: unknown): string {
  if (filter === null || filter === undefined) return "unknown";
  if (!isRecord(filter)) return String(filter);
  if (filter.type === "GroupOp" && Array.isArray(filter.items)) {
    if (filter.items.length === 0) return "all records";
    const joiner = typeof filter.combinationMode === "string" && filter.combinationMode.toLowerCase() === "or" ? " OR " : " AND ";
    return filter.items
      .map((item) => {
        const s = summarizeAudienceFilter(item);
        return isRecord(item) && item.type === "GroupOp" && Array.isArray(item.items) && item.items.length > 1 ? `(${s})` : s;
      })
      .join(joiner);
  }
  const field =
    (typeof filter.key === "string" && filter.key) ||
    (typeof filter.field === "string" && filter.field) ||
    (typeof filter.fieldName === "string" && filter.fieldName) ||
    (typeof filter.fieldId === "string" && filter.fieldId) ||
    (typeof filter.column === "string" && filter.column) ||
    null;
  const op =
    (typeof filter.operator === "string" && filter.operator) ||
    (typeof filter.op === "string" && filter.op) ||
    (typeof filter.type === "string" && filter.type) ||
    null;
  if (field && op) {
    const hidden = hiddenSays(op, filter.values ?? filter.value);
    if (hidden) return `${field} ${hidden}`;
    if ("values" in filter && Array.isArray(filter.values)) {
      return `${field} ${op} [${filter.values.map((v) => JSON.stringify(v)).join(", ")}]`;
    }
    if ("value" in filter && filter.value !== undefined) {
      return `${field} ${op} ${JSON.stringify(filter.value)}`;
    }
    return `${field} ${op}`;
  }
  return canonical(filter);
}

/** Warn when two audiences of the same entity type have identical predicates under different names. */
export function duplicatePredicateWarnings(audiences: WorkspaceFacts["audiences"]): string[] {
  const warnings: string[] = [];
  for (const [entityType, list] of Object.entries(audiences)) {
    const groups = new Map<string, WorkspaceAudience[]>();
    for (const a of list) {
      if (a.filter === undefined || a.filter === null) continue;
      const key = canonical(normalizeFilterForComparison(a.filter));
      const group = groups.get(key) ?? [];
      group.push(a);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const distinctNames = new Set(group.map((a) => a.name));
      if (group.length >= 2 && distinctNames.size >= 2) {
        warnings.push(
          `Duplicate ${entityType} audience predicates under different names: ${group.map((a) => `"${a.name}" (${a.id})`).join(", ")}`,
        );
      }
    }
  }
  return warnings;
}

export interface LocalAudienceUsage {
  factoryOwned: Set<string>;
  usedBy: Map<string, Set<string>>;
  pinnedBy: Map<string, Map<string, string>>;
}

function readJsonLoose(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Scan only this client's plays (`plays/<clientId>/*`) for audience ownership (`setup.json`),
 * play/workflow usage (`setup.json`, `published.json`, `audience-live.json`), and local signal pins.
 */
export function collectLocalAudienceUsage(f: Factory, clientId: string): LocalAudienceUsage {
  const factoryOwned = new Set<string>();
  const usedBy = new Map<string, Set<string>>();
  const pinnedBy = new Map<string, Map<string, string>>();

  const addUsed = (audId: string, label: string) => {
    const set = usedBy.get(audId) ?? new Set<string>();
    set.add(label);
    usedBy.set(audId, set);
  };
  const addPin = (audId: string, sigId: string, label: string) => {
    const map = pinnedBy.get(audId) ?? new Map<string, string>();
    if (!map.has(sigId)) map.set(sigId, label);
    pinnedBy.set(audId, map);
  };

  for (const ref of playDirs(f, clientId)) {
    try {
      const play = loadPlay(f, ref);
      if (play.status === "retired") continue;
    } catch {
      // Unreadable or unsigned state.json: still inspect setup/published safely below.
    }
    const dir = playDir(f, ref);
    const published = readJsonLoose(join(dir, "published.json"));
    const workflowId = typeof published?.workflowId === "string" ? published.workflowId : null;
    const playLabel = workflowId ? `${refString(ref)} (${workflowId})` : refString(ref);

    let setup: ReturnType<typeof loadSetup> = null;
    try {
      setup = loadSetup(f, ref);
    } catch {
      setup = null;
    }
    if (setup) {
      for (const audId of Object.values(setup.audiences)) {
        // An audience the plan reuses as existing (a reviewed id, a recipe) is in setup.audiences too, but stays the client's.
        if (!setup.existingAudiences.includes(audId)) factoryOwned.add(audId);
        addUsed(audId, playLabel);
      }
      for (const audId of setup.existingAudiences) {
        addUsed(audId, playLabel);
      }
      let prereqs: ReturnType<typeof loadPrereqs> = null;
      try {
        prereqs = loadPrereqs(dir);
      } catch {
        prereqs = null;
      }
      if (prereqs) {
        for (const sig of prereqs.signals) {
          const todo = setup.external.find((e) => e.key === sig.key && e.status === "done" && typeof e.value === "string" && e.value.length > 0);
          if (!todo?.value) continue;
          const segIds = Array.isArray(sig.input.segmentIds) ? sig.input.segmentIds : [];
          for (const raw of segIds) {
            if (typeof raw !== "string") continue;
            const m = SIGNAL_AUDIENCE_REF.exec(raw);
            let audId: string | undefined;
            if (m?.[1]) {
              const entity = sig.input.entityType === "ACCOUNT" ? "companies" : "people";
              audId = setup.audiences[m[1]] ?? setup.audiences[`${entity}:${m[1]}`];
            } else if (SAVED_AUDIENCE_ID.test(raw)) {
              audId = raw;
            }
            if (audId) addPin(audId, todo.value, `${todo.value} (${sig.name})`);
          }
        }
      }
    }

    if (published) {
      if (typeof published.audienceId === "string" && published.audienceId) {
        addUsed(published.audienceId, playLabel);
      }
      if (Array.isArray(published.audiences)) {
        for (const a of published.audiences) if (typeof a === "string" && a) addUsed(a, playLabel);
      } else if (isRecord(published.audiences)) {
        for (const a of Object.values(published.audiences)) if (typeof a === "string" && a) addUsed(a, playLabel);
      }
    }

    const live = recordedAudiences(dir);
    if (live) {
      for (const a of live.audiences) {
        if (a.audienceId) addUsed(a.audienceId, playLabel);
      }
    }
  }

  return { factoryOwned, usedBy, pinnedBy };
}

interface ListedAudience {
  id: string;
  name: string;
  description?: string | null;
  entityType?: string;
  updatedAt?: string | null;
}

/** Its description, without a key somebody wrote in it. */
const describedAs = (a: ListedAudience): string | null => (typeof a.description === "string" ? hideClayText(a.description) : null);

/** For a person who waits for them. */
export const audiencesSaid = (k: number) => `${k.toLocaleString("en-US")} saved audience${k === 1 ? "" : "s"}`;

function canReuseCached(prev: WorkspaceAudience | undefined, listedUpdatedAt: string | null): prev is WorkspaceAudience {
  if (!prev) return false;
  if (!listedUpdatedAt || prev.updatedAt !== listedUpdatedAt) return false;
  // Null: this machine doesn't know it. Clay is asked again, also where it did say there is none.
  return prev.filter !== undefined && prev.filter !== null && prev.count !== undefined && prev.countedAt !== undefined && !prev.countError;
}

export async function refreshWorkspace(f: Factory, clientId: string, clay: Reads = new Reads()): Promise<WorkspaceFacts> {
  const done = readingPart("its fields and saved audiences");
  try {
    return await readWorkspace(f, clientId, clay);
  } finally {
    done();
  }
}

async function readWorkspace(f: Factory, clientId: string, clay: Reads): Promise<WorkspaceFacts> {
  const client = loadClient(f, clientId);
  const o = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const counts = ["companies", "people", "deals"];
  const lists = ["companies", "people"];
  const fieldTypes = ["companies", "people", "deals"];
  const path = join(clientDir(f, clientId), "workspace.json");
  const saved = readWorkspaceFacts(path);
  // Nothing of another workspace is carried over.
  const prior = saved && readHere(client, saved.workspaceId ?? undefined) ? saved : null;
  const priorByEntity = new Map<string, Map<string, WorkspaceAudience>>();
  if (prior) {
    for (const [entityType, list] of Object.entries(prior.audiences)) {
      priorByEntity.set(entityType, new Map(list.map((a) => [a.id, a])));
    }
  }

  const reads = await clay.all(
    [
      ...counts.map((t) => ["audiences", "records", "search-count", "--entity-type", t]),
      ...lists.map((t) => ["audiences", "list", "--entity-type", t]),
      ...fieldTypes.map((t) => ["audiences", "fields", "list", "--entity-type", t, "--include-system"]),
    ],
    o,
  );
  if (reads.every((r) => r.exitCode !== 0)) {
    // The plan doesn't include Audiences: a fact about the workspace, not a failed read. Anything else
    // (auth, network, a mix of errors) still fails.
    const errors = reads.map((r) => errorCode(r.stderr));
    if (!errors.every((e) => e.code === "plan_upgrade_required")) {
      throw new FactoryError(`Couldn't read ${clientId}'s Audiences: ${reads[0]?.stderr.trim().slice(0, 200)}`);
    }
    const facts: WorkspaceFacts = {
      collectedAt: nowIso(),
      workspaceId: client.clayWorkspaceId,
      recordCounts: Object.fromEntries(counts.map((t) => [t, null])),
      audiences: {},
      fields: {},
      audiencesAvailable: false,
      audiencesUnavailable: hidePeople(errors[0]?.message ?? "plan_upgrade_required"),
      ...UNKNOWN_CAPABILITIES,
    };
    writeJson(path, facts);
    return facts;
  }

  const facts: WorkspaceFacts = {
    collectedAt: nowIso(),
    workspaceId: client.clayWorkspaceId,
    recordCounts: {},
    audiences: {},
    fields: {},
    audiencesAvailable: true,
    ...UNKNOWN_CAPABILITIES,
  };
  counts.forEach((t, i) => {
    const n = (reads[i]!.json as { count?: unknown } | undefined)?.count;
    facts.recordCounts[t] = reads[i]!.exitCode === 0 && typeof n === "number" ? n : null;
  });
  fieldTypes.forEach((t, i) => {
    const r = reads[counts.length + lists.length + i]!;
    const data = (r.json as { data?: Array<{ id: string; name: string; dataType?: string }> } | undefined)?.data;
    if (r.exitCode === 0 && data) facts.fields[t] = data.map((x) => ({ id: x.id, name: x.name, dataType: x.dataType ?? "unknown" }));
  });

  const warnings: string[] = [];
  /** The audiences Clay said have no filter. */
  const none = new Set<string>();
  const entriesByEntity = new Map<string, WorkspaceAudience[]>();
  const toFetch: Array<{ entityType: string; index: number; id: string; listedUpdatedAt: string | null }> = [];

  lists.forEach((t, i) => {
    // Clay pages audiences 50 at a time. A walk that can't finish leaves this type unknown, never cut short.
    let failed = "the list was cut short";
    const data = allPages<ListedAudience>((cursor) => {
      const r = cursor.length ? clay.one(["audiences", "list", "--entity-type", t, ...cursor], o) : reads[counts.length + i]!;
      if (r.exitCode !== 0) failed = errorMessage(r.stderr, r.exitCode);
      return r.exitCode === 0 ? r.json : undefined;
    });
    if (!data) {
      // Without the list every filter of this type would go from the file, hidden ones too: it stays as it is.
      if (prior && hidesFilters(path, t)) throw new FactoryError(`Couldn't read ${clientId}'s saved ${t === "companies" ? "company" : "people"} audiences, so workspace.json stays as it was: ${failed}`);
      return;
    }
    const entityPrior = priorByEntity.get(t);
    const list: WorkspaceAudience[] = [];
    for (const a of data) {
      const listedUpdatedAt = typeof a.updatedAt === "string" && a.updatedAt.length > 0 ? a.updatedAt : null;
      const base: WorkspaceAudience = {
        id: a.id,
        name: a.name,
        description: describedAs(a),
        updatedAt: listedUpdatedAt,
      };
      // Refuse entity-type mismatch before any get/count call.
      if (typeof a.entityType === "string" && a.entityType !== t) {
        const msg = `entity-type mismatch: expected ${t}, got ${a.entityType}`;
        list.push({ ...base, filter: null, count: null, countedAt: null, countError: msg });
        warnings.push(`Refused to count audience "${a.name}" (${a.id}): ${msg}`);
        continue;
      }
      const prev = entityPrior?.get(a.id);
      if (canReuseCached(prev, listedUpdatedAt)) {
        list.push({
          ...base,
          filter: prev.filter,
          count: prev.count,
          countedAt: prev.countedAt,
          ...(prev.countError ? { countError: prev.countError } : {}),
        });
        continue;
      }
      const index = list.length;
      list.push(base);
      toFetch.push({ entityType: t, index, id: a.id, listedUpdatedAt });
    }
    entriesByEntity.set(t, list);
  });

  // Its filter is only in the audience itself, so each is opened once, and again when it was edited.
  const detailReads = await clay.all(toFetch.map((x) => ["audiences", "get", x.id]), o);
  const [signalsRead] = await clay.all([["signals", "list"]], o);

  const toCount: Array<{ entityType: string; index: number; id: string }> = [];
  toFetch.forEach((item, i) => {
    const r = detailReads[i]!;
    const entry = entriesByEntity.get(item.entityType)![item.index]!;
    if (r.exitCode !== 0) {
      // Clay's list says it hasn't changed since it was read: the filter is still the one it has.
      const prev = priorByEntity.get(item.entityType)?.get(item.id);
      entry.filter = item.listedUpdatedAt && prev?.updatedAt === item.listedUpdatedAt ? prev.filter ?? null : null;
      entry.count = null;
      entry.countedAt = null;
      entry.countError = `audiences get failed: ${errorMessage(r.stderr, r.exitCode)}`;
      return;
    }
    const body = r.json as { filter?: unknown; entityType?: unknown; updatedAt?: unknown; description?: unknown } | undefined;
    entry.filter = body?.filter ?? null;
    if (body && "filter" in body && entry.filter === null) none.add(entry.id);
    if (typeof body?.updatedAt === "string" && body.updatedAt.length > 0) entry.updatedAt = body.updatedAt;
    if (body?.description !== undefined && (typeof body.description === "string" || body.description === null)) {
      entry.description = body.description === null ? null : hideClayText(body.description);
    }
    if (typeof body?.entityType === "string" && body.entityType !== item.entityType) {
      const msg = `entity-type mismatch: expected ${item.entityType}, got ${body.entityType}`;
      entry.count = null;
      entry.countedAt = null;
      entry.countError = msg;
      warnings.push(`Refused to count audience "${entry.name}" (${entry.id}): ${msg}`);
      return;
    }
    toCount.push({ entityType: item.entityType, index: item.index, id: item.id });
  });

  if (toCount.length > 0) {
    const countReads = await clay.all(
      toCount.map((x) => ["audiences", "records", "search-count", "--entity-type", x.entityType, "--audience-id", x.id]),
      o,
    );
    toCount.forEach((item, i) => {
      const r = countReads[i]!;
      const entry = entriesByEntity.get(item.entityType)![item.index]!;
      const n = (r.json as { count?: unknown } | undefined)?.count;
      if (r.exitCode === 0 && typeof n === "number" && Number.isSafeInteger(n) && n >= 0) {
        entry.count = n;
        entry.countedAt = nowIso();
        delete entry.countError;
      } else {
        entry.count = null;
        entry.countedAt = null;
        entry.countError = r.exitCode !== 0 ? errorMessage(r.stderr, r.exitCode) : "search-count returned no numeric count";
      }
    });
  }

  // Merge local play ownership/usage and live + local signal pins.
  const local = collectLocalAudienceUsage(f, clientId);
  const liveSignals = new Map<string, Map<string, string>>();
  if (signalsRead && signalsRead.exitCode === 0) {
    const data = (signalsRead.json as { data?: Array<{ id?: unknown; name?: unknown; input?: { audiences?: { segmentIds?: unknown } } }> } | undefined)?.data;
    if (Array.isArray(data)) {
      for (const s of data) {
        if (typeof s.id !== "string" || !s.id) continue;
        const segIds = s.input?.audiences?.segmentIds;
        if (!Array.isArray(segIds)) continue;
        const label = typeof s.name === "string" && s.name ? `${s.id} (${s.name})` : s.id;
        for (const segId of segIds) {
          if (typeof segId !== "string" || segId === "ALL") continue;
          const map = liveSignals.get(segId) ?? new Map<string, string>();
          map.set(s.id, label);
          liveSignals.set(segId, map);
        }
      }
    }
  }

  for (const [entityType, list] of entriesByEntity) {
    for (const entry of list) {
      entry.owner = local.factoryOwned.has(entry.id) ? "factory" : "client";
      entry.usedBy = [...(local.usedBy.get(entry.id) ?? [])].sort();
      const pins = new Map<string, string>();
      for (const [sigId, label] of local.pinnedBy.get(entry.id) ?? []) pins.set(sigId, label);
      for (const [sigId, label] of liveSignals.get(entry.id) ?? []) pins.set(sigId, label);
      entry.pinnedBy = [...pins.values()].sort();
    }
    facts.audiences[entityType] = list;
  }

  warnings.push(...duplicatePredicateWarnings(facts.audiences));
  if (warnings.length > 0) facts.warnings = warnings;

  // The committed file holds no value of a filter; everything below works on Clay's own.
  writeJson(path, keepFacts(path, facts, none));
  // A recipe whose saved audience changed or is gone is superseded now, before any play reuses it (ORCHID-421).
  reconcileRecipes(f, clientId, facts);
  return facts;
}

/**
 * The client's saved audiences as Clay has them now, from facts already collected: every name, and the filter and count of
 * each audience in `ids`, of a new one and of an edited one, and the fields. Nothing is written, and one read that fails fails it all: a yes
 * rests on this. One after another, because what calls it can't wait on a promise.
 */
export function rereadAudiences(f: Factory, client: ClientConfig, facts: WorkspaceFacts, ids: ReadonlySet<string>, unread: ReadonlySet<string> = new Set(), clay: Reads = new Reads()): { facts: WorkspaceFacts } | { unread: string } {
  if (!facts.audiencesAvailable) return { facts };
  const read = (args: string[]) => clay.one(args, { factory: f, client, stage: "human", mode: f.config.clay });
  const why = (r: ClayCallResult) => errorMessage(r.stderr, r.exitCode);
  const numberIn = (r: ClayCallResult) => {
    const n = (r.json as { count?: unknown } | undefined)?.count;
    return r.exitCode === 0 && typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const next: WorkspaceFacts = { ...facts, recordCounts: { ...facts.recordCounts }, audiences: { ...facts.audiences } };
  for (const t of ["companies", "people"]) {
    const total = numberIn(read(["audiences", "records", "search-count", "--entity-type", t]));
    if (total !== null) next.recordCounts[t] = total;
    let failed = "the list was cut short";
    const listed = allPages<ListedAudience>((cursor) => {
      const r = read(["audiences", "list", "--entity-type", t, ...cursor]);
      if (r.exitCode !== 0) failed = why(r);
      return r.exitCode === 0 ? r.json : undefined;
    });
    if (!listed) {
      // Unknown when the facts were collected too: nothing new.
      if (!facts.audiences[t]) continue;
      return { unread: `the saved ${t === "companies" ? "company" : "people"} audiences: ${failed}` };
    }
    const list: WorkspaceAudience[] = [];
    for (const a of listed) {
      const had = facts.audiences[t]?.find((x) => x.id === a.id);
      const named: WorkspaceAudience = { ...(had ?? { id: a.id, description: describedAs(a) }), name: a.name };
      const mismatched = typeof a.entityType === "string" && a.entityType !== t;
      if (had && (mismatched || (!ids.has(a.id) && canReuseCached(had, a.updatedAt || null)))) {
        list.push(named);
        continue;
      }
      if (mismatched) continue;
      const got = read(["audiences", "get", a.id]);
      const filter = (got.json as { filter?: unknown } | undefined)?.filter;
      const count = got.exitCode === 0 ? read(["audiences", "records", "search-count", "--entity-type", t, "--audience-id", a.id]) : got;
      const size = numberIn(count);
      if (got.exitCode === 0 && filter && size !== null) {
        const { countError: _was, ...rest } = named;
        list.push({ ...rest, filter, count: size, countedAt: nowIso(), updatedAt: a.updatedAt || null });
        // Deleted while this read. A workspace Clay can't find says the same of every audience, and then it counts nothing either.
      } else if (notFound(got) && total !== null) continue;
      // It couldn't be read when the facts were collected either.
      else if (had && (!had.filter || typeof had.count !== "number")) list.push(named);
      // The caller knows it can't be read. A filter Clay did give is the one it has now.
      else if (had && unread.has(a.id)) list.push({ ...named, ...(got.exitCode === 0 && filter ? { filter } : {}) });
      else return { unread: `the saved audience "${a.name}" (${a.id}): ${count.exitCode === 0 ? "Clay gave no filter or count for it" : why(count)}` };
    }
    next.audiences[t] = list;
  }
  // A field somebody added since may be where people opt out.
  next.fields = { ...facts.fields };
  for (const t of ["companies", "people", "deals"]) {
    const r = read(["audiences", "fields", "list", "--entity-type", t, "--include-system"]);
    const data = r.exitCode === 0 ? (r.json as { data?: Array<{ id: string; name: string; dataType?: string }> } | undefined)?.data : undefined;
    if (Array.isArray(data)) next.fields[t] = data.map((x) => ({ id: x.id, name: x.name, dataType: x.dataType ?? "unknown" }));
    else if (facts.fields[t]) return { unread: `the ${t} fields: ${why(r)}` };
  }
  return { facts: next };
}

/** Keep what `rereadAudiences` found, so a stage reads the filters the map was agreed on. */
export function saveReread(f: Factory, clientId: string, facts: WorkspaceFacts): void {
  const path = join(clientDir(f, clientId), "workspace.json");
  writeJson(path, keepFacts(path, facts));
  reconcileRecipes(f, clientId, facts);
}

/** The one-line note when a refresh found Audiences unavailable on the client's plan, else null. */
export function audiencesNote(w: Pick<WorkspaceFacts, "audiencesAvailable" | "audiencesUnavailable">): string | null {
  return w.audiencesAvailable === false ? `Audiences unavailable on this Clay plan, so audience lists, record counts and field ids were skipped (${w.audiencesUnavailable ?? "plan_upgrade_required"})` : null;
}

/** Why a workspace.json can't be trusted, or null when it is missing or valid. A missing file is "not collected yet", not a fault. */
export function workspaceFileProblem(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    WorkspaceFactsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return null;
  } catch (e) {
    const issue = (e as { issues?: Array<{ code?: string; keys?: string[]; path?: unknown[]; message?: string }> }).issues?.[0];
    if (issue?.code === "unrecognized_keys") return `it has keys gw doesn't write (${issue.keys?.join(", ")}); it was edited by hand`;
    if (issue) return `it doesn't match what gw writes (${issue.path?.join(".") || "root"}: ${issue.message})`;
    return "it isn't valid JSON";
  }
}

/** The client's workspace facts, or null when the file is missing or fails the schema. The one reader every consumer uses. */
export function readWorkspaceFacts(path: string): WorkspaceFacts | null {
  if (!existsSync(path)) return null;
  const parsed = WorkspaceFactsSchema.safeParse((() => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } })());
  return parsed.success ? rawFacts(path, parsed.data) : null;
}

/** Why a valid workspace.json isn't this client's any more: it is of another workspace than the client is pinned to now, or doesn't say of which. */
export function readElsewhere(f: Factory, clientId: string, path: string): string | null {
  const facts = readWorkspaceFacts(path);
  if (!facts || readHere(loadClient(f, clientId), facts.workspaceId ?? undefined)) return null;
  return facts.workspaceId ? "it was read from another Clay workspace than the client is pinned to now" : "it doesn't say which Clay workspace it was read from";
}

/**
 * Before a stage reads the client's facts: a workspace.json that is missing, or fails the schema (hand-written,
 * stale format) or holds another workspace's facts, is collected from Clay. A bad file with Clay unreachable stops the
 * stage with one plain sentence; a missing one lets the stage run with the facts unknown (the rules say so and name the command).
 */
export async function ensureWorkspaceFacts(f: Factory, clientId: string): Promise<void> {
  const path = join(clientDir(f, clientId), "workspace.json");
  const problem = workspaceFileProblem(path) ?? readElsewhere(f, clientId, path);
  // On another machine the committed file counts who a filter names: read the filters again.
  if (!problem && existsSync(path) && !filtersMissing(path)) return;
  try {
    await refreshWorkspace(f, clientId);
  } catch (e) {
    if (!problem) return;
    throw new FactoryError(`${clientId}'s workspace.json can't be used (${problem}) and Clay couldn't be reached to collect it again (${(e as Error).message.slice(0, 120)}). Run gw client refresh ${clientId}, then continue the play.`);
  }
}

/**
 * The short imperative lines every stage gets from the client's workspace facts. The validator reads the same
 * facts through readWorkspaceFacts, so the prompt and the checks can't disagree. Unknown (null) says so.
 */
export function workspaceRules(w: WorkspaceFacts | null, clientId?: string): string[] {
  if (!w) return [`Workspace facts haven't been collected for this client (no workspace.json; a person runs gw client refresh ${clientId ?? "<client>"}): treat Audiences, Find leads and the plan as unknown, and don't assume any of them.`];
  const rules: string[] = [];
  if (!w.audiencesAvailable) {
    rules.push("This plan has no Audiences: describe the play's data in ## Audiences with csv / webhook / schedule / search / list / export rows, and use no audseg_ ids or `gw clay audiences …` calls.");
  }
  if (w.workflowsCanWriteTableRows === false) {
    rules.push("Clay workflows can't write table rows: results go to the run export deliverables/results.csv; a [GREENWARE] Clay table is a manual import a person does.");
  }
  if (w.findLeadsEnabled === false) rules.push("Find leads is not enabled on this plan: start the play from a csv, webhook, schedule or an existing audience, not a Find leads trigger.");
  else if (w.findLeadsEnabled === null) rules.push("Whether Find leads is enabled is unknown: name it as an assumption for Gate A to confirm, and prefer a csv, webhook or schedule start.");
  if (w.planTier) rules.push(`Clay plan: ${w.planTier}.`);
  return rules;
}

/** The generated .greenware/context/client/workspace-rules.md a stage reads. */
export function workspaceRulesMarkdown(w: WorkspaceFacts | null, clientId?: string): string {
  return `# Workspace rules (generated by gw from workspace.json; never edit)\n\n${workspaceRules(w, clientId).map((r) => `- ${r}`).join("\n")}\n`;
}
