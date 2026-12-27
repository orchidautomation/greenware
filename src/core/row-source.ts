import { isRealOrigin } from "./coverage.ts";
import { type Factory, loadClient } from "./factory.ts";
import { readLedger } from "./ledger.ts";
import { personRowTest } from "./person-rows.ts";
import type { PlayRef } from "./play.ts";
import { loadResources } from "../clay/resources.ts";

/**
 * Who supplied a test row (ORCHID-739). Clay's label alone doesn't say: `test-data add` takes any `origin` from its
 * caller, a CSV an agent wrote and uploaded comes back as `csv`, and a row copied from a run comes back as `run`,
 * whatever that run was started on. So Greenware's own receipts decide, and one place reads them, for the guard before
 * a test and for the evidence behind a verdict.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * `real`: a record of the client's, from a source no agent writes. `person`: word for word a row of a person's own
 * `test-rows/*.csv`. `typed`: an agent or Clay made it up. `csv`: from a file nobody can show is a person's own. `run`:
 * copied from a run, and Clay doesn't say which one. A test may save or send only a `real` one or a person's. A `csv`
 * or `run` row can carry a pass, but it is never counted as a real record: Gate B says so and asks for a reason.
 */
export type RowSource = "real" | "person" | "typed" | "csv" | "run";

/** What Clay lists of a row: `origin`, `createdAt`, `inputs` and, for an Audiences record, `record`. */
export type ListedRow = Readonly<Raw>;

/** How far Clay's clock may be ahead of this one, in milliseconds: from, to. */
export type ClockGap = readonly [number, number];
/** Where an older receipt has only its times, and nothing says how far apart the clocks are. */
const CLOCKS_MS: ClockGap = [-5_000, 5_000];
/** Clay answers these before it changes anything: a wrong call, no rights, not found. */
const REFUSED_BY_CLAY = new Set([2, 3, 6]);

const isAgentAdd = (f: Factory, workflowId: string) => (c: { mode: string; stage: string; args: string[] }) =>
  c.mode === f.config.clay && c.stage !== "human" && c.args.slice(0, 3).join(" ") === "workflows test-data add" && c.args.includes(workflowId) && c.args.some((a) => a === "--rows" || a.startsWith("--rows="));

/** Reads the receipts of a client once, and gives what decides the source of each row of this workflow. */
export function rowSources(f: Factory, play: PlayRef, workflowId: string): (row: ListedRow) => RowSource {
  const { typed, drawn, unlisted } = receiptsOf(f, play.client, workflowId);
  const theirs = personRowTest(f, play);
  return (row) => {
    const origin = typeof row.origin === "string" ? row.origin : "";
    const id = String(row.id);
    // Read from the file itself, so it holds whether an agent added the rows or uploaded the file.
    if ((typed.has(id) || !isRealOrigin(origin) || origin === "csv") && theirs(row.inputs)) return "person";
    if (!isRealOrigin(origin) || typed.has(id)) return "typed";
    // Clay reads an Audiences record's values live, so a row that names one holds what the record says.
    if (!drawn.has(id) && madeDuring(row, unlisted, CLOCKS_MS) && !(origin === "record" && isRecord(row.record))) return "typed";
    return origin === "csv" || origin === "run" ? origin : "real";
  };
}

interface Window { from: number; to: number }

/** What the receipts of agents' adds say: the rows they name, the ones Clay drew itself, and when rows nobody named were added. */
function receiptsOf(f: Factory, clientId: string, workflowId: string): { typed: Set<string>; drawn: Set<string>; unlisted: Window[] } {
  const ledger = readLedger(f, clientId);
  const agents = isAgentAdd(f, workflowId);
  const adds = ledger.calls.filter((c) => agents(c) && !c.denied);
  return {
    typed: new Set(adds.flatMap((c) => c.agentRows ?? [])),
    drawn: new Set(ledger.calls.filter((c) => c.mode === f.config.clay && c.exitCode === 0).flatMap((c) => c.clayRows ?? [])),
    // A gw from before the check kept neither the rows it added nor their labels, so when a row was made has to do.
    unlisted: [
      ...adds.filter((c) => !c.rowsChecked && !REFUSED_BY_CLAY.has(c.exitCode)).map((c) => ({ from: Date.parse(c.began ?? c.ts), to: c.exitCode === 0 ? Date.parse(c.ts) : Infinity })),
      ...[...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved.filter((c) => c.resolution.outcome === "happened")].filter((c) => agents(c) && !c.rowsChecked).map((c) => ({ from: Date.parse(c.ts), to: Date.parse(c.deadline) })),
    ],
  };
}

function madeDuring(row: ListedRow, windows: readonly Window[], [least, most]: ClockGap): boolean {
  const at = Date.parse(typeof row.createdAt === "string" ? row.createdAt : "");
  // A time that can't be read could be any time.
  return windows.some(({ from, to }) => !(at < from + least) && !(at > to + most));
}

/**
 * The rows Clay calls real that an older gw's receipts leave in doubt: an agent may have typed them. `gap` narrows how
 * far apart the clocks are; without it, the widest that is likely.
 */
export function doubtedRows(f: Factory, clientId: string, workflowId: string, rows: readonly ListedRow[], gap: ClockGap = CLOCKS_MS): ListedRow[] {
  const { typed, drawn, unlisted } = receiptsOf(f, clientId, workflowId);
  if (!unlisted.length) return [];
  return rows.filter((row) => ["search", "csv"].includes(String(row.origin)) && !typed.has(String(row.id)) && !drawn.has(String(row.id)) && madeDuring(row, unlisted, gap));
}

/** How far ahead Clay's clock is, from the one moment both sides wrote down: when gw created this workflow. */
export function clockGap(f: Factory, clientId: string, workflowId: string, createdAt: unknown): ClockGap | null {
  const made = loadResources(f, loadClient(f, clientId)).find((r) => r.kind === "workflow" && r.id === workflowId && !r.pending);
  const at = Date.parse(typeof createdAt === "string" ? createdAt : "");
  if (!made || Number.isNaN(at)) return null;
  // The registry's own time is taken as the call returns, so its receipt is the create that ended around then.
  const [call, ...more] = readLedger(f, clientId).calls.filter((c) => c.mode === f.config.clay && c.exitCode === 0 && c.began && c.args.slice(0, 2).join(" ") === "workflows create" && Math.abs(Date.parse(c.ts) - Date.parse(made.createdAt)) < 1_000);
  if (!call || more.length) return null;
  // Clay may write whole seconds.
  return [at - Date.parse(call.ts), at + (/\.\d/.test(String(createdAt)) ? 1 : 1_000) - Date.parse(call.began!)];
}

/** The names of the CSV files linked to this trigger, oldest first: only the ones an agent uploaded. */
export function uploadedFiles(f: Factory, clientId: string, triggerId: string): string[] {
  const files = readLedger(f, clientId).calls.flatMap((c) => {
    if (c.stage === "human") return [];
    if (c.mode !== f.config.clay || c.exitCode !== 0 || c.args.slice(0, 4).join(" ") !== "workflows triggers csv upload" || !c.args.includes(triggerId)) return [];
    const i = c.args.reduce((last, a, at) => (a === "--file" || a.startsWith("--file=") ? at : last), -1);
    const file = i < 0 ? undefined : c.args[i] === "--file" ? c.args[i + 1] : c.args[i]!.slice("--file=".length);
    return file ? [file.split(/[\\/]/).at(-1)!] : [];
  });
  return [...new Set(files)];
}

// ---------------------------------------------------------------------------------------------------------------------
// What an agent may add

/**
 * JSON whose numbers are written again exactly as they stood: an id above 2^53 would come back as another one, and so
 * as somebody else's. A file may start with a byte-order mark.
 */
export function parseExact(text: string): unknown {
  const raw = (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON;
  const keep = (_key: string, value: unknown, at?: { source?: string }) => (typeof value === "number" && at?.source !== undefined && String(value) !== at.source ? (Number(at.source) === value && Number.isSafeInteger(value) ? value : raw(at.source)) : value);
  return JSON.parse(text.replace(/^\uFEFF/, ""), keep as (key: string, value: unknown) => unknown);
}

/** The labels an agent's own rows may carry: they say that nobody observed them. */
const AGENT_ORIGINS = ["ai", "manual"];

/**
 * The rows of an agent's `test-data add --rows`, as the text to send, or why they are refused. What is sent is written
 * again from what was read here, so Clay can't read the text another way.
 */
export function agentTestRows(text: string): { rows: string; ids: number[] } | { why: string } {
  let rows: unknown;
  try {
    rows = parseExact(text);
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
    if (row.recordId !== undefined && typeof row.recordId !== "string" && !Number.isSafeInteger(row.recordId)) return { why: `${at}'s recordId isn't a whole number that Greenware can compare exactly` };
    if (row.recordId !== undefined && row.inputs !== undefined) return { why: `${at} has both a recordId and inputs, so it could say something else about a real record` };
  }
  return { rows: JSON.stringify(rows), ids: rows.flatMap((r) => (typeof r.recordId === "number" ? [r.recordId] : [])) };
}

/** Of the rows Clay says it added, the ones an agent typed: every one but a record named by its id alone. */
export const typedByAgent = (added: readonly Raw[], ids: readonly number[]): string[] =>
  added.filter((r) => !(r.origin === "record" && isRecord(r.record) && ids.includes(r.record.id as number))).flatMap((r) => (typeof r.id === "string" ? [r.id] : []));
