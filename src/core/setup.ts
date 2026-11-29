import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { clayx } from "../clay/clayx.ts";
import { loadResources } from "../clay/resources.ts";
import { assessFieldBudget, fieldKey } from "./field-budget.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, readJson, sha256, writeJson } from "./fsutil.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { type Approval, AUDIENCE_COUNT_QUERY, ClayRecordIds, Prereqs, SetupRecord } from "./schemas.ts";
import { planExistingAudienceIds, tablePlanErrors } from "./validate.ts";

/**
 * Applying a play's approved prerequisites (prereqs.json → setup.json). Runs inside the Gate A approval,
 * as the `gate_a` pseudo-stage, so the person's approval is what authorizes each write. It is idempotent:
 * a field or audience that already exists by name is reused, never duplicated. If anything fails, the
 * approval is not recorded and the error says what to fix.
 */

export function loadPrereqs(dir: string): Prereqs | null {
  const p = join(dir, "prereqs.json");
  return existsSync(p) ? readJson(p, Prereqs, "Replan with a canonical DSL query and AST for each saved cut, then approve again.") : null;
}

/** The engine-signed setup record for a play; an unsigned or edited one is ignored. */
export function loadSetup(f: Factory, ref: PlayRef): SetupRecord | null {
  const p = join(playDir(f, ref), "setup.json");
  if (!existsSync(p)) return null;
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  return verifyRecord(f.root, raw) ? SetupRecord.parse(raw) : null;
}

const DATA_PATH: Record<"people" | "companies", { path: string; entity: string }> = {
  people: { path: "contact_entity_field_values", entity: "CONTACT" },
  companies: { path: "account_entity_field_values", entity: "ACCOUNT" },
};

const CUT_SAMPLE_SIZE = 10;

export interface DslAstCut {
  entityType: "people" | "companies";
  query: string;
  filter: Record<string, unknown>;
}

/**
 * The canonical DSL cut and its savable AST twin must describe the same records: equal counts, and every
 * sampled AST record ID matched by the DSL. Returns the count; `fail` says what to fix and must throw.
 */
export function verifyDslAstCut(a: DslAstCut, call: (args: string[]) => unknown, fail: (why: string) => never): number {
  const scope = ["--entity-type", a.entityType, "--filter", JSON.stringify(a.filter)];
  const count = (args: string[]) => {
    const n = (call(["audiences", "records", "search-count", ...args]) as { count?: unknown } | undefined)?.count;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : fail("Clay did not return a valid count");
  };
  const dslCount = count(["--query", a.query]);
  const astCount = count(scope);
  if (dslCount !== astCount) fail("DSL count " + dslCount + " differs from AST count " + astCount);
  if (!astCount) return astCount;

  const limit = Math.min(astCount, CUT_SAMPLE_SIZE);
  const sample = ClayRecordIds.safeParse(call(["audiences", "records", "search-ids", ...scope, "--limit", String(limit)]));
  const ids = sample.success ? sample.data.data : fail("Clay did not return a valid AST record ID sample");
  if (ids.length !== limit || new Set(ids).size !== limit) fail("Clay did not return a valid AST record ID sample");
  const [, , predicate] = AUDIENCE_COUNT_QUERY.exec(a.query) ?? [];
  const samplePredicate = "id in (" + ids.join(", ") + ")";
  const sampleQuery = "count from " + a.entityType + " where " + (predicate ? "(\n" + predicate + "\n) and " : "") + samplePredicate;
  if (count(["--query", sampleQuery]) !== ids.length) fail("the DSL does not match all sampled AST record IDs despite equal counts");
  return astCount;
}

function verifyAudienceCut(a: Prereqs["audiences"][number], call: (args: string[]) => unknown) {
  if (!a.query) return;
  verifyDslAstCut({ entityType: a.entityType, query: a.query, filter: a.filter }, call, (why) => {
    throw new FactoryError("Gate A can't approve " + JSON.stringify(a.name) + ": " + why + ". Fix the DSL/AST pair in Plan, then approve again.");
  });
}

const FieldId = z.string().regex(/\S/);
const ListedFields = z.object({ data: z.array(z.object({ id: FieldId, name: z.string(), dataType: z.string().optional(), entityType: z.string().optional() })) });
const CreatedField = z.object({ id: FieldId, name: z.string().optional(), dataType: z.string().optional(), entityType: z.string().optional() });

const CreatedAudience = z.object({ id: FieldId, name: z.string().optional(), entityType: z.string().optional() });

export class FieldBudgetError extends FactoryError {}

export function applySetup(
  f: Factory, ref: PlayRef, artifactHash: string, waiveFieldBudget?: string, allowTables: string[] = [],
): { fieldBudgetWaiver: Approval["fieldBudgetWaiver"]; tableConsent: Approval["tableConsent"] } {
  const dir = playDir(f, ref);
  const prereqs = loadPrereqs(dir);
  if (!prereqs) throw new FactoryError("Gate A needs prereqs.json, even when no prerequisites are needed. Replan and approve again.");
  const play = loadPlay(f, ref);
  const client = loadClient(f, play.client);
  const o = { factory: f, client, stage: "gate_a" as const, play: ref, mode: f.config.clay };
  const call = (args: string[]) => {
    const r = clayx(args, o);
    if (r.exitCode !== 0) {
      let msg = r.stderr.trim();
      try {
        msg = (JSON.parse(msg.split("\n").at(-1)!) as { error: { message: string } }).error.message;
      } catch {}
      throw new FactoryError(`Gate A setup failed on \`clay ${args.slice(0, 3).join(" ")}\` (exit ${r.exitCode}): ${msg}. Nothing was approved; fix it and approve again (existing items are reused).`);
    }
    return r.json;
  };

  const saved = new Map<string, string>();
  for (const entityType of ["people", "companies"] as const) {
    const wanted = prereqs.audiences.filter((a) => a.entityType === entityType);
    if (!wanted.length) continue;
    const existing = (call(["audiences", "list", "--entity-type", entityType]) as { data?: Array<{ id: string; name: string }> }).data ?? [];
    for (const a of wanted) {
      verifyAudienceCut(a, call);
      const match = existing.find((candidate) => candidate.name === a.name);
      if (!match) continue;
      if (a.query) {
        const result = call(["audiences", "get", match.id]) as { filter?: unknown } | undefined;
        if (!isDeepStrictEqual(result?.filter, a.filter)) {
          throw new FactoryError("Gate A can't reuse " + JSON.stringify(a.name) + ": the saved filter differs from the reviewed AST. Use the saved AST if it matches the DSL, or choose a new name in Plan.");
        }
      }
      saved.set(entityType + ":" + a.name, match.id);
    }
  }

  const ids = new Map<string, string>();
  const idOwners = new Map<string, string>();
  const register = (key: string, id: string) => {
    if (idOwners.has(id) && idOwners.get(id) !== key) throw new FactoryError(`Clay returned field id ${id} for both ${idOwners.get(id)} and ${key}; Gate A is not approved.`);
    ids.set(key, id);
    idOwners.set(id, key);
  };
  const wanted = new Map(prereqs.fields.map((f) => [fieldKey(f.entityType, f.name), f]));
  for (const entityType of ["people", "companies"] as const) {
    if (!prereqs.fields.some((x) => x.entityType === entityType)) continue;
    const result = call(["audiences", "fields", "list", "--entity-type", entityType, "--include-system"]);
    const list = ListedFields.safeParse(result);
    if (!list.success) throw new FactoryError(`Cannot verify existing ${entityType} fields; no prerequisites were created.`);
    for (const row of list.data.data) {
      if (row.entityType && row.entityType !== entityType) continue;
      const key = fieldKey(entityType, row.name);
      const field = wanted.get(key);
      if (!field) continue;
      if (row.dataType !== field.dataType || (ids.has(key) && ids.get(key) !== row.id)) {
        throw new FactoryError(`Cannot reuse ${key}: expected a single ${field.dataType} field. No prerequisites were created.`);
      }
      register(key, row.id);
    }
  }
  const limit = f.config.maxNewFieldsPerPlay;
  const { fresh, total } = assessFieldBudget(prereqs.fields, new Set(ids.keys()), wanted.size ? loadResources(f, client) : [], refString(ref));
  let waiver: Approval["fieldBudgetWaiver"];
  if (fresh.length && total.length > limit) {
    const why = `Field budget ${total.length}/${limit} for ${refString(ref)}; new fields: ${fresh.join(", ")}.`;
    if (!prereqs.fieldBudgetRequest) throw new FieldBudgetError(`${why} Reject and replan: reuse fields or include a fieldBudgetRequest in prereqs.json. No prerequisites were created.`);
    const token = sha256([refString(ref), client.clayWorkspaceId ?? "", artifactHash, JSON.stringify({ limit, fresh, total })]);
    if (waiveFieldBudget !== token) {
      throw new FieldBudgetError(`${why} Request: ${prereqs.fieldBudgetRequest}. To waive this exact proposal, approve with --waive-field-budget ${token}. No prerequisites were created.`);
    }
    waiver = { limit, newFields: fresh, playFields: total, token };
  } else if (waiveFieldBudget !== undefined) {
    throw new FieldBudgetError("No field budget waiver is needed for the current proposal; approve again without --waive-field-budget.");
  }

  // Existing tables: the last check before anything is written.
  const uses = prereqs.existingTables;
  const tableErrors = tablePlanErrors(dir, uses);
  if (tableErrors.length) throw new FactoryError(tableErrors.join("; "));
  if (allowTables.length !== uses.length || !uses.every((u) => allowTables.includes(u))) {
    throw new FactoryError(uses.length ? "Gate A needs explicit consent to exactly these existing tables: " + uses.map((u) => "--allow-table " + u).join(" ") : "prereqs.json declares no existing tables; omit --allow-table.");
  }
  let tableConsent: Approval["tableConsent"];
  if (uses.length) {
    if (!client.clayWorkspaceId) throw new FactoryError("Gate A: pin the client's Clay workspace before approving existing tables.");
    for (const id of new Set(uses.map((use) => use.split(":")[1]!))) {
      const table = call(["tables", "get", id]) as { id?: string; type?: string; workspace?: { id?: string } } | undefined;
      if (table?.id !== id || table.workspace?.id !== client.clayWorkspaceId) throw new FactoryError("Gate A could not confirm existing table " + id + " in the client's workspace. Nothing was approved.");
      if (uses.includes("destination:" + id) && table.type !== "regular") throw new FactoryError("Gate A: manual import needs an existing regular table; " + id + " is not one.");
    }
    tableConsent = { play: refString(ref), mode: f.config.clay, workspaceId: client.clayWorkspaceId, uses };
  }
  const fields: Record<string, string> = {};
  for (const [key, fld] of wanted) {
    if (!ids.has(key)) {
      const result = call(["audiences", "fields", "create", "--entity-type", fld.entityType, "--name", fld.name, "--data-type", fld.dataType]);
      const created = CreatedField.safeParse(result);
      if (!created.success) throw new FactoryError(`Clay returned an invalid field for ${key}; Gate A is not approved.`);
      const { id, name, entityType, dataType } = created.data;
      if ((name !== undefined && name !== fld.name) || (entityType !== undefined && entityType !== fld.entityType) || (dataType !== undefined && dataType !== fld.dataType)) {
        throw new FactoryError(`Clay's created field did not match ${key} (${fld.dataType}); Gate A is not approved.`);
      }
      register(key, id);
    }
    const other = fld.entityType === "people" ? "companies" : "people";
    fields[wanted.has(fieldKey(other, fld.name)) ? key : fld.name] = ids.get(key)!;
  }

  // Audiences: reuse by exact name, otherwise save. "field:<name>=<value>" filters on a field made above.
  const audiences: Record<string, string> = {};
  const audienceKey = (a: Prereqs["audiences"][number]) =>
    prereqs.audiences.some((other) => other.entityType !== a.entityType && other.name === a.name) ? fieldKey(a.entityType, a.name) : a.name;
  for (const entityType of ["people", "companies"] as const) {
    const wanted = prereqs.audiences.filter((x) => x.entityType === entityType);
    if (!wanted.length) continue;
    for (const a of wanted) {
      let filter: unknown = a.filter;
      if (typeof a.filter === "string") {
        const [, ref_, value] = /^field:(.+?)=(.*)$/.exec(a.filter)!;
        const fieldId = ids.get(fieldKey(entityType, ref_!));
        if (!fieldId) throw new FactoryError(`prereqs.json: audience "${a.name}" filters on field "${ref_}", which isn't one of this play's fields`);
        const dp = DATA_PATH[entityType];
        filter = {
          type: "GroupOp",
          combinationMode: "And",
          items: [{ type: "BinOp", key: fieldId, dataPath: [dp.path, "field", fieldId], operator: "Equal", value, entityType: dp.entity }],
        };
      }
      let id = saved.get(entityType + ":" + a.name);
      if (!id) {
        const created = CreatedAudience.safeParse(call(["audiences", "create", "--entity-type", entityType, "--name", a.name, "--description", a.description, "--filter", JSON.stringify(filter)]));
        if (!created.success) throw new FactoryError(`Clay returned an invalid audience for ${JSON.stringify(a.name)}; Gate A is not approved. The create may have gone through: approve again to reuse it by name, or look for it in Clay.`);
        const { name, entityType: createdType } = created.data;
        if ((name !== undefined && name !== a.name) || (createdType !== undefined && createdType !== entityType)) {
          throw new FactoryError(`Clay's created audience did not match ${JSON.stringify(a.name)} (${entityType}); Gate A is not approved.`);
        }
        id = created.data.id;
      }
      saved.set(entityType + ":" + a.name, id);
      audiences[audienceKey(a)] = id;
    }
  }

  // The real size of each audience, next to what Plan expected (counts are free reads).
  const audienceCounts: Record<string, number | null> = {};
  for (const a of prereqs.audiences) {
    const id = audiences[audienceKey(a)];
    if (!id) continue;
    const r = clayx(["audiences", "records", "search-count", "--entity-type", a.entityType, "--audience-id", id], o);
    const n = (r.json as { count?: unknown } | undefined)?.count;
    audienceCounts[audienceKey(a)] = r.exitCode === 0 && typeof n === "number" ? n : null;
  }

  // Records: confirm each named record exists.
  const records: Record<string, number> = {};
  for (const r of prereqs.records) {
    const got = (call(["audiences", "records", "get", "--entity-type", r.entityType, "--ids", String(r.recordId)]) as { data?: Array<{ recordId: number }> }).data ?? [];
    if (!got.some((x) => x.recordId === r.recordId)) throw new FactoryError(`prereqs.json: record ${r.key} (${r.entityType} ${r.recordId}) doesn't exist in this workspace`);
    records[r.key] = r.recordId;
  }

  const setup = SetupRecord.parse({
    appliedAt: nowIso(),
    fields,
    audiences,
    existingAudiences: planExistingAudienceIds(existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : ""),
    audienceCounts,
    records,
    external: prereqs.external.map((x) => ({ ...x, status: "pending", value: null })),
  });
  writeJson(join(dir, "setup.json"), signRecord(f.root, setup as unknown as Record<string, unknown>));
  appendEvent(f, ref, "note", { setup: { fields: Object.keys(fields).length, audiences: Object.keys(audiences).length, records: Object.keys(records).length, external: setup.external.length } }, "gate_a");
  return { fieldBudgetWaiver: waiver, tableConsent };
}
