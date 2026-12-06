import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { clientDir, type Factory } from "./factory.ts";

/**
 * The client's Clay ledger (clients/<id>/ledger.jsonl), written only by clayx. Two kinds of line:
 *
 * - A call record: what Clay answered (exitCode, denied, testRuns, …). Ledgers written before ORCHID-239 have only
 *   these, with no callId.
 * - A `started` line, appended before any call that can change Clay or spend credits reaches the CLI. Its call
 *   record carries the same callId. A started line with no call record is a call whose answer was never written:
 *   `gw` was killed, crashed or timed out mid-call, and Clay may have done the work and spent the credits.
 */

export interface LedgerCall {
  ts: string;
  play: string | null;
  stage: string;
  mode: string;
  args: string[];
  class: string;
  exitCode: number;
  denied?: string | null;
  callId?: string;
  operation?: string;
  testRuns?: { triggerId?: string; rowId: string; runId: string }[];
  heldTestId?: string;
  changedRows?: boolean;
}

export interface LedgerStart {
  phase: "started";
  callId: string;
  ts: string;
  play: string | null;
  stage: string;
  mode: string;
  args: string[];
  class: string;
  pid: number;
  host: string;
  /** After this the call can no longer be running: clayx's own time limit plus a margin. */
  deadline: string;
}

export interface Ledger {
  /** Every call Clay answered (or clayx refused), in order. */
  calls: LedgerCall[];
  /** Started calls with no answer whose process is gone or whose time is up: Clay may have spent credits. */
  interrupted: LedgerStart[];
  /** Started calls still running in a live `gw` process on this machine. */
  inFlight: LedgerStart[];
}

export const ledgerPath = (f: Factory, clientId: string): string => join(clientDir(f, clientId), "ledger.jsonl");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reads the ledger. A line cut short by a killed process is skipped (appendJsonl starts the next record on a fresh
 * line). A started line whose process still runs on this machine, before its deadline, is in flight; any other
 * started line without a call record is interrupted. `now` is for tests.
 */
export function readLedger(f: Factory, clientId: string, now = Date.now()): Ledger {
  const path = ledgerPath(f, clientId);
  const calls: LedgerCall[] = [];
  const started = new Map<string, LedgerStart>();
  const answered = new Set<string>();
  for (const line of existsSync(path) ? readFileSync(path, "utf8").split("\n") : []) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Partial<LedgerStart> & Partial<LedgerCall>;
    if (e.phase === "started") {
      if (typeof e.callId === "string") started.set(e.callId, e as LedgerStart);
      continue;
    }
    if (typeof e.callId === "string") answered.add(e.callId);
    calls.push(e as LedgerCall);
  }
  const interrupted: LedgerStart[] = [];
  const inFlight: LedgerStart[] = [];
  const host = hostname();
  for (const [id, s] of started) {
    if (answered.has(id)) continue;
    const running = s.host === host && typeof s.pid === "number" && alive(s.pid) && Date.parse(s.deadline) > now;
    (running ? inFlight : interrupted).push(s);
  }
  return { calls, interrupted, inFlight };
}

/** One line a person reads: when, which play and stage, and the command. */
export function interruptedLine(s: LedgerStart): string {
  return `${s.ts} ${s.play ?? "(no play)"} ${s.stage}: clay ${s.args.join(" ")}`;
}
