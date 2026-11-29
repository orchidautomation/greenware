import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clayx } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, readJson, writeJson } from "./fsutil.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { appendEvent, loadPlay, type PlayRef, playDir } from "./play.ts";
import { AUDIENCE_COUNT_QUERY, ClayRecordIds, Prereqs, SetupRecord } from "./schemas.ts";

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

function verifyAudienceCut(a: Prereqs["audiences"][number], call: (args: string[]) => unknown) {
  if (!a.query) return;
  const scope = ["--entity-type", a.entityType, "--filter", JSON.stringify(a.filter)];
  const fail = (why: string): never => {
    throw new FactoryError("Gate A can't approve " + JSON.stringify(a.name) + ": " + why + ". Fix the DSL/AST pair in Plan, then approve again.");
  };
  const count = (args: string[]) => {
    const n = (call(["audiences", "records", "search-count", ...args]) as { count?: unknown } | undefined)?.count;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : fail("Clay did not return a valid count");
  };
  const dslCount = count(["--query", a.query]);
  const astCount = count(scope);
  if (dslCount !== astCount) fail("DSL count " + dslCount + " differs from AST count " + astCount);
  if (!astCount) return;

  const limit = Math.min(astCount, CUT_SAMPLE_SIZE);
  const sample = ClayRecordIds.safeParse(call(["audiences", "records", "search-ids", ...scope, "--limit", String(limit)]));
  const ids = sample.success ? sample.data.data : fail("Clay did not return a valid AST record ID sample");
  if (ids.length !== limit || new Set(ids).size !== limit) fail("Clay did not return a valid AST record ID sample");
  const [, , predicate] = AUDIENCE_COUNT_QUERY.exec(a.query) ?? [];
  const samplePredicate = "id in (" + ids.join(", ") + ")";
  const sampleQuery = "count from " + a.entityType + " where " + (predicate ? "(\n" + predicate + "\n) and " : "") + samplePredicate;
  if (count(["--query", sampleQuery]) !== ids.length) fail("the DSL does not match all sampled AST record IDs despite equal counts");
}

export function applySetup(f: Factory, ref: PlayRef): SetupRecord {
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

  // Fields: reuse by exact name, otherwise create.
  const fields: Record<string, string> = {};
  for (const entityType of ["people", "companies"] as const) {
    const wanted = prereqs.fields.filter((x) => x.entityType === entityType);
    if (!wanted.length) continue;
    const existing = new Map(((call(["audiences", "fields", "list", "--entity-type", entityType, "--include-system"]) as { data?: Array<{ id: string; name: string }> }).data ?? []).map((x) => [x.name, x.id]));
    for (const fld of wanted) {
      const id = existing.get(fld.name) ?? (call(["audiences", "fields", "create", "--entity-type", entityType, "--name", fld.name, "--data-type", fld.dataType]) as { id: string }).id;
      fields[fld.name] = id;
    }
  }

  // Audiences: reuse by exact name, otherwise save. "field:<name>=<value>" filters on a field made above.
  const audiences: Record<string, string> = {};
  for (const entityType of ["people", "companies"] as const) {
    const wanted = prereqs.audiences.filter((x) => x.entityType === entityType);
    if (!wanted.length) continue;
    for (const a of wanted) {
      let filter: unknown = a.filter;
      if (typeof a.filter === "string") {
        const [, ref_, value] = /^field:(.+?)=(.*)$/.exec(a.filter)!;
        const fieldId = fields[ref_!];
        if (!fieldId) throw new FactoryError(`prereqs.json: audience "${a.name}" filters on field "${ref_}", which isn't one of this play's fields`);
        const dp = DATA_PATH[entityType];
        filter = {
          type: "GroupOp",
          combinationMode: "And",
          items: [{ type: "BinOp", key: fieldId, dataPath: [dp.path, "field", fieldId], operator: "Equal", value, entityType: dp.entity }],
        };
      }
      const id =
        saved.get(entityType + ":" + a.name) ??
        (call(["audiences", "create", "--entity-type", entityType, "--name", a.name, "--description", a.description, "--filter", JSON.stringify(filter)]) as { id: string }).id;
      audiences[a.name] = id;
    }
  }

  // The real size of each audience, next to what Plan expected (counts are free reads).
  const audienceCounts: Record<string, number | null> = {};
  for (const a of prereqs.audiences) {
    const id = audiences[a.name];
    if (!id) continue;
    const r = clayx(["audiences", "records", "search-count", "--entity-type", a.entityType, "--audience-id", id], o);
    const n = (r.json as { count?: unknown } | undefined)?.count;
    audienceCounts[a.name] = r.exitCode === 0 && typeof n === "number" ? n : null;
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
    audienceCounts,
    records,
    external: prereqs.external.map((x) => ({ ...x, status: "pending", value: null })),
  });
  writeJson(join(dir, "setup.json"), signRecord(f.root, setup as unknown as Record<string, unknown>));
  appendEvent(f, ref, "note", { setup: { fields: Object.keys(fields).length, audiences: Object.keys(audiences).length, records: Object.keys(records).length, external: setup.external.length } }, "gate_a");
  return setup;
}
