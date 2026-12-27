import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory } from "./factory.ts";
import { appendJsonl, FactoryError, readFile, requireReadable } from "./fsutil.ts";
import { mayStillRun, onThisHost, readIdentity } from "./lease.ts";
import { readMeter } from "./meter.ts";
import type { Passing } from "./passing.ts";
import { parseRef, playDir } from "./play.ts";
import { keepSpent, lostOfClient } from "./spent-record.ts";
import { refuseSecrets, type Vouched } from "./secrets.ts";

/**
 * The client's Clay ledger (clients/<id>/ledger.jsonl). clayx writes the call lines; only resolveInterruptedCall
 * below (`gw client resolve-call`, and Publish) writes a resolution line. Nothing rewrites or deletes a line. Four kinds of line:
 *
 * - A call record: what Clay answered (exitCode, denied, testRuns, …). Ledgers written before ORCHID-239 have only
 *   these, with no callId.
 * - A `started` line, appended before any call that can change Clay or spend credits reaches the CLI. Its call
 *   record carries the same callId. A started line with no call record is a call whose answer was never written:
 *   `gw` was killed, crashed or timed out mid-call, and Clay may have done the work and spent the credits.
 * - A `resolved` line (ORCHID-450): a person checked Clay and recorded whether a call without an answer happened (one
 *   that was interrupted, or that Clay never clearly answered), or gw saw the version live that a publish was sent for
 *   (ORCHID-770). It has no play, stage or mode, so it is never a call record and never Verify evidence or a Build
 *   read-back.
 * - A `metered` line (ORCHID-740): a run's status and what Clay says it cost. src/core/meter.ts reads these.
 */

/** The data a held test runs on, as Greenware's own receipt of the held call says (src/clay/held.ts): test rows, another run's data, or typed inputs. Without that receipt it counts as typed. */
export interface HeldData { rows?: string[]; sourceRun?: string; typed?: true }

/** A step a test could run that sends or writes outside Clay, or may: as the draft was when the test started (ORCHID-739). */
export interface LeavingStep {
  id: string;
  name: string;
  /** After the step's name: `sends a message`. */
  why: string;
  /** It is known to send. Without it, Greenware can't tell. */
  sends?: true;
}

/** What the test guard found of a step that calls a function or an agent, or that writes, when a test was asked for (ORCHID-752). Gate B compares it with what the step is by then. */
export interface JudgedStep {
  id: string;
  /** Its own settings and wiring, and what Clay showed of each function and agent behind it (draft-reach.ts, stepsNow). */
  step: string;
  behind?: Record<string, string>;
  /** `inside`: it wrote nothing. `saves`: only to Audiences. `leaves`: it might leave Clay when nothing holds it off. */
  was: "inside" | "saves" | "leaves";
}

/** Hashes under the factory's secret, salted with the call's id (src/clay/said.ts). Nothing of the content can be read from them. */
export interface SentCall {
  /** Which secret made them. */
  key: string;
  /** The whole call, as it was sent. */
  call: string;
  /** What it leaves in Clay: a step's name, each test row. */
  left?: string[];
  /** Each workflow, audience and thing of the client's registry that the call names anywhere. An older gw's line has none. */
  ids?: string[];
}

export interface LedgerCall {
  /** The keyed hash of each input the line leaves out, by its flag. */
  inputMacs?: Record<string, string>;
  ts: string;
  play: string | null;
  stage: string;
  mode: string;
  args: string[];
  class: string;
  exitCode: number;
  denied?: string | null;
  /** On a failed call: Clay's (or clayx's) error code, and what about it passes with time (passing.ts). */
  code?: string;
  passing?: Passing;
  callId?: string;
  operation?: string;
  testRuns?: { triggerId?: string; rowId: string; runId: string }[];
  heldTestId?: string;
  /** Whether the call may still have gone through, on one that failed without Clay refusing it (exit 1, 5, 81). An older gw's line has none. */
  unanswered?: boolean;
  /** Clay took the approval and refused what was approved, so nothing was published although the call itself went well. */
  refused?: true;
  /** What became of a call without an answer (`unanswered` below). Read from its `resolved` line, never written here. */
  resolution?: LedgerResolution;
  /** The approval request Clay held this call on. The line's own `args` then say what an approval would run (src/clay/held.ts). */
  heldRequest?: string;
  /** The names of the inputs that held call typed. `args` leaves the inputs out (ORCHID-765). Absent when they can't be told, which counts as any. */
  heldInputs?: string[];
  /** Test rows a person added as signal events (`gw test-data add --signal-event`), on their `stage: "human"` line. */
  signalRows?: string[];
  /** Test rows a person added that aren't signal events (`gw test-data add`): theirs, so never counted as an agent's (ORCHID-739). */
  personRows?: string[];
  /** Rows an agent typed with `test-data add`, by id, whatever origin Clay shows for them. */
  agentRows?: string[];
  /** The rows of this agent's add were read and none said where it comes from. An older gw's receipt has no such mark. */
  rowsChecked?: true;
  /** Rows Clay itself drew from the trigger's own source on this call, by id. No other row can carry one of these ids. */
  clayRows?: string[];
  /** Of a call that changes test rows, creates a workflow or an audience, or publishes the workflow: when its started line was written. Read from that line, never written here. */
  began?: string;
  /** From its started line too. Absent from an older gw, and without the factory's secret. */
  sent?: SentCall;
  /** The approval request Clay held a signal-event add on, and a digest of each event it holds. */
  heldSignalAdd?: string;
  heldSignalInputs?: string[];
  changedRows?: boolean;
  /** On a call that starts runs: the run ids Clay named, [] when nothing started, null when Clay didn't say. */
  started?: string[] | null;
  /** On the approval of a held test: what it runs on. Absent from an older gw. */
  held?: HeldData;
  /** On a test: the steps it could run that may leave Clay, as the draft was then. Absent when the draft couldn't be read, and from an older gw. */
  leaves?: LeavingStep[];
  /** On a test, refused ones too: what those steps were then. */
  judged?: JudgedStep[];
}

export interface LedgerStart {
  /** The keyed hash of each input the line leaves out, by its flag. */
  inputMacs?: Record<string, string>;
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
  /** The boot and process start time of the `gw` that made the call, so a reused pid is never taken for it. */
  bootId?: string;
  start?: string | null;
  /** After this the call can no longer be running: clayx's own time limit plus a margin. */
  deadline: string;
  starts?: { leaves?: LeavingStep[]; judged?: JudgedStep[] };
  rowsChecked?: true;
  sent?: SentCall;
}

export type ResolutionOutcome = "happened" | "did-not-happen";

/** A person's answer to an interrupted call (ORCHID-450). */
export interface LedgerResolution {
  phase: "resolved";
  callId: string;
  ts: string;
  outcome: ResolutionOutcome;
  by: string;
  note?: string;
  /** Greenware read the version live that this publish was sent for, so it isn't a person's word. */
  seenLive?: true;
  /** It took back an earlier answer, so a person can't change it again. Set on reading, never written. */
  corrected?: true;
  /** A later answer, which counts instead of the one before: the ids Clay showed right before it (src/clay/said.ts). */
  clayShows?: string[];
  /** What a create made, named by its exact id once the person had been shown it. */
  use?: string;
  /** The one gw said it will use when the answer was given. It uses no other without asking. */
  showed?: string;
  /** Things of Clay's that this answer said the create didn't make: never taken for what another create of the play made. Absent when Greenware didn't know what Clay showed. */
  not?: string[];
  /** When the call was first answered, on an answer that took the place of that one. Read from the earlier line, never written here. */
  firstAt?: string;
}

export interface ResolvedCall extends LedgerStart {
  resolution: LedgerResolution;
}

/** The two calls that put a play's workflow live: `workflows publish`, and approving the request Clay held it on. */
export const isPublishCall = (c: { stage: string; args: string[] }): boolean => c.stage === "publish" && ["workflows publish", "approvals approve"].includes(c.args.slice(0, 2).join(" "));

/** The call that makes a published function of a function play's tested group. */
export const isConversion = (c: { stage: string; args: string[] }): boolean => c.stage === "publish" && c.args.slice(0, 3).join(" ") === "workflows groups publish-as-function";

/** The calls that put a play's work live. One Clay accepted is settled only by what Clay shows. */
export const putsLive = (c: { stage: string; args: string[] }): boolean => isPublishCall(c) || isConversion(c);

/** The approval request Clay held this publish on: nothing ran, and approving it publishes. */
export const heldPublish = (c: LedgerCall): string | undefined => (isPublishCall(c) && c.args[0] === "workflows" ? c.heldRequest : undefined);

/**
 * Whether Clay left open what became of a call: it timed out, or failed without a clear refusal. A publish Clay accepted
 * is open too, until a read shows it live. Calls from before v0.16.0 have no id to record an answer under.
 */
export function unanswered(c: LedgerCall): boolean {
  if (!c.callId || c.denied || heldPublish(c) || c.refused) return false;
  if (c.exitCode === 0) return putsLive(c);
  return c.unanswered ?? [1, 5, 81].includes(c.exitCode);
}

/** The longest note a resolution carries. */
export const RESOLUTION_NOTE_CAP = 500;

const resolutionSchema = z.object({
  phase: z.literal("resolved"),
  callId: z.string().min(1),
  ts: z.string().min(1),
  outcome: z.enum(["happened", "did-not-happen"]),
  by: z.string().min(1),
  note: z.string().optional(),
  seenLive: z.literal(true).optional(),
  clayShows: z.array(z.string()).optional(),
  use: z.string().optional(),
  showed: z.string().optional(),
  not: z.array(z.string()).optional(),
});

export interface Ledger {
  /** Every call Clay answered (or clayx refused), in order. */
  calls: LedgerCall[];
  /** Started calls with no answer whose process is gone or whose time is up: Clay may have spent credits. */
  interrupted: LedgerStart[];
  /** Started calls still running: the very `gw` process that made them is alive here, or another machine's call before its deadline. */
  inFlight: LedgerStart[];
  /** Interrupted calls a person has answered (ORCHID-450); they are no longer in `interrupted`. */
  resolved: ResolvedCall[];
  /** The numbers of the lines that hold no record: cut short, a merge conflict, a hand edit. What they said isn't counted. */
  unread: number[];
}

export const ledgerPath = (f: Factory, clientId: string): string => join(clientDir(f, clientId), "ledger.jsonl");

/**
 * Reads the ledger. A line cut short by a killed process, or broken any other way, is skipped and its number given in
 * `unread` (appendJsonl starts the next record on a fresh line). A started line without a call record is in flight until its deadline when the very process that wrote it
 * still runs here (same boot and start time, so a recycled pid doesn't count), or when another machine sharing the
 * factory wrote it (its process can't be seen from here); otherwise it is interrupted, unless a person resolved it:
 * the first valid resolution line for a call wins, but for a publish a person corrected (`corrects`), and a resolution never hides a call that is still running. A
 * malformed resolution line is skipped like a torn one. `lost` is what plays' own copies hold and the ledger no longer does
 * (src/core/spent-record.ts), for a question about calls it may have lost. `now` is for tests.
 */
export function readLedger(f: Factory, clientId: string, now = Date.now(), lost: readonly unknown[] = []): Ledger {
  const path = ledgerPath(f, clientId);
  requireReadable(path); // a link whose file is gone is no empty ledger
  return ledgerOf(existsSync(path) ? readFile(path) : "", now, lost);
}

/** The same for the text of a ledger, or of its last part (ledger-mark.ts). */
export function ledgerOf(text: string, now = Date.now(), lost: readonly unknown[] = []): Ledger {
  const calls: LedgerCall[] = [];
  const started = new Map<string, LedgerStart>();
  const answered = new Set<string>();
  const resolutions = new Map<string, LedgerResolution>();
  const corrections = new Map<string, LedgerResolution>();
  const again = new Map<string, LedgerResolution>();
  const unread: number[] = [];
  const entries: unknown[] = [...lost];
  for (const [at, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      /* counted below */
    }
    if (entry && typeof entry === "object") entries.push(entry);
    else unread.push(at + 1);
  }
  for (const entry of entries) {
    const e = entry as Partial<LedgerStart> & Partial<LedgerCall>;
    if (e.phase === "started") {
      if (typeof e.callId === "string") started.set(e.callId, { ...(e as LedgerStart), ...readIdentity(e) });
      continue;
    }
    if (e.phase === ("metered" as unknown)) continue;
    if (e.phase === ("resolved" as unknown)) {
      const r = resolutionSchema.safeParse(entry);
      if (!r.success) continue;
      const first = resolutions.get(r.data.callId);
      if (!first) resolutions.set(r.data.callId, r.data);
      // Written only right after a read of Clay that didn't bear the first answer out, so the last one counts.
      else if (r.data.clayShows) again.set(r.data.callId, { ...r.data, firstAt: first.ts });
      else if (corrects(corrections.get(r.data.callId) ?? first, r.data)) corrections.set(r.data.callId, { ...r.data, corrected: true });
      continue;
    }
    if (typeof e.callId === "string") answered.add(e.callId);
    const began = Array.isArray(e.args) && e.callId && (["workflows test-data add", "workflows create", "audiences create", "workflows groups publish-as-function"].some((x) => e.args!.join(" ").startsWith(x)) || isPublishCall(e as LedgerCall)) ? started.get(e.callId)?.ts : undefined;
    const sent = e.callId ? started.get(e.callId)?.sent : undefined;
    calls.push((began || sent ? { ...e, ...(began ? { began } : {}), ...(sent ? { sent } : {}) } : e) as LedgerCall);
  }
  const interrupted: LedgerStart[] = [];
  const inFlight: LedgerStart[] = [];
  const resolved: ResolvedCall[] = [];
  for (const [id, s] of started) {
    if (answered.has(id)) continue;
    const live = !onThisHost(s) || mayStillRun(s);
    const running = live && Date.parse(s.deadline) > now;
    const resolution = again.get(id) ?? (putsLive(s) ? corrections.get(id) : undefined) ?? resolutions.get(id);
    if (running) inFlight.push(s);
    else if (resolution) resolved.push({ ...s, resolution });
    else interrupted.push(s);
  }
  for (const c of calls) {
    const resolution = c.callId ? (again.get(c.callId) ?? (putsLive(c) ? corrections.get(c.callId) : undefined) ?? resolutions.get(c.callId)) : undefined;
    if (resolution && resolvable(c)) c.resolution = resolution;
  }
  return { calls, interrupted, inFlight, resolved, unread };
}

/**
 * Whether an answer takes back the one before it. A person's can be, once: that a publish happened, when Clay shows
 * nothing live (ORCHID-770), and either answer about a conversion into a function (ORCHID-794). What gw saw in Clay
 * itself takes back a person's "did-not-happen", and nothing takes that back.
 */
const corrects = (was: LedgerResolution, now: Pick<LedgerResolution, "outcome" | "seenLive">): boolean =>
  !was.seenLive && was.outcome !== now.outcome && (!was.corrected || (now.outcome === "happened" && now.seenLive === true));

/** A publish Clay held has an answer, but whether the request went through once somebody approved it can be as open. */
export const resolvable = (c: LedgerCall): boolean => unanswered(c) || Boolean(c.callId && heldPublish(c));

/**
 * Appends the answer to a call that has none: whether Clay did it. Only a call that was interrupted, or that Clay never
 * clearly answered, can be answered, and only once (`corrects` is the exception); the earlier lines are never touched. Throws a FactoryError naming
 * why when it can't.
 */
export function resolveInterruptedCall(
  f: Factory,
  clientId: string,
  callId: string,
  outcome: ResolutionOutcome,
  o: { by: string; note?: string; now?: number; seenLive?: true; vouched?: Vouched; clayShows?: string[]; use?: string; showed?: string; not?: string[] },
): (LedgerStart | LedgerCall) & { resolution: LedgerResolution } {
  // Only a person's words are checked: gw's own note names the snapshot it read.
  if (!o.seenLive) refuseSecrets(o.note, "--note", o.vouched);
  const now = o.now ?? Date.now();
  const ledger = readLedger(f, clientId, now, lostOfClient(f, clientId));
  const answered = ledger.calls.find((c) => c.callId === callId);
  const settled = ledger.resolved.find((c) => c.callId === callId);
  const r = settled?.resolution ?? answered?.resolution;
  if (r && !(o.clayShows && r.outcome === "happened") && !(putsLive((settled ?? answered)!) && corrects(r, { outcome, seenLive: o.seenLive }) && (outcome === "did-not-happen" || o.seenLive || isConversion((settled ?? answered)!)))) {
    throw new FactoryError(`Call ${callId} was already recorded as ${r.outcome} by ${r.by} at ${r.ts}. An answer is final.`);
  }
  if (ledger.inFlight.some((c) => c.callId === callId)) throw new FactoryError(`Call ${callId} is still running, so it can't be resolved yet. Wait for it to finish or hit its deadline.`);
  if (answered && !resolvable(answered)) throw new FactoryError(`Call ${callId} has an answer from Clay, so there is nothing to resolve.`);
  const call = answered ?? settled ?? ledger.interrupted.find((c) => c.callId === callId);
  if (!call) throw new FactoryError(`No call ${callId} in ${clientId}'s ledger. gw show <client>/<play> lists the calls that never answered.`);
  const ref = call.play ? parseRef(call.play) : null;
  const seen = outcome === "did-not-happen" && ref && existsSync(playDir(f, ref)) ? [...readMeter(f, ref, call.mode).runs.values()].filter((r) => r.found === callId).map((r) => r.runId) : [];
  if (seen.length) throw new FactoryError(`Clay lists ${seen.length} run${seen.length === 1 ? "" : "s"} that call ${callId} may have started (${seen.slice(0, 5).join(", ")}${seen.length > 5 ? ", …" : ""}), so it can't be recorded as did-not-happen. If they are someone else's, raise maxCreditsPerPlay by what they cost; then record the call as happened.`);
  const note = o.note?.trim();
  const resolution: LedgerResolution = { phase: "resolved", callId, ts: new Date(now).toISOString(), outcome, by: o.by, ...(note ? { note } : {}), ...(o.seenLive ? { seenLive: true } : {}), ...(o.use ? { use: o.use } : {}), ...(o.showed ? { showed: o.showed } : {}), ...(o.not ? { not: o.not } : {}), ...(r && o.clayShows ? { clayShows: o.clayShows } : {}) };
  appendJsonl(ledgerPath(f, clientId), resolution);
  if (ref && existsSync(playDir(f, ref))) keepSpent(f, ref);
  return { ...call, resolution };
}

/** One line a person reads: when, which play and stage, and the command. */
export function interruptedLine(s: LedgerStart): string {
  return `${s.ts} ${s.play ?? "(no play)"} ${s.stage}: clay ${s.args.join(" ")}`;
}

/** The command a person runs once they have checked Clay (ORCHID-450). */
export const resolveCallCommand = (clientId: string, callId: string): string => `gw client resolve-call ${clientId} ${callId} "<happened or did-not-happen>"`;

/**
 * The test row ids a person added as signal events for this play (GitHub #196). Clay lists them as `manual`, but they
 * are events the person says happened, so Verify counts them as real rows.
 */
export function signalEventRowIds(f: Factory, clientId: string, play: string, mode: string): Set<string> {
  return new Set(readLedger(f, clientId).calls
    .filter((c) => c.play === play && c.stage === "human" && c.mode === mode && c.exitCode === 0)
    .flatMap((c) => c.signalRows ?? []));
}

/** The other test row ids a person added for this play. Verify counts none of them as real; no check calls them an agent's. */
export function personRowIds(f: Factory, clientId: string, play: string, mode: string): Set<string> {
  return new Set(readLedger(f, clientId).calls.filter((c) => c.play === play && c.stage === "human" && c.mode === mode && c.exitCode === 0).flatMap((c) => c.personRows ?? []));
}
