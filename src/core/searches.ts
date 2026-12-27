import { writeSignedRecord } from "./artifacts.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import { clayx, type ClayCallOptions, definitelyNotAccepted, notFound } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { badFileError, nowIso, readFile, readJson, sha256, writeAtomic, writeJson } from "./fsutil.ts";
import { isGateApproved, loadApproval } from "./gates.ts";
import { hasFactorySecret, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { writeNativeOps } from "./handoff.ts";
import { sameApproval } from "./journal.ts";
import { createExclusive } from "./lease.ts";
import { type LedgerCall, type LedgerStart, readLedger, unanswered } from "./ledger.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { lostOfClient } from "./spent-record.ts";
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

/**
 * How far a search got, written before each request so a run cut short says what it had asked for. `paged`: records
 * received and saved. `lost`: the most records that requests without an answer can have used. `asking`: the size of a
 * page asked for and not saved yet. `ended`: why it can't go on. An older gw wrote no `paged`, so how far its search
 * got isn't known, unless it says `resumable`: its first page was refused, so nothing was used.
 */
const Journal = z.object({
  review: z.string(),
  approvedAt: z.string().optional(),
  searchId: z.string().optional(),
  resumable: z.boolean().optional(),
  paged: z.number().int().nonnegative().optional(),
  lost: z.number().int().nonnegative().default(0),
  asking: z.number().int().positive().optional(),
  /** How many requests for this search the ledger held before that one. */
  askedAfter: z.number().int().nonnegative().optional(),
  ended: z.string().optional(),
});
type Journal = z.infer<typeof Journal>;

/** An agent may read this message, so it doesn't ask for a file to be moved: a person's steps are in the docs. */
export const PERSON_LOOKS = 'A person has to look at that file first: the steps are under "A one-off search stopped before its end" at https://docs.greenware.sh/reference/troubleshooting';

/**
 * The record of an earlier start of this search. `at` is null when nothing was started, or nothing was paid for. A record
 * that is missing, empty or unreadable, or doesn't say which search it is of, says nothing itself, so that takes the ledger
 * without a page request that Clay may have run, and no saved results. When all of the search is saved it only has to be
 * finished. Otherwise `unknown` says what was paid for already: starting over would pay for it again.
 */
function readJournal(f: Factory, ref: PlayRef): { at: Journal | null; unknown?: string } {
  const path = searchJournal(f, ref);
  const text = existsSync(path) ? readFile(path).trim() : null;
  let read: Journal | null = null;
  try {
    if (text) read = Journal.parse(JSON.parse(text));
  } catch {
    /* said below */
  }
  if (read?.searchId || read?.ended) return { at: read };
  const file = join(playDir(f, ref), "deliverables", "results.json");
  const pages = paidPages(f, ref);
  if (!pages.length && !existsSync(file)) return { at: read };
  const all = allSaved(f, ref, file, pages);
  if (all) return { at: all };
  let saved = "No results are saved";
  if (existsSync(file)) {
    try {
      const n = readJson(file, z.object({ records: z.array(z.unknown()) })).records.length;
      saved = `${n} record${n === 1 ? " is" : "s are"} saved in deliverables/results.json`;
    } catch {
      saved = "deliverables/results.json is there but can't be read";
    }
  }
  const up = pages.reduce((sum, c) => sum + (Number(c.args[c.args.indexOf("--limit") + 1]) || PAGE_MAX), 0);
  const paid = pages.length ? `gw's ledger has ${pages.length} page${pages.length === 1 ? "" : "s"} of it, for up to ${up} record${up === 1 ? "" : "s"} already paid for from the workspace's results quota` : "those were already paid for from the workspace's results quota";
  return { at: null, unknown: `gw's own record of how far it got (${relative(f.root, path)}) ${text === null ? "is missing" : read ? "doesn't say which search it is of" : text ? "can't be read" : "is empty"}. ${saved}, and ${paid}` };
}

/**
 * The record of a search whose every page is saved, made again from results.json and the ledger: only when both are of
 * one search, asked for after this approval, and results.json answers what was approved, says why it was complete and
 * holds as many records as it says it does.
 */
function allSaved(f: Factory, ref: PlayRef, file: string, pages: readonly { args: string[]; ts: string }[]): Journal | null {
  try {
    const approval = loadApproval(f, loadPlay(f, ref), "A");
    const { contract } = readContract(playDir(f, ref));
    const saved = readJson(file, Results.extend({ query: z.string(), entityType: z.string(), maxResults: z.number(), count: z.number(), mayBeMissing: z.number().int().nonnegative().default(0), paidNotHere: z.number().int().nonnegative().default(0) }));
    const cap = Math.min(contract.maxResults, f.config.maxSearchResultsPerPlay);
    const same = saved.query === contract.query && saved.entityType === contract.entityType && saved.maxResults === cap && saved.count === saved.records.length;
    if (!approval || !same || [UNFINISHED, "error"].includes(saved.stoppedBecause)) return null;
    if (!pages.length || !pages.every((c) => c.args[3] === saved.searchId && c.ts >= approval.at)) return null;
    return { review: approval.artifactHash, approvedAt: approval.at, searchId: saved.searchId, paged: saved.records.length + saved.paidNotHere, lost: saved.mayBeMissing };
  } catch {
    return null; // then what was paid for is said, and nothing is asked for
  }
}

/** This play's requests for a page that Clay ran, or may have. One it refused used nothing. */
function paidPages(f: Factory, ref: PlayRef): { args: string[]; ts: string }[] {
  const { calls, interrupted, inFlight, resolved } = readLedger(f, ref.client, Date.now(), lostOfClient(f, ref.client));
  return [
    ...calls.filter((c) => !c.denied && (c.exitCode === 0 || unanswered(c)) && c.resolution?.outcome !== "did-not-happen"),
    ...interrupted, ...inFlight, ...resolved.filter((c) => c.resolution.outcome === "happened"),
  ].filter((c) => c.play === refString(ref) && c.mode === f.config.clay && c.args.slice(0, 3).join(" ") === "searches query-mode run");
}

/** Whether running this search again after a failure loses nothing: no page was asked for without an answer, and it hasn't ended. */
export function searchGoesOn(f: Factory, ref: PlayRef): boolean {
  const { at, unknown } = readJournal(f, ref);
  if (unknown) return false;
  return !at?.searchId || (at.asking === undefined && !at.ended && (at.paged !== undefined || at.resumable === true));
}

/** Starts the message of a search that is over before its end: next.ts names a new play for it. */
export const SEARCH_ENDED = "This search ended early and can't go on";

const Results = z.object({
  searchId: z.string(),
  stoppedBecause: z.string(),
  periodQuota: Quota.nullable(),
  records: z.array(z.record(z.string(), z.unknown())),
  earlierResults: z.string().optional(),
});
/** `stoppedBecause` while there is more to page. */
const UNFINISHED = "unfinished";
const NEW_PLAY = "to get the rest, start a new play. It pages from the first record, and that counts against the quota again.";

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * After Gate A (a system stage): page the approved query once, up to its approved cap, stopping before the
 * period's results quota falls under 15%. Clay reports that quota only on a page, so the first page of each run is a
 * one-record probe and the guard applies from the next one on, to everything past the probe. Clay's iterator is
 * forward-only and every page counts against the quota, so each page is saved as it arrives and none is asked for twice:
 * a run cut short goes on from the page after the last one asked for. A page that got no answer may have been used, so it
 * counts against the cap in full and the results say how many records may be missing.
 */
export function runSearch(f: Factory, ref: PlayRef): string | null {
  const play = loadPlay(f, ref);
  if (!isGateApproved(f, play, "A")) return "Gate A is not approved for the current search contract";
  const { dir, contract, options } = inputs(f, ref, "publish");
  checkSearchSize(f, ref, "publish");
  const approval = loadApproval(f, play, "A")!;
  const cap = Math.min(contract.maxResults, f.config.maxSearchResultsPerPlay);
  const path = searchJournal(f, play);
  const stamp = { review: approval.artifactHash, approvedAt: approval.at };
  const before = readJournal(f, play);
  if (before.unknown) return `${SEARCH_ENDED}: ${before.unknown}. gw won't run it again, and leaves what is saved as it is; ${NEW_PLAY}`;
  let { at } = before;
  if (at && at.review === approval.artifactHash && existsSync(join(dir, "published.json"))) {
    if (!existsSync(join(dir, "ops.md"))) writeNativeOps(f, play);
    return null;
  }
  if (at?.ended) return at.ended;
  if (at?.resumable) at = { ...at, resumable: undefined, paged: 0 };
  const unused = !at?.searchId || (at.paged === 0 && !at.lost && !at.asking);
  // Without a handle no page can have been asked for, and a new approval may be for another query.
  if (at && unused && (!at.searchId || !sameApproval(at, approval))) at = null;

  if (!at) {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    if (!createExclusive(path, JSON.stringify(stamp), true)) return "Another run of this play is starting its search. Nothing was started; gw retry goes on from it.";
    const created = clayx(["searches", "query-mode", "create", "--query", contract.query], options);
    const handle = Handle.safeParse(created.json);
    if (created.exitCode !== 0 && definitelyNotAccepted(created)) {
      rmSync(path);
      return `Clay did not start the search (${errorCode(created.stderr)}). Nothing was started or paged; gw retry runs it again.`;
    }
    if (created.exitCode !== 0 || !handle.success || handle.data.sourceType !== contract.entityType) {
      return `Clay didn't confirm that it started the search (${created.exitCode ? `${errorCode(created.stderr)}, exit ${created.exitCode}` : "an unexpected response"}). No page was asked for, so nothing was used; gw retry starts it again.`;
    }
    at = { ...stamp, searchId: handle.data.searchId, paged: 0, lost: 0 };
    writeJson(path, at, true);
  }

  const searchId = at.searchId!;
  const file = join(dir, "deliverables", "results.json");
  const saved = savedResults(file, searchId);
  // Records of another search were paid for as well: they keep their own files.
  const earlier = saved ? saved.earlierResults : setAside(file);
  const records = saved?.records ?? [];
  let quota = saved?.periodQuota ?? undefined;
  // "error" is what a stop writes just before the journal says the search ended.
  let stoppedBecause = !saved || saved.stoppedBecause === "error" ? UNFINISHED : saved.stoppedBecause;
  let lost = at.lost;
  // The journal's count stands when results.json was changed or removed since: what was used stays used.
  let paged = Math.max(at.paged ?? 0, records.length);
  const note = (more: Partial<Journal> = {}) => {
    at = { ...at!, ...stamp, paged, lost, asking: undefined, askedAfter: undefined, ...more };
    // On disk before Clay is asked for the next page: what is paid for has to be known after a power cut too.
    writeJson(path, at, true);
  };
  /** Records paid for that aren't in results.json: it was moved, or changed, since they were saved. */
  const notHere = () => Math.max(0, paged - records.length);
  const save = () => writeJson(file, {
    query: contract.query, entityType: contract.entityType, searchId, maxResults: cap, count: records.length, stoppedBecause,
    ...(lost ? { mayBeMissing: lost } : {}), ...(notHere() ? { paidNotHere: notHere() } : {}), ...(earlier ? { earlierResults: earlier } : {}),
    periodQuota: quota ?? null, ranAt: nowIso(), records,
  }, true);
  const saveAll = () => {
    save();
    const columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
    writeAtomic(join(dir, "deliverables", "results.csv"), [columns, ...records.map((r) => columns.map((c) => r[c]))].map((row) => row.map(csvCell).join(",")).join("\n") + "\n");
  };
  /** What a person has, and what it cost them. */
  const kept = () => `${records.length ? `${records.length} record${records.length === 1 ? " is" : "s are"} saved in deliverables/results.json and results.csv` : "No record was saved"}. ${at!.paged === undefined ? "How much of the workspace's results quota it used isn't known" : `The search used ${paged} of the workspace's results quota`}${notHere() ? `, ${notHere()} of them for records that are no longer in results.json` : ""}${lost ? `, and up to ${lost} more if Clay did run the page that got no answer` : ""}`;
  const end = (why: string): string => {
    stoppedBecause = "error";
    saveAll();
    const ended = `${SEARCH_ENDED}: ${why}. ${kept()}. gw won't run it again; ${NEW_PLAY}`;
    note({ ended });
    return ended;
  };

  if (at.paged === undefined) return end("an older gw began it and didn't record how far it got");
  if (at.review !== approval.artifactHash) return end("the plan was approved again after its first page, and one play runs one search");
  if (at.asking !== undefined) {
    // The page asked for last arrived if its records were saved. If not, it counts as used, unless it never left this machine.
    if (records.length <= at.paged && stoppedBecause === UNFINISHED && mayHaveRun(f, play, searchId, at.askedAfter)) lost += at.asking;
    note();
  }

  const probe = paged + lost;
  while (stoppedBecause === UNFINISHED) {
    const used = paged + lost;
    if (used >= cap) {
      if (lost) return end(`a page got no answer from Clay, and with it the search may have reached the ${cap} records you approved`);
      stoppedBecause = "max_results";
      break;
    }
    const limit = Math.min(used === probe ? PROBE_LIMIT : PAGE_MAX, cap - used);
    if (used !== probe && quota && quota.remaining - limit < QUOTA_FLOOR * quota.limit) {
      stoppedBecause = "quota_guard";
      break;
    }
    note({ asking: limit, askedAfter: requests(f, play, searchId).length });
    const r = clayx(["searches", "query-mode", "run", searchId, "--limit", String(limit)], { ...options, engineSearchId: searchId });
    const page = Page.safeParse(r.json);
    if (r.exitCode !== 0 && definitelyNotAccepted(r)) {
      note();
      if (notFound(r)) {
        if (used) return end("Clay no longer has it");
        rmSync(path);
        return "Clay no longer has this search. No page was used; gw retry starts it again.";
      }
      return `Clay refused the next page of the search (${errorCode(r.stderr)}), and that page was not used. ${used ? `${kept()}. ` : ""}gw retry goes on from there.`;
    }
    if (r.exitCode !== 0 || !page.success || page.data.sourceType !== contract.entityType) {
      lost += limit;
      note();
      saveAll();
      const what = `Clay gave no usable answer to a page of ${limit} (${r.exitCode ? errorCode(r.stderr) : "unexpected page"})`;
      if (used + limit >= cap) return end(`${what}, and with it the search may have reached the ${cap} records you approved`);
      return `${what}. ${kept()}. gw retry goes on with the page after it: no page is paid for twice, and the results will say that up to ${lost} records may be missing.`;
    }
    const got = page.data.data.slice(0, limit);
    records.push(...got);
    paged += got.length;
    quota = page.data.periodQuota ?? quota;
    if (!page.data.hasMore || !page.data.data.length) stoppedBecause = page.data.exhaustionReason ?? "no_more_results";
    else if (paged + lost >= cap) stoppedBecause = "max_results";
    save();
    note();
  }
  saveAll();
  writeJson(join(dir, "published.json"), {
    deliverable: "one_off_search", results: "deliverables/results.json", count: records.length, stoppedBecause, searchId, ...(lost ? { mayBeMissing: lost } : {}), ...(notHere() ? { paidNotHere: notHere() } : {}),
    approvedBy: approval.by, approvedAt: approval.at, ranAt: nowIso(),
  });
  writeNativeOps(f, play);
  return null;
}

/** Every request for a page of this search that was on its way to Clay, answered or not. */
function requests(f: Factory, ref: PlayRef, searchId: string): (LedgerCall | LedgerStart)[] {
  const { calls, interrupted, inFlight, resolved } = readLedger(f, ref.client);
  return [...calls, ...interrupted, ...inFlight, ...resolved].filter((c) => c.callId && c.args.slice(0, 4).join(" ") === `searches query-mode run ${searchId}`);
}

/** Whether Clay may have run a page asked for just before gw was stopped: not when the ledger has no such request, or a person looked and says it didn't. */
function mayHaveRun(f: Factory, ref: PlayRef, searchId: string, before: number | undefined): boolean {
  const all = requests(f, ref, searchId);
  if (all.length === before) return false;
  const last = all.sort((a, b) => a.ts.localeCompare(b.ts)).at(-1) as { resolution?: { outcome: string } } | undefined;
  return last?.resolution?.outcome !== "did-not-happen";
}

/** What this search has saved so far; null when there is nothing of it. */
function savedResults(file: string, searchId: string): z.infer<typeof Results> | null {
  if (!existsSync(file)) return null;
  const saved = readJson(file, Results.partial(), `It is never in git, and the records in it aren't paged again. ${PERSON_LOOKS}`);
  return saved.searchId === searchId ? readJson(file, Results) : null;
}

/** Gives the results of an earlier search a name of their own, and says which. Undefined when there are none. */
function setAside(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const named = (n: number, ext = "json") => join(dirname(file), `results-earlier-${n}.${ext}`);
  let n = 1;
  while (existsSync(named(n)) || existsSync(named(n, "csv"))) n++;
  renameSync(file, named(n));
  const csv = file.replace(/json$/, "csv");
  if (existsSync(csv)) renameSync(csv, named(n, "csv"));
  return `deliverables/results-earlier-${n}.json`;
}
