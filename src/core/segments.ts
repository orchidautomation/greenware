import { writeSignedRecord } from "./artifacts.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clayx, type ClayCallOptions, ClayUnavailableError, definitelyNotAccepted, throwIfClayUnavailable } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { listConditions, listError } from "./filter-lists.ts";
import { badFileError, nowIso, readJson, sha256, writeJson } from "./fsutil.ts";
import { canonical, signRecord, verifyRecord } from "./integrity.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { SegmentContract, SegmentCount } from "./schemas.ts";
import { verifyDslAstCut } from "./setup.ts";
import { loadStandards, standardApplies, standardsIn } from "./standards.ts";

function readContract(dir: string) {
  const path = join(dir, "segment.json");
  try {
    const text = readFileSync(path, "utf8");
    return { text, contract: SegmentContract.parse(JSON.parse(text)) };
  } catch (e) {
    throw badFileError(path, e, "Write the segment contract before requesting a count.");
  }
}

/** The filter's conditions that compare with a list Clay may not read as one. `own`: with the values, for what is shown and not saved. */
const listErrors = (dir: string, own: boolean) => listConditions(readContract(dir).contract.filter).map((c) => listError("segment.json: the filter", c, own));

/** The same for a segment waiting at Gate A. A contract that can't be read has a refusal of its own when it is saved. */
export function segmentListErrors(dir: string): string[] {
  try {
    return listErrors(dir, true);
  } catch {
    return [];
  }
}

export function validateSegmentContract(dir: string): string[] {
  try {
    return listErrors(dir, false);
  } catch (e) {
    return [(e as Error).message];
  }
}

function inputs(f: Factory, ref: PlayRef, stage: "spec" | "gate_a") {
  const state = loadPlay(f, ref);
  if (state.deliverable !== "segment" || state.stage !== stage || state.status !== (stage === "spec" ? "running" : "gate")) {
    throw new FactoryError(`The segment ${stage === "spec" ? "count" : "save"} must run at ${stage} of a segment play.`);
  }
  const specRun = state.attempts.filter((a) => a.stage === "spec").at(-1)?.runId;
  if (!specRun) throw new FactoryError("No signed segment spec attempt to bind the count to.");
  const dir = playDir(f, ref);
  const { text, contract } = readContract(dir);
  const spec = readFileSync(join(dir, "spec.md"), "utf8");
  const standards = loadStandards(f, ref.client);
  if (canonical(standards) !== canonical(standardsIn(dir))) throw new FactoryError("Client standards have changed; run Spec again.");
  const required = new Set(standards.filter((s) => standardApplies(spec, s.key)).flatMap((s) =>
    s.golden.filter((g) => g.entityType === contract.entityType).map((g) => `${s.key}:${g.recordId}`)));
  for (const g of contract.golden) {
    if (!required.delete(`${g.standard}:${g.recordId}`)) throw new FactoryError(`segment.json: unexpected or duplicate golden ${g.standard}:${g.recordId}`);
  }
  if (required.size) throw new FactoryError(`segment.json: missing golden membership expectations for ${[...required].join(", ")}`);
  const client = loadClient(f, ref.client);
  if (!client.clayWorkspaceId) throw new FactoryError("Pin the client's Clay workspace before counting a segment.");
  const binding = {
    play: refString(ref), workspace: client.clayWorkspaceId, mode: f.config.clay, specRun,
    contractHash: sha256([spec, text, canonical(standards)]),
  };
  const options: ClayCallOptions = { factory: f, client, stage, play: ref, mode: f.config.clay };
  return { dir, contract, binding, options };
}

function call(options: ClayCallOptions, args: string[]) {
  const r = clayx(args, options);
  if (r.exitCode !== 0) throwIfClayUnavailable(r);
  if (r.exitCode !== 0) throw new FactoryError(`clay ${r.classified.path.join(" ")} failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
  return r.json;
}

const Cursor = z.string().min(1).optional();
const IdsPage = z.object({ data: z.array(z.number().int().positive()), cursor: Cursor });
const ListPage = z.object({ data: z.array(z.object({ id: z.string().min(1), name: z.string() })), cursor: Cursor });

function* pages<T>(read: (cursor: string[]) => { data: T[]; cursor?: string }) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = read(cursor ? ["--cursor", cursor] : []);
    yield page.data;
    cursor = page.cursor;
    if (cursor) {
      if (seen.has(cursor) || !page.data.length) throw new FactoryError("Clay returned an incomplete or repeated page; cannot verify this segment.");
      seen.add(cursor);
    }
  } while (cursor);
}

/** Validation problems with the counted segment. Throws ClayUnavailableError when Clay could not be read, which says nothing about the contract. */
export function checkSegmentCount(f: Factory, ref: PlayRef): string[] {
  try {
    const { dir, contract, binding, options } = inputs(f, ref, "spec");
    const path = join(dir, "segment-count.json");
    rmSync(path, { force: true });
    const filter = ["--entity-type", contract.entityType, "--filter", JSON.stringify(contract.filter)];
    const { count } = verifyDslAstCut(contract, (args) => call(options, args), (why) => {
      throw new FactoryError(why + ". Fix the DSL query or its AST filter in segment.json so both describe the same records");
    });
    if (count < contract.count.min || count > contract.count.max) {
      return [`Segment count ${count} is outside the inclusive contract bounds ${contract.count.min}–${contract.count.max}.`];
    }
    if (contract.golden.length) {
      if (count > 100_000) return ["Golden membership cannot be verified within ten 10,000-ID pages; narrow the segment or request a ruling."];
      const ids = new Set<number>();
      const limit = String(Math.min(10_000, Math.max(100, Math.ceil(count / 10))));
      let requests = 0;
      for (const data of pages((cursor) => {
        if (++requests > 10) throw new FactoryError("Golden membership could not be verified in ten pages.");
        return IdsPage.parse(call(options, ["audiences", "records", "search-ids", ...filter, "--limit", limit, ...cursor]));
      })) {
        for (const id of data) ids.add(id);
      }
      if (ids.size !== count) return [`Clay returned ${ids.size} distinct member IDs for a count of ${count}; cannot verify golden membership.`];
      const wrong = contract.golden.filter((g) => ids.has(g.recordId) !== (g.membership === "include"));
      if (wrong.length) return wrong.map((g) => `Golden ${g.standard}: expected to ${g.membership} ${contract.entityType} ${g.recordId}, but the counted filter did not.`);
    }
    writeSignedRecord(f, path, "segment-count.json", { ...binding, countedAt: nowIso(), count, golden: contract.golden });
    return [];
  } catch (e) {
    if (e instanceof ClayUnavailableError) throw e;
    return [`Segment count: ${(e as Error).message}`];
  }
}

/** Every audience of one entity type whose trimmed, case-folded name is nameKey. */
function audiencesNamed(options: ClayCallOptions, entity: string, nameKey: string) {
  const found: { id: string; name: string }[] = [];
  for (const data of pages((cursor) => {
    const page = ListPage.safeParse(call(options, ["audiences", "list", "--entity-type", entity, ...cursor]));
    if (!page.success) throw new FactoryError("Clay did not return a valid audiences list; cannot check for duplicate segment names.");
    return page.data;
  })) {
    found.push(...data.filter((a) => a.name.trim().toLowerCase() === nameKey));
  }
  return found;
}

/** The filter keys that decide which records match. Clay may add others (ids and labels for its UI) on create. */
const FILTER_GRAMMAR = new Set(["type", "combinationMode", "items", "dataPath", "operator", "value", "subFieldKey", "timeUnit", "companyRole", "condition", "expression", "aggregation", "groupByPath"]);
const FILTER_ENTITY = { companies: "ACCOUNT", people: "CONTACT" } as const;

/**
 * Whether Clay's saved filter is the counted one, as Clay normalizes it (ORCHID-604): everything counted is there
 * unchanged (`entityType` in any casing), and whatever Clay added changes no match. An added `entityType` must be
 * the segment's own.
 */
function sameFilter(counted: unknown, saved: unknown, entity: keyof typeof FILTER_ENTITY, key = ""): boolean {
  if (key === "entityType" && typeof counted === "string") return typeof saved === "string" && saved.toUpperCase() === counted.toUpperCase();
  // A compared value is data, not grammar: it must be exactly what was counted.
  if (key === "value" || !counted || typeof counted !== "object") return canonical(counted) === canonical(saved);
  if (Array.isArray(counted)) return Array.isArray(saved) && saved.length === counted.length && counted.every((c, i) => sameFilter(c, saved[i], entity));
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
  const had = counted as Record<string, unknown>;
  const has = saved as Record<string, unknown>;
  return Object.entries(had).every(([k, v]) => sameFilter(v, has[k], entity, k)) &&
    Object.entries(has).every(([k, v]) => k in had || v === null ||
      (k === "entityType" ? String(v).toUpperCase() === FILTER_ENTITY[entity] : !FILTER_GRAMMAR.has(k)));
}

function isCountedAudience(saved: z.infer<typeof SavedAudience>, contract: SegmentContract): boolean {
  return saved.name === contract.name && saved.entityType.toLowerCase() === contract.entityType && sameFilter(contract.filter, saved.filter, contract.entityType);
}

const SavedAudience = z.object({ id: z.string().min(1), name: z.string(), entityType: z.string(), filter: z.record(z.string(), z.unknown()) });
const Claim = z.object({ intent: z.string(), id: z.string().min(1).optional() });

export function saveSegment(f: Factory, ref: PlayRef, report?: (line: string) => void): string {
  const { dir, contract, binding, options } = inputs(f, ref, "gate_a");
  const countFile = join(dir, "segment-count.json");
  if (!existsSync(countFile)) throw new FactoryError("No signed segment-count.json; run Spec again.");
  const evidence = readJson(countFile, SegmentCount, "Run Spec again to count this segment.");
  if (!verifyRecord(f.root, evidence) || Object.entries(binding).some(([k, v]) => evidence[k as keyof typeof binding] !== v) ||
    evidence.count < contract.count.min || evidence.count > contract.count.max || canonical(evidence.golden) !== canonical(contract.golden)) {
    throw new FactoryError("The signed segment count does not match this play, workspace, spec or contract. Run Spec again.");
  }
  const { count: live, tolerance } = verifyDslAstCut(contract, (args) => call(options, args), (why) => {
    throw new FactoryError(`Gate A can't save "${contract.name}": ${why}. Nothing was saved; reject Gate A to revise the DSL/AST pair.`);
  });
  if (tolerance) report?.(`${JSON.stringify(contract.name)}: ${tolerance}`);
  if (live < contract.count.min || live > contract.count.max) {
    throw new FactoryError(`Gate A can't save "${contract.name}": the filter now matches ${live} records, outside the contract bounds ${contract.count.min}–${contract.count.max}. Nothing was saved; reject Gate A to revise.`);
  }
  const claims = join(f.root, ".greenware", "segment-saves");
  const nameKey = contract.name.trim().toLowerCase();
  const path = join(claims, sha256([binding.mode, binding.workspace, nameKey]) + ".json");
  const claim = existsSync(path) ? readJson(path, Claim) : null;
  const intent = evidence.mac;
  if (claim && (claim.intent !== intent || !claim.id)) {
    throw new FactoryError(`Segment name "${contract.name}" is already reserved or a previous create is unconfirmed. Reconcile ${path} with Clay; no create was retried.`);
  }
  const reservation = { play: binding.play, workspace: binding.workspace, mode: binding.mode, name: contract.name, intent };
  for (const entity of ["companies", "people"]) {
    if (audiencesNamed(options, entity, nameKey).some((a) => a.id !== claim?.id)) {
      throw new FactoryError(`An audience named "${contract.name}" already exists. Choose a new segment name; no audience was changed.`);
    }
  }
  let result: unknown;
  if (claim?.id) {
    result = call(options, ["audiences", "get", claim.id]);
  } else {
    mkdirSync(claims, { recursive: true });
    try {
      writeFileSync(path, JSON.stringify(reservation), { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      throw new FactoryError(`Another approval reserved segment "${contract.name}". No create was sent.`);
    }
    const r = clayx(["audiences", "create", "--entity-type", contract.entityType, "--name", contract.name, "--filter", JSON.stringify(contract.filter)], { ...options, engineSegmentSave: true });
    if (r.exitCode === 0) result = r.json;
    else {
      const failed = `Segment creation failed (exit ${r.exitCode}): ${r.stderr.trim()}`;
      if (definitelyNotAccepted(r)) {
        rmSync(path, { force: true });
        throw new FactoryError(`${failed}. Nothing was approved.`);
      }
      const named = audiencesNamed(options, contract.entityType, nameKey);
      if (named.length > 1) throw new FactoryError(`${failed}. Clay now holds ${named.length} audiences named "${contract.name}" (${named.map((a) => a.id).join(", ")}); remove the extras in Clay, then approve again. No create was retried.`);
      if (!named.length) {
        rmSync(path, { force: true });
        throw new FactoryError(`${failed}. Clay has no audience named "${contract.name}", so nothing was created. Nothing was approved.`);
      }
      result = call(options, ["audiences", "get", named[0]!.id]);
      const exact = SavedAudience.safeParse(result);
      if (!exact.success || !isCountedAudience(exact.data, contract)) {
        rmSync(path, { force: true });
        throw new FactoryError(`${failed}. An audience named "${contract.name}" (${named[0]!.id}) exists in Clay but isn't the counted segment; it wasn't changed. Choose a new segment name.`);
      }
    }
  }
  const saved = SavedAudience.safeParse(result);
  if (!saved.success || !isCountedAudience(saved.data, contract) || (claim?.id && saved.data.id !== claim.id)) {
    throw new FactoryError("Clay did not confirm the exact counted segment. Reconcile the reserved name in Clay; no update or second create was sent.");
  }
  const id = saved.data.id;
  if (!claim) writeJson(path, { ...reservation, id });
  writeJson(join(dir, "segment-saved.json"), signRecord(f.root, { play: binding.play, id, name: contract.name, entityType: contract.entityType, count: evidence.count, countMac: intent }));
  return id;
}
