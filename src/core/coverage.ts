import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { RECORD_SAMPLE_TRIGGERS, SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { FactoryError } from "./fsutil.ts";
import type { Assertion, Verification } from "./schemas.ts";
import { holdsTestDataset, lacksTestDataset, ROWLESS_TRIGGERS, rowlessCheck } from "./trigger-plan.ts";

/** The test-row origins that are real records in live Clay (clay workflows test-data list --help); "manual" and "ai" rows are typed or generated. */
export const REAL_ORIGINS = ["search", "csv", "record", "run"] as const;

/** Every origin Clay puts on a test row; the first four are the {@link REAL_ORIGINS}. */
export const RECORD_ORIGINS = [...REAL_ORIGINS, "ai", "manual"] as const;

export const DEFAULT_MAX_UNVERIFIED_SHARE = 0.3;
export const DEFAULT_MIN_REAL_ROWS = 3;

export function isRealOrigin(origin: string): boolean {
  return (REAL_ORIGINS as readonly string[]).includes(origin);
}

/** A trigger the plan declares: its plan-level name, its Clay type, and the origin of the rows its test dataset holds. */
export interface PlannedTrigger {
  name: string;
  type: string;
  recordOrigin: string;
}

/**
 * The declared triggers whose test rows count as real records: a trigger that holds a dataset, with a real origin, or
 * a signal trigger, whose rows are real events a person adds (`gw test-data add --signal-event`, GitHub #196).
 */
export function countableTriggers(triggers: readonly PlannedTrigger[]): PlannedTrigger[] {
  return triggers.filter((t) => t.type === SIGNAL_EVENT_TRIGGER || (holdsTestDataset(t.type) && isRealOrigin(t.recordOrigin)));
}

/**
 * True when this play can't supply real rows, so an assertion may be proven by its node test, code test or graph check
 * (ORCHID-604): every trigger on the tested draft is a {@link ROWLESS_TRIGGERS} type, and no declared trigger claims
 * a countable origin. A play with a dataset-backed trigger keeps the real-row requirement for every assertion.
 */
export function rowlessPlay(draftTypes: readonly string[], declared: readonly PlannedTrigger[]): boolean {
  return draftTypes.length > 0 && draftTypes.every((t) => ROWLESS_TRIGGERS.includes(t)) && !countableTriggers(declared).length;
}

/**
 * Why a plan's declared record origins can't be what Plan says. A trigger's dataset can hold record rows only on the
 * segment triggers Clay accepts them on, so `record` elsewhere is a claim the engine can't count.
 */
export function triggerOriginErrors(triggers: readonly PlannedTrigger[]): string[] {
  const noRecord = triggers
    .filter((t) => t.recordOrigin === "record" && !RECORD_SAMPLE_TRIGGERS.includes(t.type))
    .map((t) => `prereqs.json: trigger "${t.name}" is a ${t.type}, which can't hold record test samples (only ${RECORD_SAMPLE_TRIGGERS.join(" and ")} do), so recordOrigin "record" can't be true; declare the origin its dataset really holds (${RECORD_ORIGINS.join(", ")})`);
  const noDataset = triggers
    .filter((t) => lacksTestDataset(t.type) && isRealOrigin(t.recordOrigin))
    .map((t) => `prereqs.json: trigger "${t.name}" is a ${t.type}, which holds no test dataset (Clay's test-data commands reject it), so recordOrigin "${t.recordOrigin}" can never supply a real row; declare a trigger whose dataset holds real rows, or make the assertions node tests`);
  return [...noRecord, ...noDataset];
}

/**
 * The real records a passing verdict will need, checked at Plan (ORCHID-431). When no declared trigger's rows have a
 * countable origin, every assertion that is not a named node test would be unsatisfiable at Verify, because a pass
 * needs {@link DEFAULT_MIN_REAL_ROWS} rows from {@link REAL_ORIGINS}; {@link rowlessCheck} assertions are exempt.
 * A plan with no triggers at all is refused.
 */
export function realRowTriggerErrors(
  triggers: readonly PlannedTrigger[] | null,
  assertions: readonly (Pick<Assertion, "id" | "tool"> & { kind?: Assertion["kind"] })[],
  opts: { minRows?: number; proseTypes?: readonly string[] } = {},
): string[] {
  if (!triggers?.length) {
    return ['prereqs.json: triggers is missing; list every trigger this plan builds as {"name":"<handle>","need":"<role need>","type":"<Clay trigger type>","recordOrigin":"<search|csv|record|run|ai|manual>"}. Build and Verify read that field, never the prose'];
  }
  if (countableTriggers(triggers).length) return [];
  // A graph check counts only where Verify will honor it (rowlessPlay): every declared trigger is a rowless type.
  const graphCounts = triggers.every((t) => ROWLESS_TRIGGERS.includes(t.type));
  const unsatisfiable = assertions.filter((a) => {
    const check = rowlessCheck(a);
    return !check || (check === "graph" && !graphCounts);
  });
  if (!unsatisfiable.length) return [];
  const minRows = opts.minRows ?? DEFAULT_MIN_REAL_ROWS;
  const declared = triggers.map((t) => `${t.name} (${t.type}, ${t.recordOrigin})`).join("; ");
  const prose = opts.proseTypes?.length
    ? ` plan.md's prose mentions ${opts.proseTypes.join(", ")}, but that is a suggestion only: prereqs.json triggers decides what Build creates.`
    : "";
  return [
    `prereqs.json: none of the declared triggers can produce real test rows (${declared}); a passing verdict needs ${minRows} distinct rows whose origin is ${REAL_ORIGINS.join(", ")}, and ${unsatisfiable.map((a) => a.id).join(", ")} would have none.${prose} Declare a trigger whose test dataset holds real records, or make each of those assertions a named node test (tool "gw clay workflows nodes test <wf> <node> --inputs <file>", or "gw clay workflows code test …"), or, for a deterministic one, a graph check (tool "gw clay workflows graph get <wf> --mode full")`,
  ];
}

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
