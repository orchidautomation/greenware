import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { type Factory, FactoryError } from "./factory.ts";
import { signRecord } from "./integrity.ts";
import { ApprovedCopy } from "./approved-files.ts";
import { readFile, writeJson } from "./fsutil.ts";
import { DraftValues } from "./draft-values.ts";
import { GateReview } from "./gate-steps.ts";
import { MadeEvents } from "./made-guard.ts";
import { AudienceChanges } from "./gate-asks.ts";
import { GatePreviews } from "./gates.ts";
import { NotedRows } from "./person-rows.ts";
import { ReadOnlyFunctions } from "./read-only-functions.ts";
import { RepsRecord } from "./reps.ts";
import { RequirementsFile } from "./requirements.ts";
import { CachedVersion } from "./test-guard.ts";
import { Approval, AudienceRecipesFile, AuditRecord, Breakdown, BuildRecord, Contract, KeptAgreed, ListCheck, PlayState, Prereqs, QuestionsFile, SearchSize, SegmentCount, SetupRecord, SnapshotRecord, SpentRecord, Verification } from "./schemas.ts";

/**
 * The one writer for the play artifacts stage agents and the engine share (ORCHID-568). Every file named here is
 * read back with the same schema, so a write that doesn't parse is refused before it reaches the disk: by
 * writeArtifact for the engine's own writes, and at stage end (stageArtifactErrors) for what an agent wrote.
 * The engine's signed records go through writeSignedRecord, below.
 */
export const SHARED_ARTIFACTS = ["breakdown.json", "questions.json", "requirements.json", "contract.json", "prereqs.json", "build.json", "verification.json", "audit.json"] as const;
export type SharedArtifact = (typeof SHARED_ARTIFACTS)[number];

/** Looked up when used, not at load: requirements.ts and questions.ts import each other through this module. */
function schemaFor(name: SharedArtifact): z.ZodType {
  switch (name) {
    case "breakdown.json":
      return Breakdown;
    case "questions.json":
      return QuestionsFile;
    case "requirements.json":
      return RequirementsFile;
    case "contract.json":
      return Contract;
    case "prereqs.json":
      return Prereqs;
    case "build.json":
      return BuildRecord;
    case "verification.json":
      return Verification;
    case "audit.json":
      return AuditRecord;
  }
}

/** The fix to name next to a schema error, where the field says more than "invalid": who owns that value. */
function hint(name: SharedArtifact, path: (string | number)[], value: unknown): string | null {
  if (name === "contract.json" && path[0] === "assertions" && path[2] === "status") {
    const id = (value as { assertions?: { id?: unknown }[] })?.assertions?.[path[1] as number]?.id;
    return `An assertion's status is pending, claimed, passed, step_tested, failed or unverified, and only Verify changes it. A waiver is the person's call at Gate A (gw approve <play> --gate A --waive-gold "<reason>"), not a contract status${typeof id === "string" ? `: leave ${id} pending. Gate A asks the person for its records or a waiver itself` : ""}`;
  }
  return null;
}

/** Each way `value` fails `name`'s schema, as `<file>: <field>: <message>` plus the fix when one is known. Empty when it parses. */
export function artifactSchemaProblems(name: SharedArtifact, value: unknown): string[] {
  const r = schemaFor(name).safeParse(value);
  if (r.success) return [];
  return r.error.issues.slice(0, 5).map((i) => {
    const h = hint(name, i.path as (string | number)[], value);
    return `${name}: ${i.path.join(".") || "(top level)"}: ${i.message}${h ? `. ${h}` : ""}`;
  });
}

/**
 * Write one shared artifact, refusing a value its readers would reject. Nothing is written on refusal, so the file
 * keeps what it held. Returns the parsed value (with the schema's defaults) that was written.
 */
export function writeArtifact<T>(dir: string, name: SharedArtifact, value: T): T {
  const problems = artifactSchemaProblems(name, value);
  if (problems.length) throw new FactoryError(`Refusing to write ${join(dir, name)}: ${problems.join("; ")}`);
  writeJson(join(dir, name), value);
  return value;
}

function stampOf(path: string): string {
  try {
    return createHash("sha256").update(readFile(path)).digest("hex");
  } catch {
    return "can't be read";
  }
}

/** The bytes' hash of every shared artifact in `dir` (null when absent), taken when a stage attempt starts. */
export function sharedArtifactStamps(dir: string): Record<SharedArtifact, string | null> {
  const out = {} as Record<SharedArtifact, string | null>;
  for (const name of SHARED_ARTIFACTS) {
    const p = join(dir, name);
    out[name] = existsSync(p) ? stampOf(p) : null;
  }
  return out;
}

/**
 * At stage end: every shared artifact this attempt created or changed must parse with its readers' schema, whichever
 * stage owns it. A file the attempt didn't touch isn't judged, so a play planned under an older gw keeps running
 * until a stage rewrites that file (gw recheck reports it meanwhile). `refused` names files an earlier flawed attempt of
 * this stage was refused for: a retry that leaves one as it was is still judged on it. Returns validation errors.
 */
export function stageArtifactErrors(dir: string, before: Record<SharedArtifact, string | null>, refused: readonly SharedArtifact[] = []): string[] {
  const now = sharedArtifactStamps(dir);
  const errors: string[] = [];
  for (const name of SHARED_ARTIFACTS) {
    if (now[name] === null || (now[name] === before[name] && !refused.includes(name))) continue;
    let value: unknown;
    try {
      value = JSON.parse(readFile(join(dir, name)));
    } catch (e) {
      errors.push(`${name} was written by this stage but isn't valid JSON (${(e as Error).message.split("\n")[0]}): rewrite it as JSON`);
      continue;
    }
    for (const p of artifactSchemaProblems(name, value)) errors.push(`${p} (written by this stage: fix it, every reader parses it with this schema)`);
  }
  return errors;
}

/**
 * The records only the engine writes, signed with the factory secret. Each is read back by verifying the signature and
 * parsing with the schema named here (approvals/A.json and approvals/B.json are both "approval", and each play has a "spent record").
 */
export const SIGNED_RECORDS = ["state.json", "setup.json", "snapshot.json", "approval", "segment-count.json", "search-size.json", "audience-recipes.json", "made-events.json", "read-only-functions.json", "workflow version", "gate review", "audience-changes.json", "gate-preview.json", "person-rows.json", "reps.json", "spent record", "list check", "agreed.json", "draft-values.json", "approved copy"] as const;
export type SignedRecord = (typeof SIGNED_RECORDS)[number];

function signedSchemaFor(kind: SignedRecord): z.ZodType {
  switch (kind) {
    case "state.json":
      return PlayState;
    case "setup.json":
      return SetupRecord;
    case "snapshot.json":
      return SnapshotRecord;
    case "approval":
      return Approval;
    case "list check":
      return ListCheck;
    case "segment-count.json":
      return SegmentCount;
    case "search-size.json":
      return SearchSize;
    case "audience-recipes.json":
      return AudienceRecipesFile;
    case "made-events.json":
      return MadeEvents;
    case "read-only-functions.json":
      return ReadOnlyFunctions;
    case "audience-changes.json":
      return AudienceChanges;
    case "gate-preview.json":
      return GatePreviews;
    case "reps.json":
      return RepsRecord;
    case "workflow version":
      return CachedVersion;
    case "gate review":
      return GateReview;
    case "person-rows.json":
      return NotedRows;
    case "spent record":
      return SpentRecord;
    case "agreed.json":
      return KeptAgreed;
    case "draft-values.json":
      return DraftValues;
    case "approved copy":
      return ApprovedCopy;
  }
}

/**
 * Sign `record` and write it to `path`, refusing a record its readers would reject. The signed object, mac included, is
 * what readers parse, so that is what's checked; the bytes written are exactly the signed object, never the parse
 * output, so a signature always covers what's on disk. Nothing is written on refusal: the caller's gate decision, to-do
 * or count isn't recorded, and the file keeps what it held. Returns the signed record.
 */
export function writeSignedRecord<T extends Record<string, unknown>>(f: Factory, path: string, kind: SignedRecord, record: T): T & { mac: string } {
  const signed = signRecord(f.root, record);
  const r = signedSchemaFor(kind).safeParse(signed);
  if (!r.success) {
    const issues = r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`).join("; ");
    throw new FactoryError(`Refusing to write ${path}: the engine built a ${kind === "approval" ? "gate approval" : kind} its readers would reject (${issues}). This is a Greenware bug: report it with this message; nothing was recorded.`);
  }
  writeJson(path, signed);
  return signed;
}
