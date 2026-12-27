import { writeSignedRecord } from "./artifacts.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { clayx, type ClayCallOptions, definitelyNotAccepted } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { badFileError, nowIso, readJson, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { isGateApproved, loadApproval } from "./gates.ts";
import { hasFactorySecret, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { writeNativeOps } from "./handoff.ts";
import { sameApproval, unconfirmedMessage } from "./journal.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { type FactoryConfig, SearchContract, SearchSize } from "./schemas.ts";

/**
 * One-off searches: Spec writes search.json (one Clay Search query and a result cap), the engine sizes it
 * (a preview count, or unknown) before Gate A, and after approval the engine pages it once into run output.
 * Nothing is written to the client's Clay workspace.
 */

/** Clay's search skill: ask before a pull leaves less than this share of the period's results quota. */
const QUOTA_FLOOR = 0.15;
const PAGE_MAX = 500;
/** Clay reports the quota only on a page, so the first page is one record: the guard then sees the quota before any real pull. */
const PROBE_LIMIT = 1;

function readContract(dir: string) {
  const path = join(dir, "search.json");
  try {
    const text = readFileSync(path, "utf8");
    return { text, contract: SearchContract.parse(JSON.parse(text)) };
  } catch (e) {
    throw badFileError(path, e, "Write the search contract before sizing it.");
  }
}

export function validateSearchContract(dir: string, config: FactoryConfig): string[] {
  try {
    const { contract } = readContract(dir);
    return contract.maxResults > config.maxSearchResultsPerPlay
      ? [`search.json: maxResults ${contract.maxResults} is over the factory's maxSearchResultsPerPlay (${config.maxSearchResultsPerPlay}); ask for fewer results`]
      : [];
  } catch (e) {
    return [(e as Error).message];
  }
}

function inputs(f: Factory, ref: PlayRef, stage: "spec" | "gate_a" | "publish") {
  const state = loadPlay(f, ref);
  if (state.deliverable !== "one_off_search" || state.stage !== stage || state.status !== (stage === "gate_a" ? "gate" : "running")) {
    throw new FactoryError(`The search ${stage === "spec" ? "size" : stage === "gate_a" ? "approval" : "run"} must happen at ${stage} of a one-off search play.`);
  }
  const specRun = state.attempts.filter((a) => a.stage === "spec").at(-1)?.runId;
  if (!specRun) throw new FactoryError("No signed search spec attempt to bind the size to.");
  const dir = playDir(f, ref);
  const { text, contract } = readContract(dir);
  const spec = readFileSync(join(dir, "spec.md"), "utf8");
  const client = loadClient(f, ref.client);
  if (!client.clayWorkspaceId) throw new FactoryError("Pin the client's Clay workspace before sizing a search.");
  const binding = { play: refString(ref), workspace: client.clayWorkspaceId, mode: f.config.clay, specRun, contractHash: sha256([spec, text]) };
  const options: ClayCallOptions = { factory: f, client, stage, play: ref, mode: f.config.clay };
  return { dir, contract, binding, options };
}

function errorCode(stderr: string): string {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error?: { code?: string } }).error?.code ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** After Spec: a preview count when the workspace offers one, else unknown (never zero, never rows). */
export function sizeSearch(f: Factory, ref: PlayRef): string[] {
  try {
    const { dir, contract, binding, options } = inputs(f, ref, "spec");
    const path = join(dir, "search-size.json");
    rmSync(path, { force: true });
    const r = clayx(["searches", "preview", "create", "--entity-type", contract.entityType, "--query", contract.query], options);
    if (r.exitCode !== 0 && errorCode(r.stderr) === "validation_error") return ["Clay rejected the search query; fix search.json against gw clay searches query-mode reference."];
    const totalCount = r.exitCode === 0 ? z.object({ preview: z.object({ totalCount: z.number().int().nonnegative() }) }).parse(r.json).preview.totalCount : null;
    writeSignedRecord(f, path, "search-size.json", { ...binding, sizedAt: nowIso(), totalCount, ...(totalCount === null ? { unknownReason: errorCode(r.stderr) } : {}) });
    return [];
  } catch (e) {
    return [`Search size: ${(e as Error).message}`];
  }
}

/** The signed size for the current contract and spec attempt; throws when it is missing or stale. */
export function checkSearchSize(f: Factory, ref: PlayRef, stage: "gate_a" | "publish"): SearchSize {
  const { dir, binding } = inputs(f, ref, stage);
  const path = join(dir, "search-size.json");
  if (!existsSync(path)) throw new FactoryError("No signed search-size.json; run Spec again.");
  const size = readJson(path, SearchSize, "Run Spec again to size this search.");
  if (!verifyRecord(f.root, size)) {
    if (!hasFactorySecret(f.root)) throw new FactoryError(`${unverifiedRecordProblem(f.root, "search-size.json")}. Copy the original .greenware/secret in, then run Spec again.`);
    throw new FactoryError("The signed search size does not match this play, workspace, spec or contract. Run Spec again.");
  }
  if (Object.entries(binding).some(([k, v]) => size[k as keyof typeof binding] !== v)) {
    throw new FactoryError("The signed search size does not match this play, workspace, spec or contract. Run Spec again.");
  }
  return size;
}

const Handle = z.object({ searchId: z.string().min(1), sourceType: z.enum(["people", "companies"]) });
const Quota = z.object({ limit: z.number().nonnegative(), used: z.number().nonnegative(), remaining: z.number().nonnegative(), resetsAt: z.string() });
const Page = z.object({
  data: z.array(z.record(z.string(), z.unknown())),
  hasMore: z.boolean(),
  sourceType: z.enum(["people", "companies"]),
  exhaustionReason: z.string().optional(),
  periodQuota: Quota.optional(),
});
const searchJournal = (f: Factory, ref: PlayRef): string => join(f.root, ".greenware", "search-runs", ref.client, `${ref.id}.json`);

/** resumable: the first page was refused outright, so the handle's forward-only iterator hasn't moved and the same search can be paged again. */
const Journal = z.object({ review: z.string(), approvedAt: z.string().optional(), searchId: z.string().optional(), resumable: z.boolean().optional() });

/**
 * Whether running this search again after a failure continues it: nothing was started, or Clay refused the first page and
 * the same handle is still unspent. Once a page came back its records were paid for, and Clay's iterator can't be read again.
 */
export function searchGoesOn(f: Factory, ref: PlayRef): boolean {
  const journal = searchJournal(f, ref);
  if (!existsSync(journal)) return true;
  const { resumable, searchId } = readJson(journal, Journal);
  return Boolean(resumable && searchId);
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * After Gate A (a system stage): page the approved query once, up to its approved cap, stopping before the
 * period's results quota falls under 15%. Clay reports that quota only on a page, so the first page is a one-record
 * probe and the guard applies from the second page on, to everything past the probe. Clay's iterator is forward-only and every page counts against
 * the quota, so a run that paged is never repeated automatically. The journal is released when Clay definitely
 * refused the create and kept when the answer is ambiguous; a new Gate A approval supersedes a journal that holds
 * no handle (or a handle whose first page was refused).
 */
export function runSearch(f: Factory, ref: PlayRef): string | null {
  const play = loadPlay(f, ref);
  if (!isGateApproved(f, play, "A")) return "Gate A is not approved for the current search contract";
  const { dir, contract, options } = inputs(f, ref, "publish");
  checkSearchSize(f, ref, "publish");
  const approval = loadApproval(f, play, "A")!;
  const cap = Math.min(contract.maxResults, f.config.maxSearchResultsPerPlay);
  const journal = searchJournal(f, play);
  let searchId: string | undefined;
  if (existsSync(journal)) {
    const prior = readJson(journal, Journal);
    if (prior.review === approval.artifactHash && existsSync(join(dir, "published.json"))) return null;
    if (prior.resumable && prior.searchId && prior.review === approval.artifactHash) {
      searchId = prior.searchId;
      writeJson(journal, { review: approval.artifactHash, approvedAt: approval.at, searchId });
    }
    else if ((!prior.searchId || prior.resumable) && !sameApproval(prior, approval)) rmSync(journal);
    else if (!prior.searchId) return unconfirmedMessage("Starting this search", "A", "the create ended without a confirmed handle");
    else return "A run of this search already started without finishing. Greenware won't page it again (pages count against the results quota); the partial records are in deliverables/results.json (stoppedBecause says why it stopped). To run the search again, start a new play.";
  }
  if (!searchId) {
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, JSON.stringify({ review: approval.artifactHash, approvedAt: approval.at }), { flag: "wx", mode: 0o600 });
    const created = clayx(["searches", "query-mode", "create", "--query", contract.query], options);
    const handle = Handle.safeParse(created.json);
    if (created.exitCode !== 0 && definitelyNotAccepted(created)) {
      rmSync(journal);
      return `Clay did not start the search (${errorCode(created.stderr)}). Nothing was started or paged; gw retry runs it again.`;
    }
    if (created.exitCode !== 0 || !handle.success || handle.data.sourceType !== contract.entityType) {
      return unconfirmedMessage("Starting this search", "A", created.exitCode ? `${errorCode(created.stderr)}, exit ${created.exitCode}` : "an unexpected response");
    }
    searchId = handle.data.searchId;
    writeJson(journal, { review: approval.artifactHash, approvedAt: approval.at, searchId });
  }
  const records: Record<string, unknown>[] = [];
  let quota: z.infer<typeof Quota> | undefined;
  let pages = 0;
  let stoppedBecause = "max_results";
  let failure: string | null = null;
  while (records.length < cap) {
    const limit = Math.min(pages ? PAGE_MAX : PROBE_LIMIT, cap - records.length);
    if (quota && quota.remaining - limit < QUOTA_FLOOR * quota.limit) {
      stoppedBecause = "quota_guard";
      break;
    }
    const r = clayx(["searches", "query-mode", "run", searchId, "--limit", String(limit)], { ...options, engineSearchId: searchId });
    const page = Page.safeParse(r.json);
    if (r.exitCode !== 0 || !page.success || page.data.sourceType !== contract.entityType) {
      if (!records.length && r.exitCode !== 0 && definitelyNotAccepted(r)) {
        writeJson(journal, { review: approval.artifactHash, approvedAt: approval.at, searchId, resumable: true });
        return `Clay refused the first page of the search (${errorCode(r.stderr)}); no page was used. gw retry pages the same search again.`;
      }
      failure = `Clay stopped the search after ${records.length} records (${r.exitCode ? errorCode(r.stderr) : "unexpected page"}); the partial results are saved and the search is not repeated.`;
      stoppedBecause = "error";
      break;
    }
    records.push(...page.data.data.slice(0, limit));
    pages++;
    quota = page.data.periodQuota ?? quota;
    if (!page.data.hasMore || !page.data.data.length) {
      stoppedBecause = page.data.exhaustionReason ?? "no_more_results";
      break;
    }
  }
  const ranAt = nowIso();
  writeJson(join(dir, "deliverables", "results.json"), {
    query: contract.query, entityType: contract.entityType, searchId, maxResults: cap, count: records.length, stoppedBecause,
    periodQuota: quota ?? null, ranAt, records,
  });
  const columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
  writeAtomic(join(dir, "deliverables", "results.csv"), [columns, ...records.map((r) => columns.map((c) => r[c]))].map((row) => row.map(csvCell).join(",")).join("\n") + "\n");
  if (failure) return failure;
  writeJson(join(dir, "published.json"), {
    deliverable: "one_off_search", results: "deliverables/results.json", count: records.length, stoppedBecause, searchId,
    approvedBy: approval.by, approvedAt: approval.at, ranAt,
  });
  writeNativeOps(f, play);
  return null;
}
