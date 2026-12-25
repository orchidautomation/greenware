import { isRealOrigin } from "./coverage.ts";
import type { Factory } from "./factory.ts";
import { readLedger } from "./ledger.ts";

/**
 * Who supplied a test row (ORCHID-739). Clay's label alone doesn't say: `test-data add` takes any `origin` from its
 * caller, a CSV an agent wrote and uploaded comes back as `csv`, and a row copied from a run comes back as `run`,
 * whatever that run was started on. So Greenware's own receipts decide, and one place reads them, for the guard before
 * a test and for the evidence behind a verdict.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * `real`: a record of the client's, from a source no agent writes. `typed`: an agent or Clay made it up. `csv`: from a
 * file nobody can show is a person's own. `run`: copied from a run, and Clay doesn't say which one. A test may save or
 * send only a `real` one. Evidence counts `csv` and `run` too, as Clay labels them, and Gate B names the files.
 */
export type RowSource = "real" | "typed" | "csv" | "run";

/** What Clay lists of a row: `origin`, `createdAt` and, for an Audiences record, `record`. */
export type ListedRow = Readonly<Raw>;

/** How far Clay's clock and this one may differ, where an older receipt has only its times. */
const CLOCKS_MS = 5_000;
/** Clay answers these before it changes anything: a wrong call, no rights, not found. */
const REFUSED_BY_CLAY = new Set([2, 3, 6]);

/** Reads the receipts of a client once, and gives what decides the source of each row of this workflow. */
export function rowSources(f: Factory, clientId: string, workflowId: string): (row: ListedRow) => RowSource {
  const ledger = readLedger(f, clientId);
  const agents = (c: { mode: string; stage: string; args: string[] }) =>
    c.mode === f.config.clay && c.stage !== "human" && c.args.slice(0, 3).join(" ") === "workflows test-data add" && c.args.includes(workflowId) && c.args.some((a) => a === "--rows" || a.startsWith("--rows="));
  const adds = ledger.calls.filter((c) => agents(c) && !c.denied);
  const typed = new Set(adds.flatMap((c) => c.agentRows ?? []));
  // A gw from before the check kept neither the rows it added nor their labels, so when a row was made has to do.
  const unlisted = [
    ...adds.filter((c) => !c.rowsChecked && !REFUSED_BY_CLAY.has(c.exitCode)).map((c) => ({ from: Date.parse(c.began ?? c.ts), to: c.exitCode === 0 ? Date.parse(c.ts) : Infinity })),
    ...[...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved.filter((c) => c.resolution.outcome === "happened")].filter((c) => agents(c) && !c.rowsChecked).map((c) => ({ from: Date.parse(c.ts), to: Date.parse(c.deadline) })),
  ];
  const during = (row: ListedRow) => {
    const at = Date.parse(typeof row.createdAt === "string" ? row.createdAt : "");
    // A time that can't be read could be any time.
    return unlisted.some(({ from, to }) => !(at < from - CLOCKS_MS) && !(at > to + CLOCKS_MS));
  };
  return (row) => {
    const origin = typeof row.origin === "string" ? row.origin : "";
    if (!isRealOrigin(origin) || typed.has(String(row.id))) return "typed";
    // Clay reads an Audiences record's values live, so a row that names one holds what the record says.
    if (during(row) && !(origin === "record" && isRecord(row.record))) return "typed";
    return origin === "csv" || origin === "run" ? origin : "real";
  };
}

/** The names of the CSV files agents linked to this trigger, oldest first. */
export function uploadedFiles(f: Factory, clientId: string, triggerId: string): string[] {
  const files = readLedger(f, clientId).calls.flatMap((c) => {
    if (c.mode !== f.config.clay || c.exitCode !== 0 || c.args.slice(0, 4).join(" ") !== "workflows triggers csv upload" || !c.args.includes(triggerId)) return [];
    const i = c.args.reduce((last, a, at) => (a === "--file" || a.startsWith("--file=") ? at : last), -1);
    const file = i < 0 ? undefined : c.args[i] === "--file" ? c.args[i + 1] : c.args[i]!.slice("--file=".length);
    return file ? [file.split(/[\\/]/).at(-1)!] : [];
  });
  return [...new Set(files)];
}

// ---------------------------------------------------------------------------------------------------------------------
// What an agent may add

/** The labels an agent's own rows may carry: they say that nobody observed them. */
const AGENT_ORIGINS = ["ai", "manual"];

/**
 * The rows of an agent's `test-data add --rows`, as the text to send, or why they are refused. What is sent is written
 * again from what was read here, so Clay can't read the text another way.
 */
export function agentTestRows(text: string): { rows: string; ids: number[] } | { why: string } {
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    return { why: "the rows aren't valid JSON, so where they come from can't be checked" };
  }
  if (!Array.isArray(rows) || !rows.every(isRecord)) return { why: "the rows aren't a JSON list of objects, so where they come from can't be checked" };
  for (const [i, row] of rows.entries()) {
    const at = `row ${i + 1}`;
    for (const [key, value] of Object.entries(row)) {
      const name = key.trim().toLowerCase();
      if (name === "record" || (name === "origin" && !(key === "origin" && AGENT_ORIGINS.includes(value as string)))) {
        return { why: `${at} says where it comes from (${JSON.stringify({ [key]: value }).slice(0, 80)}), and only Clay or a person can say that a row is real` };
      }
    }
    if (row.recordId !== undefined && row.inputs !== undefined) return { why: `${at} has both a recordId and inputs, so it could say something else about a real record` };
  }
  return { rows: JSON.stringify(rows), ids: rows.flatMap((r) => (typeof r.recordId === "number" ? [r.recordId] : [])) };
}

/** Of the rows Clay says it added, the ones an agent typed: every one but a record named by its id alone. */
export const typedByAgent = (added: readonly Raw[], ids: readonly number[]): string[] =>
  added.filter((r) => !(r.origin === "record" && isRecord(r.record) && ids.includes(r.record.id as number))).flatMap((r) => (typeof r.id === "string" ? [r.id] : []));
