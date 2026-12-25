import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { isRealOrigin } from "./coverage.ts";
import { leavesClay } from "./test-guard.ts";
import { type DraftFacts, draftFacts, draftTriggers, type DraftTrigger, draftWrites, KNOWN, type ReadJson, stepWrites, UNREAD, type WriteKind, type WriteStep } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { personRowIds, readLedger, signalEventRowIds } from "./ledger.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { loadPrereqs } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { lacksTestDataset } from "./trigger-plan.ts";

/**
 * No invented fact on a real record, and none sent anywhere (ORCHID-739). A signal event Greenware made, and a test row
 * an agent typed, say things that never happened. A test runs every step for real, so before one runs, Greenware reads
 * the draft itself and finds every step the trigger can reach that isn't held off:
 *
 *   - one known to send or write outside Clay      → no made event at all, not even a made-up sample
 *   - one that saves to Audiences                  → none either: a made-up person would be saved
 *   - a function or an agent Clay doesn't show in
 *     full                                         → counts as a write, until a person declares it (read-only-functions.ts)
 *   - an update to an Audiences record, or a step
 *     Greenware can't judge                        → the made-up sample only, never a real record
 *   - none of these                                → a real record
 *
 * What a step does, and which steps a run reaches, is read by draft-reach.ts. This file decides what that allows.
 *
 * Build is held to this first (ungatedWrites), so a finished draft rarely meets it in Verify. It is applied again when
 * the events are made (made-events.ts), and in clayx just before anything asks Clay to run one, because Build may have
 * changed the draft in between.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const nameOf = (w: WriteStep) => `"${w.name.replace(/\s+/g, " ").slice(0, 100)}"`;

/** The heaviest of these, the first of its kind: the one a rule and a message are about. */
const WEIGHT: Record<WriteKind, number> = { unsure: 0, changes: 1, unread: 2, unproven: 3, saves: 4, sends: 5 };
const heaviest = (steps: readonly WriteStep[]): WriteStep | null => steps.reduce<WriteStep | null>((w, s) => (!w || WEIGHT[s.kind] > WEIGHT[w.kind] ? s : w), null);
/** What not even a made-up sample may run through. */
const NO_SAMPLE: ReadonlySet<WriteKind> = new Set(["sends", "saves", "unproven", "unread"]);

/**
 * Why Build isn't done: every step that writes or sends and that a test would really run (ORCHID-739). On a signal that
 * is every write, because its tests run on invented events. Any other play is tested on real records, so what counts is
 * what could leave Clay by itself, as the test guard counts it (ORCHID-752). A save to Audiences that something live
 * starts from isn't Build's to fix: the test guard keeps tests away from it. Only what the draft itself fixes holds one off, on
 * every play. A function or an agent Clay doesn't show isn't Build's to fix, and only a person can settle it; Gate A and
 * Gate B say how, and until then the test guard keeps every test away from it.
 */
export function ungatedWrites(graph: unknown, facts: DraftFacts, signal: boolean): string[] {
  const writes = draftWrites(graph, null, facts).filter((w) => w.kind !== "unproven" && w.kind !== "unread" && (signal || leavesClay(w)));
  return [...new Map(writes.map((w) => [`${w.name}\n${w.why}`, w])).values()].map((w) => `The draft's step ${nameOf(w)} ${w.why}, and nothing holds it off in a test. Reach it only through a rules conditional: one rule, run_mode Equal "live", with ${nameOf(w)} wired to that rule's route and not to the default one. Set run_mode to the fixed value "test" in a merge step before it, and let golive.md change that to live. A run_mode read from a row or a workflow input holds nothing off`);
}

export type EventSource = "records" | "sample" | "none";
export interface EventRule {
  use: EventSource;
  /** Why it isn't a real record, as a sentence without its full stop. */
  why?: string;
}

const RANK: Record<EventSource, number> = { records: 0, sample: 1, none: 2 };
export const stricter = (a: EventRule, b: EventRule): EventRule => (RANK[b.use] > RANK[a.use] ? b : a);

/** What an event sent to this trigger may be made from, for the draft in `graph`. */
export function eventRule(graph: unknown, trigger: readonly string[], facts: DraftFacts): EventRule {
  const writes = draftWrites(graph, trigger, facts);
  const worst = heaviest(writes);
  if (!worst) return { use: "records" };
  if (!NO_SAMPLE.has(worst.kind)) return { use: "sample", why: whyNot(worst) };
  const others = [...new Set(writes.filter((w) => NO_SAMPLE.has(w.kind) && w !== worst && w !== UNREAD).map(nameOf))].filter((n) => n !== nameOf(worst));
  return { use: "none", why: `${whyNot(worst)}${others.length ? `. The same goes for ${others.slice(0, 5).join(", ")}${others.length > 5 ? ` and ${others.length - 5} more` : ""}` : ""}` };
}

function whyNot(w: WriteStep): string {
  if (w === UNREAD) return `The draft ${w.why}`;
  const tail = w.kind === "sends" ? ", and the tested draft doesn't hold it off, so a test would really do it" : w.kind === "saves" ? ", and the tested draft doesn't hold it off, so a test would save a made-up person or company" : "";
  return `The step ${nameOf(w)} ${w.why}${tail}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The engine's record of the events it made

export const MADE_EVENTS_FILE = "made-events.json";
export const MADE_LABEL = "Greenware made ";

const MadeEvent = z.object({ triggerId: z.string(), branch: z.string(), recordId: z.number().nullable(), label: z.string(), digest: z.string(), rowId: z.string().nullable() });
export type MadeEvent = z.infer<typeof MadeEvent>;
export const MadeEvents = z.object({
  at: z.string(),
  workflowId: z.string(),
  /** `records`: made from records of the watched audience. `sample`: a made-up record. `none`: none may be sent. `why` says why for the last two. */
  source: z.enum(["records", "sample", "none"]),
  why: z.string().optional(),
  /** What the events were made for: the plan's cases and the parts of an event the build reads. Another key means make them again. */
  key: z.string(),
  events: z.array(MadeEvent),
  /** Events made before and replaced. Their rows are still in Clay, so clayx still has to know them. */
  earlier: z.array(MadeEvent).default([]),
});
export type MadeEvents = z.infer<typeof MadeEvents>;

/** The engine's record of the events it made, or null: one that is missing, edited or unsigned counts for nothing. */
export function loadMadeEvents(f: Factory, play: PlayRef): MadeEvents | null {
  const p = join(playDir(f, play), MADE_EVENTS_FILE);
  if (!existsSync(p)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(p, "utf8"));
    if (!isRecord(raw) || !verifyRecord(f.root, raw)) return null;
    const parsed = MadeEvents.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const saveMadeEvents = (f: Factory, play: PlayRef, rec: MadeEvents) => void writeSignedRecord(f, join(playDir(f, play), MADE_EVENTS_FILE), MADE_EVENTS_FILE, rec);

export const digestOf = (inputs: unknown) => sha256([canonical(inputs ?? null)]);

// ---------------------------------------------------------------------------------------------------------------------
// The check at send time

/** A Clay call that would start a run, as clayx reads it. */
export interface TestCall {
  command: string;
  workflowId: string;
  /** The rows it names; undefined when it doesn't say which. */
  rows?: string[];
  /** One step is tested, and with `fromHere` everything after it. */
  nodeId?: string;
  fromHere?: boolean;
  /** The run whose results the step test reuses. */
  sourceRun?: string;
  /** It carries its own inputs instead of naming rows, or beside the run it reuses. */
  typed?: boolean;
  /** A person asked for it. Their own typed rows are their call. */
  human: boolean;
}
export interface TestRefusal { code: string; message: string; hint: string; retryable: boolean }

const HINT = "don't look for another way to run it. Mark the assertions that need it unverified, with this reason as the evidence, and go on. To make it testable, Build reaches every write only through a rules route on run_mode = live and sets run_mode to a fixed \"test\" in a merge step";
const unreadable = (what: string): TestRefusal => ({
  code: "made_event_unverifiable", retryable: true, message: `${what} can't be read, so whether this test would save or send something invented is unknown`, hint: "retry in a moment; if it keeps failing, mark what it would test unverified and go on",
});

/** Whether the play may have a signal trigger. Files that can't be read say it may. */
export function listensToSignal(f: Factory, play: PlayRef): boolean {
  const dir = playDir(f, play);
  if (existsSync(join(dir, MADE_EVENTS_FILE))) return true;
  try {
    return Object.values(snapshotOf(f, play)?.triggerSettings ?? {}).some((t) => t.triggerType === SIGNAL_EVENT_TRIGGER) || (loadPrereqs(dir)?.triggers ?? []).some((t) => t.type === SIGNAL_EVENT_TRIGGER);
  } catch {
    return true;
  }
}

/**
 * Why a test may not run, or null. A row on a signal trigger that isn't a person's own event or a sample Greenware made
 * counts as an invented event on a real record, whoever typed it. So does a row or an input an agent typed on any other
 * trigger, on any play: it may name a real record and say anything about it.
 */
export function madeEventRefusal(f: Factory, play: PlayRef, call: TestCall, read: ReadJson): TestRefusal | null {
  const signalPlay = listensToSignal(f, play);
  // A person's own typed rows are their call, and a function's draft has no Gate A plan or trigger of its own.
  if (!signalPlay && (call.human || loadPlay(f, play).deliverable !== "workflow")) return null;
  const rec = loadMadeEvents(f, play);
  const made = rec ? [...rec.events, ...rec.earlier] : [];
  const readGraph = () => read(["workflows", "graph", "get", call.workflowId, "--mode", "full"]);
  if (call.nodeId !== undefined) return call.human && call.command !== "approvals approve" ? null : stepRefusal(f, play, call, readGraph(), made, draftFacts(f, play, read), signalPlay);

  const first = readGraph();
  // Nothing in it is known to write, whatever a row says: the usual draft of a play without a signal.
  if (!signalPlay && isRecord(first) && !draftWrites(first, null, draftFacts(f, play, read)).some((w) => KNOWN.has(w.kind))) return null;
  const triggers = draftTriggers(first, read, false);
  if (!triggers) return made.some((e) => e.recordId !== null) || !call.human ? unreadable("the draft") : null;
  const theirs = new Set([...signalEventRowIds(f, play.client, refString(play), f.config.clay), ...personRowIds(f, play.client, refString(play), f.config.clay)]);
  const samples = new Set(made.flatMap((e) => (e.recordId === null && e.rowId ? [e.rowId] : [])));
  const known = new Set(made.flatMap((e) => (e.recordId !== null && e.rowId ? [e.rowId] : [])));
  const sent: { trigger: DraftTrigger; sample: boolean }[] = [];
  for (const t of triggers) {
    if (call.typed) {
      sent.push({ trigger: t, sample: false });
      continue;
    }
    const data = read(["workflows", "test-data", "list", call.workflowId, "--trigger", t.id]);
    if (!isRecord(data) || !Array.isArray(data.data)) {
      // Clay keeps no test rows for some triggers, and a call that names rows can't mean one of those.
      if (!t.signal && lacksTestDataset(str(t.settings.triggerType))) continue;
      return unreadable("the draft's test rows");
    }
    for (const r of list(data.data)) {
      const id = str(r.id);
      if ((call.rows && !call.rows.includes(id)) || theirs.has(id) || (!t.signal && isRealOrigin(str(r.origin)))) continue;
      const sample = samples.has(id);
      if (sample || !call.human || known.has(id) || str(r.label).startsWith(MADE_LABEL)) sent.push({ trigger: t, sample });
    }
  }
  if (!sent.length) return null;
  // Read again, last: the draft may have changed while its rows were read, and this is the one that runs.
  const graph = readGraph();
  if (!isRecord(graph)) return unreadable("the draft");
  const facts = draftFacts(f, play, read);
  for (const { trigger, sample } of sent) {
    if (trigger.signal) {
      const rule = eventRule(graph, trigger.ids, facts);
      if (rule.use === "records" || (rule.use === "sample" && sample)) continue;
      return { code: "made_event_write", retryable: false, hint: HINT, message: `${rule.why}. This test holds an event nobody observed${sample ? "" : " on a record that isn't Greenware's sample: the run could save an invented fact to a real person or company"}` };
    }
    // On a play without a signal only a known write counts: its tests run on real records, and a lookup in a table
    // function is an ordinary step of one.
    const worst = heaviest(draftWrites(graph, trigger.ids, facts).filter((w) => KNOWN.has(w.kind) || (signalPlay && NO_SAMPLE.has(w.kind))));
    if (worst) return { code: "made_event_write", retryable: false, hint: HINT, message: `${whyNot(worst)}. This test holds a row that an agent typed, so what it says may never have happened: the run could save or send it` };
  }
  return null;
}

/** A step test takes no route and may bring its own inputs, so nothing the draft fixes holds a write off (stepWrites). */
function stepRefusal(f: Factory, play: PlayRef, call: TestCall, graph: unknown, made: readonly MadeEvent[], facts: DraftFacts, signalPlay: boolean): TestRefusal | null {
  // On a play without a signal, a step test on a finished run's results holds a real record's facts.
  if (!signalPlay && !call.typed) return null;
  const writes = stepWrites(graph, call.nodeId!, call.fromHere === true, facts);
  if (!writes) return unreadable("the step's place in the draft");
  // Typed inputs are invented whichever run the call also names. Otherwise the reused run's row says whose facts these
  // are, and a run Greenware has no receipt for counts as a real record's.
  const row = !call.typed && call.sourceRun ? readLedger(f, play.client).calls.flatMap((c) => (c.play === refString(play) ? c.testRuns ?? [] : [])).find((r) => r.runId === call.sourceRun)?.rowId : undefined;
  if (row && signalEventRowIds(f, play.client, refString(play), f.config.clay).has(row)) return null;
  const sample = !!row && made.some((e) => e.rowId === row && e.recordId === null);
  const worst = heaviest(writes.filter((w) => (call.typed || !call.sourceRun ? KNOWN.has(w.kind) || (signalPlay && NO_SAMPLE.has(w.kind)) : sample ? NO_SAMPLE.has(w.kind) : true)));
  if (!worst) return null;
  return {
    code: "made_event_write", retryable: false, hint: HINT,
    message: `The step ${nameOf(worst)} ${worst.why}, and nothing that holds it off in the draft holds in a test of one step. ${call.typed || !call.sourceRun ? "The inputs were typed for this test" : "This play is tested on events nobody observed"}, so the test could save or send something that never happened`,
  };
}
