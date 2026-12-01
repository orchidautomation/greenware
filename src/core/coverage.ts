import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FactoryError } from "./fsutil.ts";
import type { Assertion, Verification } from "./schemas.ts";

/** The test-row origins that are real records in live Clay (clay workflows test-data list --help); "manual" and "ai" rows are typed or generated. */
export const REAL_ORIGINS = ["search", "csv", "record", "run"];

export const DEFAULT_MAX_UNVERIFIED_SHARE = 0.3;
export const DEFAULT_MIN_REAL_ROWS = 3;

function hasCsvRecords(text: string): boolean {
  const cell = /("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|[\r\n]|$)/y;
  let width = 0;
  let hasData = false;
  let row: string[] = [];
  for (;;) {
    const match = cell.exec(text);
    if (!match) return false;
    const field = match[1]!;
    row.push((field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field).trim());
    if (match[2] === ",") continue;
    if (row.some(Boolean)) {
      if (!width) {
        if (!row.every(Boolean) || new Set(row).size !== row.length) return false;
        width = row.length;
      } else {
        if (row.length !== width) return false;
        hasData = true;
      }
    }
    if (!match[2]) return hasData;
    row = [];
  }
}

function hasJsonlRecords(text: string): boolean {
  const lines = text.split("\n").filter((line) => line.trim());
  return lines.length > 0 && lines.every((line) => {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return false;
    }
    return row !== null && typeof row === "object" && !Array.isArray(row) &&
      Object.entries(row).some(([key, value]) => key.trim() && value != null && (typeof value !== "string" || value.trim()));
  });
}

const goldUnavailable = (name: string) => `provide gold/${name} as a readable regular file in this client's gold/ directory (not a link)`;

function checkGoldFile(dir: string, name: string): string | null {
  const unavailable = goldUnavailable(name);
  let fd: number | undefined;
  try {
    if (!lstatSync(dir).isDirectory()) return "gold/ must be a local directory, not a link";
    fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return unavailable;
    const text = readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
    const csv = name.endsWith(".csv");
    if (csv ? hasCsvRecords(text) : hasJsonlRecords(text)) return null;
    return csv
      ? `provide gold/${name} with a named CSV header and at least one data row of matching width`
      : `provide gold/${name} with one nonempty JSON record per line`;
  } catch {
    return unavailable;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function holdoutGoldGaps(clientPath: string, assertions: readonly Pick<Assertion, "id" | "kind" | "evidence">[]): string[] {
  const gaps: string[] = [];
  const checked = new Map<string, string | null>();
  for (const { id, kind, evidence } of assertions) {
    if (kind !== "holdout") continue;
    const issues = new Set<string>();
    const refs = [...evidence.matchAll(/gold\/[^\s`"'()\[\]{},;]*/g)];
    if (!refs.length) issues.add("name the required gold/<name>.csv or gold/<name>.jsonl file in contract.json evidence");
    for (const ref of refs) {
      const name = ref[0].slice("gold/".length).replace(/\.$/, "");
      if ((ref.index > 0 && !/[\s`"'(\[{]/.test(evidence.charAt(ref.index - 1))) || !/^[a-z0-9][a-z0-9_-]{0,63}\.(?:csv|jsonl)$/.test(name)) {
        issues.add("use client-relative gold/<name>.csv or gold/<name>.jsonl references (lowercase names, no subdirectories)");
        continue;
      }
      // gw client gold writes <name>.jsonl, so a .csv reference is met by the .jsonl of the same name.
      if (!checked.has(name)) {
        const own = checkGoldFile(join(clientPath, "gold"), name);
        const jsonl = name.endsWith(".csv") && own ? checkGoldFile(join(clientPath, "gold"), name.replace(/\.csv$/, ".jsonl")) : undefined;
        checked.set(name, jsonl === null ? null : own);
      }
      const issue = checked.get(name);
      // A missing file is the common case at Gate A: name the command that writes it (gw client gold writes <name>.jsonl).
      const stem = name.replace(/\.(?:csv|jsonl)$/, "");
      if (issue) issues.add(issue === goldUnavailable(name) ? `${issue}; import it with gw client gold ${basename(clientPath)} ${stem} --csv <file> (or --audience <id>)` : issue);
    }
    if (issues.size) gaps.push(`${id}: ${[...issues].join("; ")}`);
  }
  return gaps;
}

type Verdict = Pick<Verification["verdicts"][number], "id" | "status">;

/**
 * Every verdict that isn't a pass counts toward maxUnverifiedShare: an assertion that failed and was accepted
 * is as unproven as one nobody could test. `failedIds` are the failed ones, which also need their own reason.
 */
export function unverifiedCoverage(verdicts: readonly Verdict[], maxShare = DEFAULT_MAX_UNVERIFIED_SHARE) {
  if (!Number.isFinite(maxShare) || maxShare < 0 || maxShare > 1) throw new FactoryError("maxUnverifiedShare must be between 0 and 1");
  if (!verdicts.length) throw new FactoryError("verification.json has no verdicts");
  const seen = new Set<string>();
  const unverifiedIds: string[] = [];
  const failedIds: string[] = [];
  for (const { id, status } of verdicts) {
    if (seen.has(id)) throw new FactoryError(`verification.json: duplicate verdict for ${id}`);
    seen.add(id);
    if (status === "unverified") unverifiedIds.push(id);
    if (status === "failed") failedIds.push(id);
  }
  return { total: seen.size, unverifiedIds, failedIds, requiresAcceptance: (unverifiedIds.length + failedIds.length) / seen.size > maxShare };
}

export function passingRowErrors(
  verdicts: readonly (Verdict & { nodeId?: string; rowIds?: readonly string[] })[],
  realRowsByNode: ReadonlyMap<string, ReadonlySet<string>>,
  minRows = DEFAULT_MIN_REAL_ROWS,
): string[] {
  if (!Number.isSafeInteger(minRows) || minRows < 1) throw new FactoryError("minRealRows must be a positive integer");
  const errors: string[] = [];
  for (const { id, status, nodeId, rowIds } of verdicts) {
    if (status !== "passed") continue;
    const real = nodeId ? realRowsByNode.get(nodeId) : undefined;
    const n = new Set(rowIds?.filter((row) => row && row === row.trim() && real?.has(row))).size;
    if (n < minRows) {
      errors.push(`verification.json: ${id} cites ${n} distinct verified real rows on its path; a pass needs ${minRows}. Cite the nodeId and real rowIds that reached it, or mark it unverified.`);
    }
  }
  return errors;
}
