import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { clayx, type ClayCallOptions, type ClayCallResult } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { ledgerPath, readLedger } from "./ledger.ts";
import { loadPlay, type PlayRef, playDir } from "./play.ts";
import { loadPrereqs } from "./setup.ts";
import { planExistingAudiences } from "./validate.ts";

/**
 * The live size of every audience cut a workflow plan runs on, read before Gate A is decided (counts are
 * free reads). Gate A shows them beside the counts Plan expected, and a source or suppression cut that
 * matches nothing needs the person's ruling: an empty source runs a workflow over no one, and an empty
 * suppression cut suppresses no one.
 */

export const CUT_COUNTS = "audience-counts.json";

export interface CutCount {
  name: string;
  origin: "new" | "existing";
  entityType: string | null;
  role: string;
  expected: string;
  /** The canonical DSL's count (new cuts) or the saved audience's count (existing ones). */
  dsl: number | null;
  /** The AST filter's count, for new cuts. */
  ast: number | null;
  /** Why a count is missing: a Clay read failed. */
  error?: string;
  /** Clay has no saved audience with this id. */
  missing?: boolean;
}

const COUNTED_ROLES = ["source", "suppression"];

function errorCode(stderr: string): string {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error?: { code?: string } }).error?.code ?? "unknown";
  } catch {
    return "unknown";
  }
}

const logins = new Map<string, { at: string; expired: boolean }>();

/**
 * Whether the client's last Clay call that says anything about its login was refused because the login expired. Read
 * from the ledger, so asking never calls Clay; `gw client login` checks the login through clayx, and that passing call
 * clears it. False on the twin, which has no login.
 */
export function loginExpired(f: Factory, clientId: string): boolean {
  if (f.config.clay !== "live") return false;
  const path = ledgerPath(f, clientId);
  if (!existsSync(path)) return false;
  const { mtimeMs, size } = statSync(path);
  const at = `${mtimeMs}:${size}`;
  const hit = logins.get(path);
  if (hit?.at === at) return hit.expired;
  const last = [...readLedger(f, clientId).calls].reverse().find((c) => c.mode === "live" && !c.args.includes("--help") && (c.exitCode === 0 || c.passing?.kind === "login" || /Clay session expired/.test(c.denied ?? "")));
  const expired = last !== undefined && last.exitCode !== 0;
  logins.set(path, { at, expired });
  return expired;
}

/** What the last preview found, and when. */
interface Counts {
  at: string;
  cuts: CutCount[];
  /** The count at Gate B, of a plan already approved: when it was made, and, where Clay didn't answer and the cuts are from before, that it failed. */
  again?: { at: string; failed?: true };
}

/**
 * Read each cut's live count, record them in the play folder for Gate A to show, and return them. `call`: how to ask Clay
 * instead; when it throws, the counts on record stay. `gate`: Gate B counts the plan's audiences again, and its review
 * says whether that worked.
 */
export function previewCuts(f: Factory, ref: PlayRef, call?: (args: string[]) => ClayCallResult, gate: "A" | "B" = "A"): CutCount[] {
  const path = join(playDir(f, ref), CUT_COUNTS);
  const again = nowIso();
  try {
    return countCuts(f, ref, call, gate === "B" ? { at: again } : undefined);
  } catch (e) {
    if (gate === "B") writeJson(path, { ...(loadCounts(playDir(f, ref)) ?? { at: again, cuts: [] }), again: { at: again, failed: true } } satisfies Counts);
    throw e;
  }
}

function countCuts(f: Factory, ref: PlayRef, call: ((args: string[]) => ClayCallResult) | undefined, again: Counts["again"]): CutCount[] {
  const dir = playDir(f, ref);
  const path = join(dir, CUT_COUNTS);
  if (!call) rmSync(path, { force: true });
  const cuts: CutCount[] = [];
  const options: ClayCallOptions = { factory: f, client: loadClient(f, loadPlay(f, ref).client), stage: "gate_a", play: ref, mode: f.config.clay };
  const read = (args: string[]): { n: number | null; error?: string; missing?: boolean; json?: unknown } => {
    const r = call ? call(args) : clayx(args, options);
    if (r.exitCode !== 0) {
      const code = errorCode(r.stderr);
      const error = code === "clay_session_expired" ? `the Clay login expired: gw client login ${options.client.id}` : `clay ${args.slice(0, 3).join(" ")} failed (exit ${r.exitCode})`;
      return { n: null, error, missing: code === "not_found" };
    }
    const n = (r.json as { count?: unknown } | undefined)?.count;
    return { n: typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null, json: r.json };
  };
  for (const a of loadPrereqs(dir)?.audiences ?? []) {
    if (!a.query) continue;
    const dsl = read(["audiences", "records", "search-count", "--query", a.query]);
    const ast = read(["audiences", "records", "search-count", "--entity-type", a.entityType, "--filter", JSON.stringify(a.filter)]);
    cuts.push({ name: a.name, origin: "new", entityType: a.entityType, role: a.role ?? "source", expected: a.expectedCount ?? "", dsl: dsl.n, ast: ast.n, error: dsl.error ?? ast.error });
  }
  const plan = join(dir, "plan.md");
  for (const a of existsSync(plan) ? planExistingAudiences(readFileSync(plan, "utf8")) : []) {
    const got = read(["audiences", "get", a.id]);
    const entityType = (got.json as { entityType?: unknown } | undefined)?.entityType;
    if (got.error || (entityType !== "people" && entityType !== "companies")) {
      cuts.push({ name: a.id, origin: "existing", entityType: null, role: a.role, expected: a.expected, dsl: null, ast: null, error: got.error ?? `clay audiences get returned no entity type for ${a.id}`, missing: got.missing });
      continue;
    }
    const size = read(["audiences", "records", "search-count", "--entity-type", entityType, "--audience-id", a.id]);
    cuts.push({ name: a.id, origin: "existing", entityType, role: a.role, expected: a.expected, dsl: size.n, ast: null, error: size.error });
  }
  if (cuts.length) writeJson(path, { at: nowIso(), cuts, ...(again ? { again } : {}) } satisfies Counts);
  else rmSync(path, { force: true });
  return cuts;
}

/** The last preview, or null when none was taken. */
export function loadCounts(dir: string): Counts | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, CUT_COUNTS), "utf8")) as Counts;
    return Array.isArray(raw.cuts) ? raw : null;
  } catch {
    return null;
  }
}

/** The counts recorded by the last preview (empty when none was taken). */
export const loadCutCounts = (dir: string): CutCount[] => loadCounts(dir)?.cuts ?? [];

/** When a number was read, for a person: a play can wait at a gate for days. */
export const utc = (at: string): string => `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;

const whole = (c: CutCount | null): boolean => !!c && typeof c === "object" && [c.name, c.role, c.expected].every((x) => typeof x === "string");
function isWhole(dir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dir, CUT_COUNTS), "utf8")) as { cuts?: CutCount[] } | null;
    return Array.isArray(raw?.cuts) && raw.cuts.every(whole);
  } catch {
    return false;
  }
}

/** The same for a gate, which says so when the file is damaged, or missing though the plan has audiences to count. */
export function readCutCounts(dir: string): { cuts: CutCount[]; problem: string | null } {
  if (isWhole(dir)) return { cuts: loadCutCounts(dir), problem: null };
  const without = "Without it this can't show how many records the plan's audiences hold, or whether one is empty";
  if (existsSync(join(dir, CUT_COUNTS))) return { cuts: loadCutCounts(dir).filter(whole), problem: `${CUT_COUNTS} can't be read. ${without}` };
  let counted = true;
  try {
    const plan = join(dir, "plan.md");
    counted = !!loadPrereqs(dir)?.audiences.some((a) => a.query) || (existsSync(plan) && planExistingAudiences(readFileSync(plan, "utf8")).length > 0);
  } catch {
    // prereqs.json can't be read, so nothing says that there was nothing to count.
  }
  return { cuts: [], problem: counted ? `${CUT_COUNTS} is missing. ${without}` : null };
}

/**
 * Whether the plan itself expects this cut to hold nobody. Only a plain zero counts, with at most "records" or "rows"
 * and "today" or "now" after it. Anything more ("0 → grows", a range from 0) says something else too, and is the person's to rule on.
 */
export const expectsNone = (c: Pick<CutCount, "expected">): boolean => /^\s*0(?:\s+(?:records|rows))?(?:\s+(?:today|now))?\s*$/i.test(c.expected);

/** Source and suppression cuts that match no records. */
export function emptyCuts(cuts: CutCount[]): CutCount[] {
  return cuts.filter((c) => COUNTED_ROLES.includes(c.role) && c.error === undefined && c.dsl === 0 && (c.ast ?? 0) === 0);
}

export function missingAudiences(cuts: CutCount[]): CutCount[] {
  return cuts.filter((c) => c.origin === "existing" && c.missing);
}

export function cutLine(c: CutCount): string {
  const size = c.error ? `count unavailable (${c.error})` : c.origin === "new" && c.dsl !== c.ast ? `DSL ${c.dsl} but AST ${c.ast}${Math.abs(c.dsl! - c.ast!) === 1 && c.dsl && c.ast ? " (within the 1 record boundary tolerance if the cut is a relative date window and the sampled ids match)" : ""}` : `${c.dsl} record${c.dsl === 1 ? "" : "s"}`;
  return `${c.role} ${c.name}: ${size}${c.expected ? ` (plan expected ${c.expected})` : ""}${c.missing ? " · NOT FOUND in this workspace" : ""}`;
}
